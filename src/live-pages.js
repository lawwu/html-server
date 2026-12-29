// Live pages: several people changing one page's content at once, whatever the content is. A
// kind of page (a document's text, src/live-documents.js) says how its content is read from a
// version, changed and written back; this holds it, in the page's room (src/rooms.js), with a
// revision number. A browser sends its changes as steps made at a revision; the server applies
// them one batch at a time, in the order they come, and passes them on. A batch made at an
// older revision is answered with what it missed, and the browser moves its changes over that
// and sends them again (public/live-page.js).
//
// The content is kept in live_drafts as it changes and becomes a version when someone saves,
// or by itself a while after the last edit. A version published elsewhere is merged in, and
// before one is, unsaved edits become a version of their own.
//
// A kind is:
//   name            for messages: 'document'
//   owns(a)         whether this artifact row is one, open for editing
//   open(source, a) the content of a version (a Buffer), as a value: anything, never changed in place
//   source(value, a)    the version it makes: a Buffer or string
//   pack(value), unpack(json)   to and from the JSON kept and sent
//   apply(value, steps, { user, can })  → { value, steps }, or throws an ApiError the browser
//                   is shown. `can` is { edit, suggest, read } now: checking it is the kind's
//                   part, as is the size and shape of everything in `steps`
//   merge(value, published)  → { value, steps }, or null: steps from one to a version published elsewhere
//   same(a, b)      whether two values make the same version (optional: by their source)
//   reader(value)   the JSON for someone who may only read (optional: everything)
//   authors(value)  ids of people to name to those who may suggest (optional)
//
// From the browser: a binary message, the byte STEPS then JSON {gen, rev, client, steps};
// {t: 'save', note}, {t: 'sync', gen, rev}. To it: {t: 'hello'} on joining, {t: 'doc', ...}
// all of it, {t: 'steps', rev, steps, clients, people}, {t: 'read', doc} for a viewer,
// {t: 'refused'}, {t: 'state'}, {t: 'saved'}, {t: 'comments'}.
import { Buffer } from 'node:buffer';
import { randomBytes } from 'node:crypto';
import { displayName } from './permissions.js';
import { ApiError } from './text.js';

export const STEPS = 16; // apart from a note's kinds (public/note-protocol.js)
/** How long after the last edit it becomes a version, and after the last person leaves. */
export const SAVE_IDLE_MS = 60 * 1000;
export const SAVE_LEFT_MS = 10 * 1000;
/** How often a viewer is sent it again while it changes. */
const READ_MS = 700;
const MAX_STEPS = 500; // in one batch
const LOG_KEPT = 5000, LOG_STORED = 400;

const engines = new WeakMap();
/** The live pages of a store's server (roomHub attaches them). */
export const livePages = (store) => engines.get(store);

export function attachLivePages(hub, kinds, { idleMs = SAVE_IDLE_MS, leftMs = SAVE_LEFT_MS, readMs = READ_MS } = {}) {
  const { store } = hub;
  engines.get(store)?.stop();
  const docs = new Map(); // artifact id -> its live page
  const kindOf = (a) => (a && kinds.find((k) => k.owns(a))) || null;
  const accessOf = (viewer, a) => { const x = store.access(viewer).page(a); return { edit: x.publish, suggest: x.comment || x.publish, read: x.read }; };

  /** Everyone with a page open. On Cloudflare a connection may have come back from hibernation, without its role. */
  const conns = (d) => hub.connections(d.id).map((c) => { c.live ??= accessOf(c.viewerId, store.artifactById(d.id)); return c; });

  // --- one page -------------------------------------------------------------------------
  function open(a) {
    let d = docs.get(a.id);
    if (d) return d;
    const kind = kindOf(a), version = kind.open(store.readVersion(a).source, a);
    const draft = store.liveDraft(a.id);
    let kept = null;
    // A draft from when this page was of another kind isn't one of ours: start from the version.
    try { const s = JSON.parse(draft.state.toString('utf8')); if ((s.kind ?? kind.name) === kind.name) kept = { ...s, value: kind.unpack(s.doc) }; } catch { /* none */ }
    d = {
      id: a.id, kind, slug: a.slug, gen: kept ? draft.gen : randomBytes(9).toString('base64url'), latest: a.latest_version, base: a.latest_version,
      value: kept?.value ?? version, rev: kept?.rev ?? 0, log: kept?.log ?? [], by: draft?.updated_by ?? null,
      unsaved: !!kept && !!draft.unsaved, idleTimer: null, readTimer: null,
    };
    d.saved = version; // what the latest version holds
    if (!draft) store.createLiveDraft(d.id, state(d), d.gen, d.base);
    else if (!kept) store.saveLiveDraft(d.id, { state: state(d), previous: draft.gen, gen: d.gen, base: d.base, unsaved: false });
    docs.set(d.id, d);
    if (kept && draft.base_version !== a.latest_version && !d.unsaved) {
      const merged = kind.merge(d.value, version);
      if (merged) commit(d, merged, 'server', { quiet: true });
    }
    if (d.unsaved) saveSoon(d, leftMs);
    return d;
  }
  const state = (d) => Buffer.from(JSON.stringify({ kind: d.kind.name, doc: d.kind.pack(d.value), rev: d.rev, log: d.log.slice(-LOG_STORED) }));
  const bytes = (d, value) => Buffer.from(d.kind.source(value, store.artifactById(d.id)));
  const same = (d, x, y) => (d.kind.same ? d.kind.same(x, y) : bytes(d, x).equals(bytes(d, y)));
  const persist = (d) => store.saveLiveDraft(d.id, { state: state(d), gen: d.gen, base: d.base, unsaved: d.unsaved, by: d.by });

  /** Drop from memory what nobody has open: the draft has it all. */
  function release(d) {
    if (conns(d).length || d.idleTimer) return;
    clearTimeout(d.readTimer);
    docs.delete(d.id);
  }

  const nameFor = (id, viewer) => { const name = store.userName(id); return name ? displayName(name, viewer) : 'Someone'; };
  const people = (d, viewer) => Object.fromEntries([...new Set(d.kind.authors?.(d.value) ?? [])].map((id) => [id, nameFor(id, viewer)]));

  /** Take changes in: kept first, then everyone told, so nobody has seen what a crash would lose. */
  function commit(d, { value, steps }, client, { by = null, edits = false, quiet = false } = {}) {
    if (!steps.length) return;
    const before = { value: d.value, rev: d.rev, log: d.log, by: d.by, unsaved: d.unsaved };
    d.value = value;
    d.rev += steps.length;
    d.log = [...d.log, ...steps.map((step) => ({ step, client }))].slice(-LOG_KEPT);
    try {
      if (edits && !same(d, before.value, value)) { d.unsaved = true; d.by = by; }
      persist(d);
    } catch (e) { Object.assign(d, before); throw e; }
    if (quiet) return;
    for (const c of conns(d)) {
      if (c.live.suggest) hub.send(c, { t: 'steps', gen: d.gen, rev: before.rev, steps, clients: steps.map(() => client), people: by == null ? {} : { [by]: nameFor(by, c.viewerId) } });
    }
    if (d.unsaved !== before.unsaved) announce(d);
    readSoon(d);
    if (d.unsaved) saveSoon(d, idleMs);
  }

  const status = (d) => ({ base: d.base, unsaved: d.unsaved });
  const announce = (d) => { for (const c of conns(d)) hub.send(c, { t: 'state', ...status(d) }); };
  function sendAll(d, c) {
    c.live = accessOf(c.viewerId, store.artifactById(d.id));
    const can = { edit: c.live.edit, suggest: c.live.suggest };
    if (!can.suggest) return hub.send(c, { t: 'read', can, doc: (d.kind.reader ?? d.kind.pack)(d.value), ...status(d) });
    hub.send(c, { t: 'doc', gen: d.gen, rev: d.rev, doc: d.kind.pack(d.value), can, user: c.viewerId, people: people(d, c.viewerId), ...status(d) });
  }
  function readSoon(d) {
    if (d.readTimer || !conns(d).some((c) => !c.live.suggest)) return;
    d.readTimer = setTimeout(() => {
      d.readTimer = null;
      for (const c of conns(d)) if (!c.live.suggest) sendAll(d, c);
    }, readMs);
    d.readTimer.unref?.();
  }

  // --- versions -------------------------------------------------------------------------
  function saveSoon(d, ms) {
    clearTimeout(d.idleTimer);
    d.idleTimer = setTimeout(() => {
      d.idleTimer = null;
      try { save(d, d.by, 'autosaved'); } catch (e) { for (const c of conns(d)) hub.send(c, { t: 'error', error: `Not saved as a version: ${e.message}` }); }
      release(d);
    }, ms);
    d.idleTimer.unref?.();
  }
  /** Make what is here the next version. Nothing new to read: no version. */
  function save(d, by, note = '') {
    clearTimeout(d.idleTimer); d.idleTimer = null;
    if (!same(d, d.value, d.saved)) {
      const a = store.artifactById(d.id);
      if (kindOf(a) !== d.kind) throw new ApiError(409, `this ${d.kind.name} is no longer live`);
      const writer = by != null && accessOf(by, a).edit ? by : a.owner_id; // whoever wrote it may have lost their role since
      d.saving = true;
      try {
        d.latest = d.base = store.saveLiveVersion(writer, a.slug, bytes(d, d.value), { note, base: d.base, id: d.id, gen: d.gen, state: state(d) }).latest_version;
      } finally { d.saving = false; }
      d.saved = d.value;
    }
    d.unsaved = false;
    persist(d);
    for (const c of conns(d)) hub.send(c, { t: 'saved', version: d.base, by: by == null ? null : nameFor(by, c.viewerId), note });
    announce(d);
  }
  // A version is about to be published some other way. What is written here goes first, as a
  // version of its own: whoever publishes with a base hears that the document changed.
  store.beforeVersion = (slug) => {
    const a = store.find(slug, { exact: true });
    if (!kindOf(a)) return;
    let d = docs.get(a.id);
    if (d?.saving) return;
    if (!d) { if (!store.liveDraft(a.id)?.unsaved) return; d = open(a); }
    if (!d.unsaved) return;
    try { save(d, d.by, 'autosaved'); } catch (e) { console.error('live page not saved before a new version:', e.message); }
    release(d);
  };

  // --- what browsers send ---------------------------------------------------------------
  function missed(d, c, msg) {
    const n = d.rev - msg.rev;
    if (msg.gen !== d.gen || !Number.isSafeInteger(n) || n < 0 || n > d.log.length) return sendAll(d, c);
    const log = n ? d.log.slice(-n) : [];
    hub.send(c, { t: 'steps', gen: d.gen, rev: msg.rev, steps: log.map((l) => l.step), clients: log.map((l) => l.client), people: people(d, c.viewerId) });
  }
  const refuse = (d, c, error) => { hub.send(c, { t: 'refused', error }); sendAll(d, c); };

  function receive(d, c, msg) {
    const a = store.artifactById(d.id);
    c.live = accessOf(c.viewerId, a);
    published(d, a); // one may have landed just before the room's scheduled recheck
    if (!c.live.suggest) return refuse(d, c, `You can only read this ${d.kind.name}.`);
    if (msg.gen !== d.gen || msg.rev !== d.rev) return missed(d, c, msg);
    if (!Array.isArray(msg.steps) || !msg.steps.length || msg.steps.length > MAX_STEPS || typeof msg.client !== 'string') return refuse(d, c, 'That change was too large to send at once.');
    let next;
    try { next = d.kind.apply(d.value, msg.steps, { user: c.viewerId, can: c.live }); } catch (e) {
      return refuse(d, c, e instanceof ApiError ? e.message : `That change did not fit the ${d.kind.name}.`);
    }
    try { commit(d, next, msg.client.slice(0, 40), { by: c.viewerId, edits: c.live.edit }); } catch (e) {
      console.error('live change not kept:', e.message);
      refuse(d, c, 'The server could not keep that change. Copy it before leaving.');
    }
  }

  const liveOf = (room) => {
    const a = store.artifactById(room.id);
    return !room.note && kindOf(a) ? open(a) : null;
  };
  const wrap = (name, mine) => {
    const other = hub.handlers.get(name);
    hub.handlers.set(name, (h, target, ...rest) => {
      const room = target.room ?? target;
      const d = liveOf(room);
      return d ? mine(d, target, ...rest) : other?.(h, target, ...rest);
    });
  };
  // Joining says only which content this is: the browser answers with what it has (sync), so
  // one coming back after a drop gets what it missed and keeps what it hadn't sent yet.
  wrap('join', (d, c) => {
    c.live = accessOf(c.viewerId, store.artifactById(d.id));
    hub.send(c, { t: 'hello', gen: d.gen, rev: d.rev });
  });
  wrap('binary', (d, c, bytes) => {
    c.live ??= accessOf(c.viewerId, store.artifactById(d.id)); // back from hibernation
    let msg;
    try { if (bytes[0] === STEPS) msg = JSON.parse(bytes.subarray(1).toString('utf8')); } catch { /* refused below */ }
    if (!msg || typeof msg !== 'object') return hub.refuse(c, 'not a change to this page');
    return receive(d, c, msg);
  });
  wrap('json', (d, c, msg) => {
    c.live ??= accessOf(c.viewerId, store.artifactById(d.id));
    if (msg?.t === 'sync') { if (c.live.suggest) missed(d, c, msg); else sendAll(d, c); return true; }
    if (msg?.t !== 'save') return false;
    if (!accessOf(c.viewerId, store.artifactById(d.id)).edit) hub.send(c, { t: 'error', error: 'Only editors save versions.' });
    else try { save(d, c.viewerId, typeof msg.note === 'string' ? msg.note.slice(0, 200) : ''); } catch (e) { hub.send(c, { t: 'error', error: e.message }); }
    return true;
  });
  wrap('changed', (d, room, full) => {
    d.slug = full.slug;
    for (const c of room.conns) {
      const now = accessOf(c.viewerId, full);
      c.canEdit = now.edit;
      if (c.live && (now.edit !== c.live.edit || now.suggest !== c.live.suggest)) sendAll(d, c);
      c.live ??= now;
    }
    published(d, full);
  });
  function published(d, a) {
    if (a.latest_version <= d.base) return;
    const version = d.kind.open(store.readVersion(a).source, a);
    d.latest = d.base = a.latest_version;
    d.saved = version;
    if (!d.unsaved) {
      const merged = d.kind.merge(d.value, version);
      if (merged) commit(d, merged, 'server');
    }
    persist(d);
    announce(d);
  }
  const leave = hub.handlers.get('leave');
  hub.handlers.set('leave', (h, c) => {
    const d = docs.get(c.room.id);
    if (!d) return leave?.(h, c);
    if (c.room.conns.size) return undefined;
    // A socket can close after the database has: that mustn't throw out of the socket's event.
    try { if (d.unsaved) saveSoon(d, leftMs); } catch { /* the draft has it */ }
    return release(d);
  });
  (store.commentListeners ??= []).push((id) => {
    if (engines.get(store) !== engine || !hub.connections(id).length || !kindOf(store.artifactById(id))) return;
    for (const c of hub.connections(id)) hub.send(c, { t: 'comments' });
  });

  const engine = {
    open, save, docs, commit, published, release, nameFor, accessOf,
    stop() { for (const d of docs.values()) { clearTimeout(d.idleTimer); clearTimeout(d.readTimer); } docs.clear(); },
    /** A page's live content, for something other than a browser (the API, an agent): use it, then release(d). */
    page(slug, viewer, kind) {
      const a = store.readable(slug, viewer);
      if (kindOf(a) !== kind) return { a, d: null, can: null };
      const d = open(a);
      published(d, a);
      return { a, d, can: accessOf(viewer, a) };
    },
  };
  engines.set(store, engine);
  return engine;
}
