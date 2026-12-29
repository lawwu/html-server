// The editor for a Markdown note (/review/<name>?edit=1): its source on the left, the note
// as the server renders it on the right. The preview is shown sandboxed with no scripts; the
// token stays with this page.
//
// Live: everyone with the editor open types into the same text at once. The note's room
// (src/live-notes.js) holds a Yjs document; this page keeps its own copy, sends its edits as
// Yjs updates and takes everyone else's, so all copies converge. Others' carets show where
// they are. Saving makes the next version of the note, for everyone; until then the text is
// a draft the server keeps. Offline, edits wait here and go when the connection is back.
//
// Classic: if the room can't be reached (a proxy that drops WebSockets), the editor works as
// it always has: this text, saved as a new version if nobody saved one meanwhile.
import * as Y from '/_static/vendor/yjs/dist/yjs.mjs';
import { SYNC1, SYNC2, UPDATE, editFrame } from './note-protocol.js';
import { noteDrafts } from './note-drafts.js';
import { editingAddress, openingAddress } from './page-address.js';
import { browserSignIn } from './signin.js';
import { latestRequest, singleAction } from './async-state.js';

const auth = browserSignIn();
const SLUG = document.body.dataset.slug;
const $ = (id) => document.getElementById(id);
const src = $('source');
const api = (slug) => `/api/artifacts/${encodeURIComponent(slug)}`;
let drafts, recovery;
const loading = latestRequest(), previewing = latestRequest();
let meta = null, timer;

function problem(text, action) {
  const p = $('problem');
  p.hidden = !text;
  p.textContent = text || '';
  if (text && action) { const b = Object.assign(document.createElement('button'), { type: 'button', textContent: action.label }); b.onclick = action.run; p.append(' ', b); }
}
const say = (text) => { $('status').textContent = text; };

async function json(r) {
  const data = r.headers.get('Content-Type')?.includes('json') ? await r.json() : null;
  if (!r.ok) throw Object.assign(new Error(data?.error || r.statusText), { status: r.status });
  return data;
}

async function preview() {
  if (!meta || src.readOnly) return;
  const request = previewing.start();
  try {
    const r = await auth.request(`${api(meta.slug)}/preview`, { method: 'POST', body: src.value, signal: request.signal });
    const html = r.ok ? await r.text() : null;
    if (!request.current) return;
    if (html == null) { say('Preview unavailable'); return; }
    $('preview').srcdoc = html;
  } catch { /* a newer preview replaced this one, or the network dropped: the next edit tries again */ }
  finally { request.finish(); }
}
function previewSoon() { previewing.cancel(); clearTimeout(timer); timer = setTimeout(preview, 400); }

// --- live: the note's room ---------------------------------------------------------------
const live = {
  ws: null, doc: null, text: null, gen: null, state: null, me: null, peers: new Map(), retry: 0, retryTimer: null, opened: false, lastSaved: '',

  epoch: 0, seq: 0, pending: null, synced: false, stale: false, kept: false,
  /** Join the room, again after a drop. Resolves after both the text and its state vector have arrived. */
  async connect() {
    const epoch = this.epoch;
    clearTimeout(this.retryTimer);
    const r = await auth.request(`${api(meta.slug)}/room-ticket`, { method: 'POST' });
    const t = await json(r);
    if (epoch !== this.epoch) return false;
    const ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}${t.url}?ticket=${encodeURIComponent(t.ticket)}`);
    ws.binaryType = 'arraybuffer';
    this.ws = ws;
    return new Promise((resolve) => {
      let settled = false;
      const settle = (ok) => { if (!settled) { settled = true; resolve(ok); } };
      ws.onmessage = (e) => {
        if (this.ws !== ws) return;
        if (typeof e.data === 'string') this.json(JSON.parse(e.data));
        else {
          const data = new Uint8Array(e.data);
          this.bytes(data);
          if (data[0] === SYNC1) settle(true);
        }
      };
      ws.onclose = (e) => { settle(false); if (this.ws === ws) this.closed(e); };
      ws.onerror = () => {};
    });
  },

  json(msg) {
    if (msg.t === 'welcome') { this.me = msg.you; this.peers = new Map(msg.peers.map((p) => [p.id, p])); who(); }
    else if (msg.t === 'join') { this.peers.set(msg.peer.id, msg.peer); who(); }
    else if (msg.t === 'leave') { this.peers.delete(msg.id); carets.delete(msg.id); who(); drawCarets(); }
    else if (msg.t === 'presence') { carets.set(msg.from, msg.data); drawCarets(); }
    else if (msg.t === 'note') {
      const pending = this.pending;
      const conflict = this.stale || (pending && (pending.gen !== msg.gen || (!this.synced && (pending.base !== msg.base || msg.latest > msg.base))));
      if (conflict && pending) {
        drafts.hold(pending);
        this.pending = null;
      }
      if (msg.gen !== this.gen || conflict) this.fresh(msg.gen);
      this.stale = false;
      this.state = msg; this.retry = 0; this.opened = true;
      if (msg.editor && !drafts) { load(); return; }
      // The old text may still be in the field between a replacement's
      // announcement and its snapshot. Wait for the complete handshake.
      setEditor(this.synced && msg.editor && msg.latest === msg.base);
      if (conflict && pending) offerLocalDraft(true);
      status();
      if (msg.latest > msg.base && msg.unsaved) newer(msg.latest);
      else if ($('problem').dataset.keep === 'conflict') { delete $('problem').dataset.keep; problem(''); }
      else if (!$('problem').dataset.keep) problem('');
    } else if (msg.t === 'stale') {
      this.stale = true; // the server follows this with a complete sync
    } else if (msg.t === 'kept') {
      if (this.pending?.gen === msg.gen && this.pending.seq === msg.seq) {
        drafts.remove(this.pending);
        this.kept = true;
        this.pending = null;
        status();
      }
    } else if (msg.t === 'saved') {
      if (this.state) Object.assign(this.state, { base: msg.version, latest: msg.version, unsaved: false });
      this.lastSaved = `Saved as v${msg.version}${msg.by && msg.by !== this.me?.name ? ` by ${msg.by}` : ''}${msg.note === 'autosaved' ? ' (autosaved)' : ''}`;
      status();
      $('note').value = '';
      if (!$('local-draft').hidden && $('local-text').value === src.value) confirmRecoverySaved(msg.version);
      delete $('problem').dataset.keep; problem('');
    } else if (msg.t === 'newer') newer(msg.version);
    else if (msg.t === 'error') {
      if (msg.status === 409) newer(this.state?.latest);
      else problem(msg.error);
    }
  },

  /** A document other than the one this page holds: start from the server's. */
  fresh(gen) {
    this.synced = false;
    this.lastSaved = '';
    this.kept = false;
    this.doc?.destroy();
    this.doc = new Y.Doc();
    this.text = this.doc.getText('source');
    this.gen = gen;
    this.doc.on('update', (update, origin) => {
      if (origin === 'remote') return;
      this.pending = drafts.keep({ gen: this.gen, base: this.state.base, seq: ++this.seq, text: src.value });
      this.sendEdit(update);
      status();
    });
    this.text.observe((event) => { if (event.transaction.origin === 'remote') { previewSoon(); drawCarets(); } });
  },

  bytes(data) {
    const kind = data[0], body = data.subarray(1);
    if (kind === SYNC1) {
      this.synced = true;
      setEditor(this.state.editor && this.state.latest === this.state.base);
      if (this.pending && this.state.editor) this.sendEdit(Y.encodeStateAsUpdate(this.doc, body));
      status();
    } else if (kind === SYNC2 || kind === UPDATE) {
      this.kept = false;
      keepCaret(() => Y.applyUpdate(this.doc, body, 'remote'));
    }
  },

  sendEdit(update) {
    if (!this.synced || this.ws?.readyState !== WebSocket.OPEN) return;
    this.ws.send(editFrame(this.pending, this.pending.seq, update));
  },
  sendJson(msg) { if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(msg)); },

  closed(e) {
    this.synced = false;
    this.peers.clear(); carets.clear(); who(); drawCarets();
    if (e.code === 4403 || e.code === 4404) {
      // Drop the private document and any preview before checking current access.
      if (meta?.visibility === 'private') { load(); return; }
      setEditor(false);
      problem('You can no longer edit this note: it was made private, moved or deleted.');
      return;
    }
    if (!this.opened) return;
    status();
    const wait = Math.min(30000, 500 * 2 ** this.retry++);
    const epoch = this.epoch;
    this.retryTimer = setTimeout(() => this.connect().catch(() => {
      if (epoch === this.epoch) this.closed({ code: 1006 });
    }), wait);
  },
};

function setEditor(allowed) {
  src.readOnly = !allowed;
  src.closest('.edit').classList.toggle('watching', !allowed);
  $('note').disabled = !allowed;
  $('use-draft').disabled = !allowed;
  if (!allowed) $('save').disabled = true;
}

function status() {
  const s = live.state;
  if (!s) return;
  const others = [...live.peers.values()].filter((p) => p.editor).length;
  if (s.unsaved || live.pending) live.lastSaved = '';
  const locally = live.pending?.storage ? 'Saved on this device' : 'Waiting for server · Keep this tab open';
  const unsaved = live.kept ? 'Unsaved changes · Draft saved to server' : 'Unsaved changes';
  const where = live.pending ? locally : s.unsaved ? unsaved : live.lastSaved ? '' : 'Saved';
  const offline = !live.synced || live.ws?.readyState !== WebSocket.OPEN;
  say([offline ? 'Offline: reconnecting' : '', live.lastSaved || `v${s.base}`, where, !s.editor ? 'Read only' : ''].filter(Boolean).join(' · '));
  $('save').disabled = offline || !s.editor || s.latest !== s.base || !s.unsaved;
  $('save').title = others ? 'Saves everyone\'s changes as the next version' : '';
}

function newer(version) {
  if (live.state && version) live.state.latest = version;
  setEditor(false);
  status();
  problem(`v${version} of this note was published while these changes were unsaved. Saving now would overwrite it.`, {
    label: `Start from v${version}`,
    run: () => { if (confirm(`Drop the unsaved changes, everyone's, and start from v${version}? Copy anything you want to keep first.`)) live.sendJson({ t: 'reset', gen: live.gen, base: live.state.base, latest: version }); },
  });
  $('problem').dataset.keep = 'conflict';
}

// Who else is here: names in the header.
function who() {
  const others = [...live.peers.values()];
  const el = $('who');
  el.hidden = !others.length;
  el.replaceChildren(...others.map((p) => {
    const s = document.createElement('span');
    s.className = 'who'; s.style.background = colorOf(p.id); s.textContent = initials(p.name); s.title = `${p.name}${p.editor ? '' : ' (watching)'}`;
    return s;
  }));
  status();
}
const COLORS = ['#e11d48', '#0891b2', '#7c3aed', '#ea580c', '#16a34a', '#db2777', '#2563eb', '#ca8a04'];
const colorOf = (id) => COLORS[[...String(id)].reduce((n, c) => n + c.charCodeAt(0), 0) % COLORS.length];
const initials = (name) => String(name || 'G').replace(/@.*/, '').slice(0, 2).toUpperCase();

// --- the textarea and the shared text ----------------------------------------------------
/** Apply a remote change, keeping this person's caret and selection where they were in the text. */
function keepCaret(apply) {
  const t = live.text;
  const focused = document.activeElement === src;
  const a = Y.createRelativePositionFromTypeIndex(t, src.selectionStart), b = Y.createRelativePositionFromTypeIndex(t, src.selectionEnd);
  const top = src.scrollTop;
  apply();
  const start = Y.createAbsolutePositionFromRelativePosition(a, live.doc)?.index ?? 0;
  const end = Y.createAbsolutePositionFromRelativePosition(b, live.doc)?.index ?? start;
  if (src.value !== t.toString()) src.value = t.toString();
  if (focused) src.setSelectionRange(start, end);
  src.scrollTop = top;
}

// What was typed, as the smallest change to the shared text: one delete and one insert.
src.addEventListener('input', () => {
  if (src.readOnly || src.disabled) return;
  if (!live.state) return classic.input();
  const before = live.text.toString(), after = src.value;
  if (before === after) return;
  let start = 0;
  while (start < before.length && start < after.length && before[start] === after[start]) start++;
  let endB = before.length, endA = after.length;
  while (endB > start && endA > start && before[endB - 1] === after[endA - 1]) { endB--; endA--; }
  live.doc.transact(() => {
    if (endB > start) live.text.delete(start, endB - start);
    if (endA > start) live.text.insert(start, after.slice(start, endA));
  }, 'local');
  previewSoon(); presence();
});

// --- where everyone else's caret is ------------------------------------------------------
const carets = new Map(); // peer id -> { a, h } relative positions, as JSON
let lastPresence = 0, presenceTimer = null;
function presence() {
  if (!live.text) return;
  const now = Date.now();
  clearTimeout(presenceTimer);
  if (now - lastPresence < 80) { presenceTimer = setTimeout(presence, 80); return; }
  lastPresence = now;
  const rel = (i) => Y.relativePositionToJSON(Y.createRelativePositionFromTypeIndex(live.text, i));
  live.sendJson({ t: 'presence', data: document.activeElement === src ? { a: rel(src.selectionStart), h: rel(src.selectionEnd) } : null });
}
document.addEventListener('selectionchange', () => { if (document.activeElement === src) presence(); });
src.addEventListener('blur', presence);
src.addEventListener('scroll', () => drawCarets());
addEventListener('resize', () => drawCarets());

// A copy of the textarea's text, laid out the same, to find where an index falls on screen.
const mirror = document.createElement('div');
mirror.setAttribute('aria-hidden', 'true');
mirror.className = 'edit-mirror';
document.body.append(mirror);
function at(index) {
  const cs = getComputedStyle(src);
  for (const p of ['font', 'lineHeight', 'paddingTop', 'paddingRight', 'paddingBottom', 'paddingLeft', 'borderTopWidth', 'borderLeftWidth', 'letterSpacing', 'tabSize', 'boxSizing']) mirror.style[p] = cs[p];
  mirror.style.width = `${src.clientWidth}px`;
  mirror.textContent = src.value.slice(0, index);
  const mark = document.createElement('span');
  mark.textContent = '​';
  mirror.append(mark);
  return { x: mark.offsetLeft, y: mark.offsetTop - src.scrollTop, h: mark.offsetHeight };
}
function drawCarets() {
  const layer = $('carets');
  if (!layer || !live.doc) return;
  const out = [];
  for (const [id, sel] of carets) {
    const peer = live.peers.get(id);
    if (!peer || !sel?.h) continue;
    let pos;
    try { pos = Y.createAbsolutePositionFromRelativePosition(Y.createRelativePositionFromJSON(sel.h), live.doc); } catch { continue; }
    if (!pos) continue;
    const p = at(pos.index);
    if (p.y < -p.h || p.y > src.clientHeight) continue;
    const c = document.createElement('div');
    c.className = 'edit-caret';
    c.style.cssText = `left:${p.x}px;top:${p.y}px;height:${p.h}px;--who:${colorOf(id)}`;
    const name = document.createElement('span');
    name.textContent = peer.name;
    c.append(name);
    out.push(c);
  }
  layer.replaceChildren(...out);
}

// --- classic: no room, as before ---------------------------------------------------------
const classic = {
  original: '', baseVersion: null,
  dirty() { return meta?.can_edit && !src.disabled && !src.readOnly && src.value !== this.original; },
  sync() { $('save').disabled = saving.pending || !this.dirty(); },
  input() {
    this.sync(); say('Unsaved changes'); previewSoon();
    if (!drafts.classic(this.dirty() ? { base: this.baseVersion, text: src.value } : null)) say('Storage unavailable · Keep this tab open');
  },
  start(text) {
    this.original = text; this.baseVersion = meta.latest_version;
    const saved = drafts.tab();
    if (saved?.text != null && saved.text !== text) {
      src.value = saved.text; this.baseVersion = saved.base;
      if (this.baseVersion === meta.latest_version) say('Unsaved changes from before were put back');
      else this.conflict(`Your draft started from v${this.baseVersion}. The note is now at v${meta.latest_version}.`);
    } else say(`v${meta.latest_version}`);
    this.sync();
  },
  conflict(message) {
    problem(message, { label: 'Load the current version', run() {
      if (!confirm('Replace your text with the current version? Copy anything you want to keep first.')) return;
      drafts.classic(null);
      load();
    } });
  },
  async save() {
    src.readOnly = true;
    const page = meta, text = src.value, q = new URLSearchParams({ base: String(this.baseVersion), summary: '1' });
    if ($('note').value.trim()) q.set('note', $('note').value.trim());
    try {
      const next = await json(await auth.request(`${api(meta.slug)}?${q}`, { method: 'PUT', body: text }));
      if (meta !== page) return;
      drafts.classic(null);
      if (recovery?.text === text) drafts.remove(recovery);
      this.original = text;
      location.href = openingAddress(next, { session: auth.session });
    } catch (e) {
      if (meta !== page) return;
      src.readOnly = false;
      if (e.status === 409) this.conflict(e.message);
      else problem(e.message);
    }
  },
};

const saving = singleAction((pending) => { if (!live.state) classic.sync(); $('save').textContent = pending ? 'Saving…' : 'Save as new version'; });
$('save').onclick = () => saving.run(async () => {
  if (live.state) { live.sendJson({ t: 'save', gen: live.gen, base: live.state.base, note: $('note').value.trim() }); return; }
  if (classic.dirty()) await classic.save();
});

function clearLocalDraft() {
  drafts.remove(recovery);
  offerLocalDraft();
}
async function confirmRecoverySaved(version) {
  const page = meta, saved = recovery;
  try {
    const r = await auth.request(`${api(page.slug)}/versions/${version}`);
    if (r.ok && await r.text() === saved.text && meta === page && recovery === saved) clearLocalDraft();
  } catch { /* keep the recovery copy until its saved version can be confirmed */ }
}
function offerLocalDraft(open = false) {
  const saved = recovery = (live.state?.editor ?? meta.can_edit) && drafts?.recovery(!!live.state);
  const panel = $('local-draft');
  panel.hidden = !saved;
  $('local-text').value = saved?.text ?? '';
  if (!saved) return;
  panel.open = open;
  const different = live.state && (saved.gen && saved.gen !== live.gen || saved.base !== live.state.base);
  panel.querySelector('summary').textContent = different
    ? `The note changed. Compare your unsent draft from v${saved.base}`
    : `Recover your unsent draft from v${saved.base}`;
  $('use-draft').onclick = () => {
    if (src.readOnly || (live.state && !live.synced)) { say('Reconnect to restore this draft'); return; }
    if (src.value !== saved.text && !confirm('Replace the current draft with this text? Other editors will see it.')) return;
    src.value = saved.text;
    src.dispatchEvent(new Event('input'));
    panel.open = false;
  };
  $('copy-draft').onclick = async () => {
    try { await navigator.clipboard.writeText(saved.text); say('Draft copied'); }
    catch { $('local-text').select(); say('Select Copy to keep this draft'); }
  };
  $('discard-draft').onclick = () => { if (confirm('Discard this saved copy?')) clearLocalDraft(); };
}

function disconnect() {
  live.epoch++;
  clearTimeout(live.retryTimer);
  live.opened = false;
  const ws = live.ws;
  live.ws = null;
  ws?.close();
}

/** Load the note: its details, then its room (or, failing that, its text as classic). */
async function load() {
  const request = loading.start();
  disconnect();
  previewing.cancel(); clearTimeout(timer);
  live.doc?.destroy();
  drafts = recovery = null;
  Object.assign(live, { pending: null, synced: false, stale: false, kept: false, state: null, gen: null, doc: null, text: null, lastSaved: '' });
  live.peers.clear(); carets.clear(); who(); $('carets')?.replaceChildren();
  meta = null; src.disabled = true; src.value = ''; setEditor(false);
  document.title = 'Edit';
  $('title').textContent = ''; $('cancel').removeAttribute('href'); $('note').value = ''; say('');
  $('local-draft').hidden = true; $('local-text').value = ''; $('preview').srcdoc = '';
  delete $('problem').dataset.keep; problem('');
  $('signin').hidden = auth.signedIn;
  try {
    const next = await json(await auth.request(`${api(SLUG)}?summary=1`, { signal: request.signal }));
    if (!request.current) return;
    meta = next;
    if (meta.kind === 'document' && !meta.synced) { location.replace(editingAddress(SLUG, 'document')); return; }
    if (meta.draft_key) drafts = noteDrafts(meta.draft_key, SLUG);
    document.title = `Edit: ${meta.title}`;
    $('title').textContent = meta.title;
    $('cancel').href = openingAddress(meta, { session: auth.session });
    const stop = !/\.(md|markdown)$/i.test(meta.slug) ? 'Only Markdown notes are edited here. Upload a new version of this page instead.'
      : meta.synced ? 'This note is kept in step with a folder by sync: edit the file there, or the next sync replaces what you save here.'
        : '';
    if (!stop && (!meta.can_edit || drafts)) {
      const timeout = new Promise((r) => setTimeout(() => r(false), 6000));
      const ok = await Promise.race([live.connect().catch(() => false), timeout]);
      if (!request.current) return;
      if (ok) {
        src.disabled = false;
        offerLocalDraft(); preview(); src.focus();
        return;
      }
    }
    disconnect();
    live.state = null;
    const r = await auth.request(`${api(meta.slug)}/versions/${meta.latest_version}`, { signal: request.signal });
    if (!r.ok) throw new Error(r.statusText);
    const text = await r.text();
    if (!request.current) return;
    src.value = text; src.disabled = false;
    setEditor(!stop && meta.can_edit);
    if (stop || !meta.can_edit) { problem(stop || 'Read only'); return; }
    classic.start(text);
    offerLocalDraft();
    preview();
    src.focus();
  } catch (e) { if (request.current) problem(e.status === 404 ? 'This note is missing or private. Sign in with an account that has access.' : e.message); }
  finally { request.finish(); }
}

// ⌘S / Ctrl+S saves, as an editor does.
addEventListener('keydown', (e) => { if ((e.metaKey || e.ctrlKey) && e.key === 's') { e.preventDefault(); $('save').click(); } });
// With no durable copy, give the editor a chance to copy the text before leaving.
addEventListener('beforeunload', (e) => {
  if (drafts?.atRisk || (live.pending && !live.pending.storage) || (!live.state && classic.dirty() && !saving.pending)) {
    e.preventDefault();
    e.returnValue = true;
  }
});
$('save-token').onclick = () => { auth.save($('tok').value); $('tok').value = ''; };
auth.subscribe(() => load());
load();
