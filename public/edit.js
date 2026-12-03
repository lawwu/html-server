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
import { browserSignIn } from './signin.js';
import { latestRequest, singleAction } from './async-state.js';

const auth = browserSignIn();
const SLUG = document.body.dataset.slug;
const $ = (id) => document.getElementById(id);
const src = $('source');
const api = (slug) => `/api/artifacts/${encodeURIComponent(slug)}`;
const SYNC1 = 0, SYNC2 = 1, UPDATE = 2;
const DRAFT = `edit:${SLUG}`;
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

function readingUrl(page) {
  return page.visibility !== 'public' && page.share_url && !auth.session ? page.share_url : page.url;
}

// --- live: the note's room ---------------------------------------------------------------
const live = {
  ws: null, doc: null, text: null, gen: null, state: null, me: null, peers: new Map(), retry: 0, retryTimer: null, opened: false, lastSaved: '',

  epoch: 0,
  /** Join the room, again after a drop. Resolves true once the note's text has arrived. */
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
          if (data[0] === SYNC2) settle(true);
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
      if (msg.gen !== this.gen) this.fresh(msg.gen);
      this.state = msg; this.retry = 0; this.opened = true;
      setEditor(msg.editor);
      status();
      if (msg.latest > msg.base && msg.unsaved) newer(msg.latest);
      else if ($('problem').dataset.keep === 'conflict') { delete $('problem').dataset.keep; problem(''); }
      else if (!$('problem').dataset.keep) problem('');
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
    const had = this.doc && this.gen != null;
    const mine = src.value;
    this.doc?.destroy();
    this.doc = new Y.Doc();
    this.text = this.doc.getText('source');
    this.gen = gen;
    this.doc.on('update', (update, origin) => {
      if (origin !== 'remote') this.send(UPDATE, update);
    });
    this.text.observe((event) => { if (event.transaction.origin === 'remote') { previewSoon(); drawCarets(); } });
    if (had && mine) {
      problem('The draft on the server was started over while you were away, so your copy was replaced with it.', {
        label: 'Copy what I had', run: () => navigator.clipboard?.writeText(mine),
      });
      $('problem').dataset.keep = '1';
    }
  },

  bytes(data) {
    const kind = data[0], body = data.subarray(1);
    if (kind === SYNC1) {
      const missing = Y.encodeStateAsUpdate(this.doc, body); // what this page typed while away
      if (this.state?.editor && missing.length > 2) this.send(UPDATE, missing);
    } else if (kind === SYNC2 || kind === UPDATE) {
      keepCaret(() => Y.applyUpdate(this.doc, body, 'remote'));
    }
  },

  send(kind, bytes) {
    if (this.ws?.readyState !== WebSocket.OPEN) return; // offline: the server asks for it on reconnecting (SYNC1)
    const out = new Uint8Array(bytes.length + 1);
    out[0] = kind; out.set(bytes, 1);
    this.ws.send(out);
  },
  sendJson(msg) { if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(msg)); },

  closed(e) {
    this.peers.clear(); carets.clear(); who(); drawCarets();
    if (e.code === 4403 || e.code === 4404) { src.readOnly = true; problem('You can no longer edit this note: it was made private, moved or deleted.'); return; }
    if (!this.opened) return;
    say('Offline: your changes will be sent when the connection is back');
    const wait = Math.min(30000, 500 * 2 ** this.retry++);
    this.retryTimer = setTimeout(() => this.connect().catch(() => this.closed({ code: 1006 })), wait);
  },
};

function setEditor(allowed) {
  src.readOnly = !allowed;
  src.closest('.edit').classList.toggle('watching', !allowed);
  $('note').disabled = !allowed;
  if (!allowed) { $('save').disabled = true; $('local-draft').hidden = true; }
}

function status() {
  const s = live.state;
  if (!s) return;
  const others = [...live.peers.values()].filter((p) => p.editor).length;
  if (s.unsaved) live.lastSaved = '';
  say([live.lastSaved || `v${s.base}`, s.unsaved ? 'Unsaved changes' : live.lastSaved ? '' : 'Saved', !s.editor ? 'Read only' : ''].filter(Boolean).join(' · '));
  $('save').disabled = !s.editor || !s.unsaved;
  $('save').title = others ? 'Saves everyone\'s changes as the next version' : '';
}

function newer(version) {
  problem(`v${version} of this note was published while these changes were unsaved. Saving now would overwrite it.`, {
    label: `Start from v${version}`,
    run: () => { if (confirm(`Drop the unsaved changes, everyone's, and start from v${version}? Copy anything you want to keep first.`)) live.sendJson({ t: 'reset' }); },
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
    try { if (this.dirty()) sessionStorage.setItem(DRAFT, JSON.stringify({ base: this.baseVersion, text: src.value })); else sessionStorage.removeItem(DRAFT); } catch { /* this tab only */ }
  },
  start(text) {
    this.original = text; this.baseVersion = meta.latest_version;
    let saved = null;
    try { saved = JSON.parse(sessionStorage.getItem(DRAFT)); } catch { /* none */ }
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
      clearLocalDraft();
      load();
    } });
  },
  async save() {
    const text = src.value, q = new URLSearchParams({ base: String(this.baseVersion) });
    if ($('note').value.trim()) q.set('note', $('note').value.trim());
    try {
      const next = await json(await auth.request(`${api(meta.slug)}?${q}`, { method: 'PUT', body: text }));
      try { sessionStorage.removeItem(DRAFT); } catch { /* nothing kept */ }
      this.original = text;
      location.href = readingUrl(next);
    } catch (e) {
      if (e.status === 409) this.conflict(e.message);
      else problem(e.message);
    }
  },
};

const saving = singleAction((pending) => { if (!live.state) classic.sync(); $('save').textContent = pending ? 'Saving…' : 'Save as new version'; });
$('save').onclick = () => saving.run(async () => {
  if (live.state) { live.sendJson({ t: 'save', note: $('note').value.trim() }); return; }
  if (classic.dirty()) await classic.save();
});

// A private tab draft may predate live editing or come from a period without WebSockets.
function clearLocalDraft() {
  try { sessionStorage.removeItem(DRAFT); } catch { /* storage unavailable */ }
  $('local-draft').hidden = true;
}
async function confirmRecoverySaved(version) {
  const page = meta, text = $('local-text').value;
  try {
    const r = await auth.request(`${api(page.slug)}/versions/${version}`);
    if (r.ok && await r.text() === text && meta === page && $('local-text').value === text) clearLocalDraft();
  } catch { /* keep the recovery copy until its saved version can be confirmed */ }
}
function offerLocalDraft() {
  let saved;
  try { saved = JSON.parse(sessionStorage.getItem(DRAFT)); } catch { return; }
  if (typeof saved?.text !== 'string' || !live.state?.editor) return;
  $('local-text').value = saved.text;
  $('local-draft').hidden = false;
  $('use-draft').onclick = () => {
    if (!live.state?.editor || src.readOnly || live.ws?.readyState !== WebSocket.OPEN) return;
    if (src.value !== saved.text && !confirm('Replace the shared draft with this tab’s text?')) return;
    src.value = saved.text;
    src.dispatchEvent(new Event('input'));
    $('local-draft').open = false;
    // Keep the recovery copy until the user saves the restored text or discards it.
  };
  $('discard-draft').onclick = () => { if (confirm('Discard this tab’s saved copy?')) clearLocalDraft(); };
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
  Object.assign(live, { state: null, gen: null, doc: null, text: null, lastSaved: '' });
  live.peers.clear(); carets.clear();
  meta = null; src.disabled = true; src.value = ''; $('save').disabled = true;
  $('local-draft').hidden = true; $('local-text').value = ''; $('preview').srcdoc = '';
  delete $('problem').dataset.keep; problem('');
  $('signin').hidden = auth.signedIn;
  try {
    const next = await json(await auth.request(api(SLUG), { signal: request.signal }));
    if (!request.current) return;
    meta = next;
    document.title = `Edit: ${meta.title}`;
    $('title').textContent = meta.title;
    $('cancel').href = readingUrl(meta);
    const stop = !/\.(md|markdown)$/i.test(meta.slug) ? 'Only Markdown notes are edited here. Upload a new version of this page instead.'
      : meta.synced ? 'This note is kept in step with a folder by sync: edit the file there, or the next sync replaces what you save here.'
        : '';
    if (!stop) {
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
    preview();
    src.focus();
  } catch (e) { if (request.current) problem(e.status === 404 ? 'No such note, or it is private: sign in as its owner.' : e.message); }
  finally { request.finish(); }
}

// ⌘S / Ctrl+S saves, as an editor does.
addEventListener('keydown', (e) => { if ((e.metaKey || e.ctrlKey) && e.key === 's') { e.preventDefault(); $('save').click(); } });
// Live, the server keeps the draft: leaving loses nothing. Classic, unsaved text is only here.
addEventListener('beforeunload', (e) => { if (!live.state && classic.dirty() && !saving.pending) e.preventDefault(); });
$('save-token').onclick = () => { auth.save($('tok').value); $('tok').value = ''; };
auth.subscribe(() => load());
load();
