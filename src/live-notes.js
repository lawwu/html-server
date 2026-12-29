// Live notes: several people editing one Markdown note at once. The note's room (src/rooms.js)
// holds a Yjs document whose text, `source`, is the note's Markdown; editors send their edits
// as Yjs updates, the server applies them and passes them on, so everyone's text converges
// whatever order the edits cross in. Readers watch the same text arrive.
//
// The document is a *draft*: kept in the live_drafts table as it changes, so a restart or a
// hibernating Durable Object loses nothing typed, but a version of the note is made only when
// someone saves (or the draft has sat unsaved for AUTOSAVE_MS). Versions stay what they are
// everywhere else: whole, attributed, and refused if they'd overwrite one made meanwhile.
//
// Binary messages are one byte of kind, then the payload:
//   SYNC1  a state vector: "send me what I'm missing"    server → browser, on joining
//   SYNC2  an update with everything the server has        server → browser, on joining
//   UPDATE a change, including a remote edit               server → browser
//   EDIT   a change with its generation, base and sequence browser → server
// and JSON ones: {t: 'note', gen, base, latest, unsaved, editor} on joining and when that
// changes; {t: 'save', gen, base, note} and {t: 'reset', gen, base} from an editor;
// {t: 'kept', gen, seq} once an edit is durable; {t: 'saved', version, by};
// {t: 'newer', version} when a version is made elsewhere while there are unsaved changes.
import { randomBytes } from 'node:crypto';
import * as Y from 'yjs';
import { ACTIVE } from './lifecycle.js';
import { ApiError } from './text.js';
import { displayName } from './permissions.js';

import { SYNC1, SYNC2, UPDATE, EDIT, readEdit } from '../public/note-protocol.js';
export { SYNC1, SYNC2, UPDATE };
/** How long after the last edit the draft is written to the database. */
export const DRAFT_SAVE_MS = 1000;
/** How long unsaved changes may sit, nobody typing, before they're saved as a version. */
export const AUTOSAVE_MS = 2 * 60 * 1000;
/** The longest note this edits live, in characters. */
export const MAX_NOTE_CHARS = 2 * 1024 * 1024;

const NOTE_RE = /\.(md|markdown)$/i;
const frame = (kind, bytes) => { const out = new Uint8Array(bytes.length + 1); out[0] = kind; out.set(bytes, 1); return Buffer.from(out); };

/** Is this page one whose room edits it live? A Markdown note that sync doesn't own. */
export const isLiveNote = (a) => !!a && a.kind !== 'document' && NOTE_RE.test(a.slug) && !a.source && a.state === ACTIVE;

/** Teach a room hub (src/rooms.js) to edit Markdown notes live. Timers are the hub's to override in tests. */
export function attachLiveNotes(hub, { draftMs = DRAFT_SAVE_MS, autosaveMs = AUTOSAVE_MS } = {}) {
  const store = hub.store;
  const detached = hub.detachedDrafts ??= new Map(); // empty rooms waiting for autosave
  const text = (n) => n.doc.getText('source');

  /** The note a room edits, loaded the first time it's needed: from its draft, or its latest version. */
  function noteOf(room) {
    if (room.note !== undefined) return room.note;
    const previous = detached.get(room.id);
    if (previous) {
      clearTimeout(previous.idleTimer);
      previous.doc.destroy();
      detached.delete(room.id);
    }
    const a = store.artifactById(room.id);
    if (!isLiveNote(a)) return (room.note = null);
    const n = { doc: new Y.Doc(), revision: store.revision, latest: a.latest_version, base: a.latest_version, saved: '', gen: '', by: null, unsaved: false, draftTimer: null, idleTimer: null };
    const draft = store.liveDraft(a.id);
    n.saved = store.readVersion(a).source.toString('utf8');
    if (draft) {
      Y.applyUpdate(n.doc, draft.state);
      Object.assign(n, { gen: draft.gen, base: draft.base_version, by: draft.updated_by, unsaved: draft.unsaved });
      if (draft.base_version !== a.latest_version) {
        // The draft started from an older version: compare with that one.
        try { n.saved = store.readVersion(a, draft.base_version).source.toString('utf8'); } catch { n.saved = ''; }
      }
      if (!n.unsaved && (draft.base_version !== a.latest_version || text(n).toString() !== n.saved)) reseed(n, a);
    } else {
      n.gen = randomBytes(9).toString('base64url');
      text(n).insert(0, n.saved);
      store.createLiveDraft(room.id, Y.encodeStateAsUpdate(n.doc), n.gen, n.base);
    }
    observe(room, n);
    if (n.unsaved) scheduleAutosave(room, n);
    return (room.note = n);
  }

  function observe(room, n) {
    n.doc.on('update', (update, origin) => {
      // Pass every change on, to everyone but whoever sent it.
      for (const c of room.conns) if (c !== origin) hub.send(c, frame(UPDATE, update));
      const now = text(n).toString() !== n.saved;
      if (now !== n.unsaved) { n.unsaved = now; announce(room, n); }
      scheduleDraft(room, n);
      scheduleAutosave(room, n);
    });
  }

  // An independent upload or explicit reset starts a new document. Old Yjs updates
  // must never apply to its text, including updates already on their way to us.
  function reseed(n, a, room) {
    const doc = new Y.Doc(), gen = randomBytes(9).toString('base64url'), base = a.latest_version;
    const saved = store.readVersion(a, base).source.toString('utf8');
    doc.getText('source').insert(0, saved);
    store.saveLiveDraft(a.id, { state: Y.encodeStateAsUpdate(doc), previous: n.gen, gen, base, unsaved: false });
    clearTimeout(n.idleTimer); clearTimeout(n.draftTimer);
    n.doc.destroy();
    Object.assign(n, { doc, gen, base, saved, latest: base, revision: store.revision, unsaved: false, by: null, idleTimer: null, draftTimer: null });
    if (room) {
      observe(room, n);
      for (const c of room.conns) { c.pendingEdit = null; sync(c, n); }
    }
  }

  function acknowledge(room, n) {
    for (const c of room.conns) {
      if (c.pendingEdit == null) continue;
      hub.send(c, { t: 'kept', gen: n.gen, seq: c.pendingEdit });
      c.pendingEdit = null;
    }
  }

  function writeDraft(room, n) {
    clearTimeout(n.draftTimer); n.draftTimer = null;
    store.saveLiveDraft(room.id, { state: Y.encodeStateAsUpdate(n.doc), gen: n.gen, base: n.base, unsaved: n.unsaved, by: n.by });
    acknowledge(room, n);
  }
  function scheduleDraft(room, n) {
    if (n.draftTimer) return;
    n.draftTimer = setTimeout(() => {
      try { writeDraft(room, n); } catch (e) {
        console.error('live draft not kept:', e.message);
        for (const c of room.conns) hub.send(c, { t: 'error', error: 'The draft could not be saved on the server. Keep a copy before leaving.' });
      }
    }, draftMs);
    n.draftTimer.unref?.();
  }
  function scheduleAutosave(room, n) {
    clearTimeout(n.idleTimer);
    if (!n.unsaved || n.latest !== n.base) return;
    n.idleTimer = setTimeout(() => {
      n.idleTimer = null;
      if (!n.unsaved || n.by == null) return;
      try { save(room, n, n.by, 'autosaved'); } catch (e) {
        for (const c of room.conns) hub.send(c, { t: 'error', error: `autosave failed: ${e.message}` });
      }
      if (!room.conns.size) {
        detached.delete(room.id);
        n.doc.destroy();
      }
    }, autosaveMs);
    n.idleTimer.unref?.();
  }

  const state = (n, conn) => ({ t: 'note', gen: n.gen, base: n.base, latest: store.artifactById(conn.room.id)?.latest_version ?? n.base, unsaved: n.unsaved, editor: conn.canEdit });
  function announce(room, n) { for (const c of room.conns) hub.send(c, state(n, c)); }

  /** Save the draft as the note's next version, as `userId`. */
  function save(room, n, userId, note = '') {
    const body = text(n).toString();
    const a = store.artifactById(room.id);
    if (!isLiveNote(a)) throw new ApiError(409, 'this note is no longer live');
    const res = store.saveLiveVersion(userId, a.slug, Buffer.from(body), {
      note, base: n.base, id: room.id, gen: n.gen, state: Y.encodeStateAsUpdate(n.doc),
    });
    n.latest = n.base = res.latest_version; n.saved = body; n.unsaved = false;
    clearTimeout(n.idleTimer); n.idleTimer = null;
    clearTimeout(n.draftTimer); n.draftTimer = null;
    acknowledge(room, n);
    const who = store.userName(userId);
    for (const c of room.conns) hub.send(c, { t: 'saved', version: n.base, by: who && displayName(who, c.viewerId), note });
    announce(room, n);
    return res;
  }

  hub.handlers.set('join', (_, conn) => {
    const n = noteOf(conn.room);
    if (!n) return;
    conn.joinedGen = n.gen;
    sync(conn, n);
  });

  function sync(conn, n) {
    hub.send(conn, state(n, conn));
    hub.send(conn, frame(SYNC2, Y.encodeStateAsUpdate(n.doc)));
    hub.send(conn, frame(SYNC1, Y.encodeStateVector(n.doc)));
  }

  // Older editors sent plain UPDATE frames. Only accept them on the document
  // they actually joined. New editors include identity even after hibernation.
  function current(conn, n, msg) {
    return msg.gen == null ? conn.joinedGen === n.gen : msg.gen === n.gen && msg.base === n.base;
  }
  function stale(conn, n) {
    hub.send(conn, { t: 'stale' });
    sync(conn, n);
  }

  hub.handlers.set('binary', (_, conn, bytes) => {
    const n = noteOf(conn.room);
    if (!n) return hub.refuse(conn, 'this room takes no binary messages');
    const kind = bytes[0], body = bytes.subarray(1);
    if (kind === SYNC1) {
      try { hub.send(conn, frame(SYNC2, Y.encodeStateAsUpdate(n.doc, body))); }
      catch { hub.refuse(conn, 'invalid note state vector'); }
      return;
    }
    if (kind !== UPDATE && kind !== EDIT) return hub.refuse(conn, 'unknown message kind');
    if (!conn.canEdit) return hub.send(conn, { t: 'error', error: 'only editors change this note' });
    if (text(n).length > MAX_NOTE_CHARS) return hub.send(conn, { t: 'error', error: 'the note is too long to edit live: save it, or upload a new version' });
    try {
      const edit = kind === EDIT ? readEdit(bytes) : { update: body };
      // A publish may have landed just before the room's scheduled recheck.
      if (n.revision !== store.revision) {
        n.latest = store.artifactById(conn.room.id)?.latest_version;
        n.revision = store.revision;
      }
      if (!current(conn, n, edit) || n.latest !== n.base) return stale(conn, n);
      n.by = conn.viewerId;
      Y.applyUpdate(n.doc, edit.update, conn);
      if (kind === EDIT) {
        conn.pendingEdit = edit.seq;
        scheduleDraft(conn.room, n); // also acknowledge an idempotent replay
      }
    } catch { return hub.refuse(conn, 'not a Yjs update'); }
  });

  hub.handlers.set('json', (_, conn, msg) => {
    if (msg?.t !== 'save' && msg?.t !== 'reset') return false;
    const n = noteOf(conn.room);
    if (!n) return false;
    if (!conn.canEdit) { hub.send(conn, { t: 'error', error: 'only editors save this note' }); return true; }
    if (!current(conn, n, msg)) { stale(conn, n); return true; }
    if (msg.t === 'save') {
      if (!n.unsaved) { hub.send(conn, { t: 'error', error: 'nothing to save' }); return true; }
      try { save(conn.room, n, conn.viewerId, typeof msg.note === 'string' ? msg.note.slice(0, 200) : ''); } catch (e) {
        hub.send(conn, { t: 'error', error: e.message, status: e.status });
      }
    } else {
      // Start over from the latest version, dropping what's unsaved (the editor asked first).
      const a = store.artifactById(conn.room.id);
      if (!isLiveNote(a)) { hub.refuse(conn, 'this note is no longer live'); return true; }
      if (msg.latest != null && msg.latest !== a.latest_version) stale(conn, n);
      else reseed(n, a, conn.room);
    }
    return true;
  });

  // A version made elsewhere (the CLI, MCP, a restore), a page moved, an editor's rights changed.
  hub.handlers.set('changed', (_, room, full) => {
    for (const c of room.conns) c.canEdit = store.access(c.viewerId).page(full).edit;
    const n = room.note;
    if (!n) return;
    n.latest = full.latest_version;
    n.revision = store.revision;
    if (full.latest_version > n.base) {
      if (!n.unsaved) return reseed(n, full, room);
      clearTimeout(n.idleTimer); n.idleTimer = null;
      for (const c of room.conns) hub.send(c, { t: 'newer', version: full.latest_version });
    }
    announce(room, n);
  });

  hub.handlers.set('leave', (_, conn) => {
    const room = conn.room, n = room.note;
    if (!n || room.conns.size) return;
    // Keep the generation even when clean: the last editor may keep typing offline.
    // A socket can close after the database has (the server stopping): that mustn't throw out of the socket's event.
    if (n.draftTimer) { try { writeDraft(room, n); } catch (e) { console.error('live draft not kept:', e.message); } }
    if (n.unsaved && n.by != null && n.idleTimer) detached.set(room.id, n);
    else { clearTimeout(n.idleTimer); n.doc.destroy(); }
  });

  return { noteOf, save };
}
