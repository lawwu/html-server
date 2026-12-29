// Rooms: the live channel of one page. Whoever can read a page can join its room, and sees
// who else is there, their cursors (presence the page relays and never stores), changes to
// the page's data as they're written (from a browser, the CLI, MCP or an agent), and, for a
// Markdown note, its edits as they're typed (src/live-notes.js) or, for a document, its
// edits and suggestions (src/live-documents.js), or a sheet's cells (src/live-sheets.js).
//
// The hub is runtime-neutral and holds rooms in memory, which is right because one process
// serves a database (src/postgres.js) and Cloudflare sends every request to one Durable
// Object. A transport hands it connections: node:http through `ws` (attachRooms, below),
// Cloudflare through its own WebSockets (cloudflare/worker.js). A connection is anything
// with send(string | bytes) and close(code, reason).
//
// A browser can't put a token on a WebSocket, so the opener first asks for a ticket over
// HTTP, as the viewer, and connects with it (?ticket=): one use, 30 seconds, for one page.
import { Buffer } from 'node:buffer';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { ACTIVE } from './lifecycle.js';
import { displayName } from './permissions.js';
import { ApiError } from './text.js';
import { documentKind } from './live-documents.js';
import { sheetKind } from './live-sheets.js';
import { attachLiveNotes } from './live-notes.js';
import { attachLivePages } from './live-pages.js';

export const TICKET_SECONDS = 30;
export const ROOM_MAX_CONNECTIONS = 50;
export const PRESENCE_MAX_BYTES = 4096;
export const MESSAGES_PER_SECOND = 30;
export const BINARY_MAX_BYTES = 1024 * 1024;
// Close codes a page can tell apart.
export const CLOSE = { lostAccess: 4403, full: 4429, tooBig: 4413, badMessage: 4400, gone: 4404 };
const ROOM_PATH_RE = /^\/api\/artifacts\/(.+)\/room$/;

/** The kinds of page edited live as something other than text (src/live-pages.js). */
export const LIVE_KINDS = [documentKind, sheetKind];

const hubs = new WeakMap();
/** The one hub of this store's server. `timings`: { notes, pages }, how long each engine waits,
 * for tests; only whoever asks first can give them. */
export function roomHub(store, timings) {
  let hub = hubs.get(store);
  if (hub && timings) throw new Error('this store has its rooms already');
  if (!hub) {
    hub = new RoomHub(store);
    hub.engines = [attachLiveNotes(hub, timings?.notes), attachLivePages(hub, LIVE_KINDS, timings?.pages)];
    hubs.set(store, hub);
  }
  return hub;
}

/** The page a room address is for (/api/artifacts/<name>/room), or null. */
export function roomSlug(pathname) {
  try { return ROOM_PATH_RE.exec(decodeURIComponent(pathname))?.[1] ?? null; } catch { return null; }
}

export class RoomHub {
  /** @param store the Store; `now` in ms, for tests. */
  constructor(store, { now = () => Date.now() } = {}) {
    this.store = store;
    this.now = now;
    this.rooms = new Map(); // artifact id -> { id, conns: Set, engine, and what its engine keeps }
    this.nextId = 1;
    /**
     * What edits pages live: each { owns(page, room), join(conn), binary(conn, bytes),
     * json(conn, msg) → handled, changed(room, page), leave(conn) }. No two own the same page.
     */
    this.engines = [];
    store.pageDataListeners.push((event) => this.#dataChanged(event));
    store.changeListeners.push((access) => {
      if (access == null) this.#scheduleRecheck();
      else this.recheck(access);
    });
  }

  /** The engine that edits this room's page live, or null. It keeps the room for as long as it owns the page. */
  #engine(room) {
    const a = this.store.artifactById(room.id);
    if (!room.engine?.owns(a, room)) room.engine = this.engines.find((e) => e.owns(a, room)) ?? null;
    return room.engine;
  }

  // --- tickets -----------------------------------------------------------------------
  /** A ticket to this page's room, for whoever may read it. `anon`: a browser's own reader id (page data's X-Reader). */
  ticket(slug, viewerId, anon) {
    const a = this.store.readable(slug, viewerId);
    if (a.state !== ACTIVE) throw new ApiError(404, 'no such artifact');
    if (anon != null && !/^[A-Za-z0-9_-]{16,64}$/.test(anon)) throw new ApiError(400, 'bad reader id');
    const expires = Math.floor(this.now() / 1000) + TICKET_SECONDS;
    const nonce = randomBytes(9).toString('base64url');
    this.store.issueRoomTicket(nonce, expires, this.now() / 1000);
    const body = Buffer.from(JSON.stringify({ p: a.id, v: viewerId ?? null, a: viewerId == null ? anon ?? null : null, e: expires, n: nonce })).toString('base64url');
    return { ticket: `${body}.${this.#sign(body)}`, expires_at: expires, url: `/api/artifacts/${encodeURIComponent(a.slug)}/room` };
  }

  #sign(body) { return createHmac('sha256', this.store.visitorSecret).update(`room/${body}`).digest('base64url'); }

  /**
   * What a ticket is good for: { artifactId, viewerId, anon }, or an ApiError. Checked
   * against the page it was asked for, its expiry, its one use, and that its viewer may
   * still read the page.
   */
  redeem(ticket, slug) {
    const [body, sig] = String(ticket ?? '').split('.');
    const want = body ? this.#sign(body) : '';
    if (!sig || sig.length !== want.length || !timingSafeEqual(Buffer.from(sig), Buffer.from(want))) throw new ApiError(403, 'bad ticket');
    const t = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    const nowS = this.now() / 1000;
    if (t.e < nowS) throw new ApiError(403, 'this ticket has expired: ask for another');
    const a = this.store.artifactById(t.p);
    if (!a || a.state !== ACTIVE || (slug != null && !this.store.sameName(a.slug, slug) && this.store.address(slug)?.id !== a.id)) throw new ApiError(403, 'this ticket is for another page');
    if (!this.store.access(t.v).page(a).read) throw new ApiError(403, 'you can no longer read this page');
    if (!this.store.consumeRoomTicket(t.n, nowS)) throw new ApiError(403, 'this ticket has been used: ask for another');
    return { artifactId: a.id, viewerId: t.v, anon: t.a };
  }


  // --- connections -------------------------------------------------------------------
  /**
   * Join a room with a redeemed ticket. `socket`: { send(data), close(code, reason) }.
   * `restore`: a connection's saved state, when a transport brings one back (Cloudflare,
   * after hibernating). Returns the connection, or null if it was turned away.
   */
  join({ artifactId, viewerId, anon }, socket, { restore } = {}) {
    const a = this.store.artifactById(artifactId);
    if (!a || a.state !== ACTIVE) { socket.close(CLOSE.gone, 'no such page'); return null; }
    const access = this.store.access(viewerId).page(a);
    if (!access.read) { socket.close(CLOSE.lostAccess, 'you can no longer read this page'); return null; }
    let room = this.rooms.get(artifactId);
    if (!room) { room = { id: artifactId, conns: new Set() }; this.rooms.set(artifactId, room); }
    if (room.conns.size >= ROOM_MAX_CONNECTIONS && !restore) { socket.close(CLOSE.full, 'this room is full'); return null; }
    const conn = {
      id: restore?.id ?? `c${this.nextId++}`, room, socket, viewerId: viewerId ?? null, anon: anon ?? null,
      name: viewerId == null ? null : this.store.userName(viewerId), canEdit: access.edit,
      budget: MESSAGES_PER_SECOND, refilled: this.now(),
    };
    if (restore) this.nextId = Math.max(this.nextId, Number(String(restore.id).slice(1)) + 1);
    room.conns.add(conn);
    if (!restore) {
      this.#send(conn, { t: 'welcome', you: this.#peer(conn, conn), page: a.slug, peers: [...room.conns].filter((c) => c !== conn).map((c) => this.#peer(c, conn)) });
      for (const other of room.conns) if (other !== conn) this.#send(other, { t: 'join', peer: this.#peer(conn, other) });
      this.#engine(room)?.join(conn);
    }
    return conn;
  }

  /** What a transport keeps of a connection to bring it back (Cloudflare's serializeAttachment). */
  saved(conn) { return { id: conn.id, artifactId: conn.room.id, viewerId: conn.viewerId, anon: conn.anon }; }

  /** How one person in the room is shown to another: a name, masked as the page masks names. */
  #peer(conn, to) {
    return { id: conn.id, name: conn.name ? displayName(conn.name, to.viewerId) : 'Guest', editor: conn.canEdit };
  }

  leave(conn) {
    const room = conn?.room;
    if (!room || !room.conns.delete(conn)) return;
    for (const other of room.conns) this.#send(other, { t: 'leave', id: conn.id });
    for (const engine of this.engines) engine.leave(conn); // any may still hold something of it
    if (!room.conns.size) this.rooms.delete(room.id);
  }

  /** A message from a connection: presence (JSON text) or, for a live note, Yjs bytes. */
  message(conn, data, isBinary) {
    if (!conn?.room.conns.has(conn)) return;
    // A small budget a second, refilled as time passes: a page can't flood the room.
    const t = this.now();
    conn.budget = Math.min(MESSAGES_PER_SECOND, conn.budget + ((t - conn.refilled) / 1000) * MESSAGES_PER_SECOND);
    conn.refilled = t;
    if (conn.budget < 1) return this.#drop(conn, CLOSE.full, 'too many messages');
    conn.budget -= 1;
    if (isBinary) {
      if (data.length > BINARY_MAX_BYTES) return this.#drop(conn, CLOSE.tooBig, 'message too large');
      const engine = this.#engine(conn.room);
      return engine ? engine.binary(conn, Buffer.from(data)) : this.#drop(conn, CLOSE.badMessage, 'this room takes no binary messages');
    }
    const text = Buffer.isBuffer(data) ? data.toString('utf8') : String(data);
    if (Buffer.byteLength(text) > PRESENCE_MAX_BYTES) return this.#drop(conn, CLOSE.tooBig, 'presence is at most 4 KB');
    let msg;
    try { msg = JSON.parse(text); } catch { return this.#drop(conn, CLOSE.badMessage, 'not JSON'); }
    if (msg?.t === 'presence') {
      for (const other of conn.room.conns) if (other !== conn) this.#send(other, { t: 'presence', from: conn.id, data: msg.data ?? null });
      return;
    }
    if (this.#engine(conn.room)?.json(conn, msg)) return;
    this.#send(conn, { t: 'error', error: `unknown message type: ${String(msg?.t).slice(0, 40)}` });
  }

  /** Close a connection that sent what this room doesn't take. */
  refuse(conn, reason) { this.#drop(conn, CLOSE.badMessage, reason); }

  #drop(conn, code, reason) {
    this.leave(conn);
    try { conn.socket.close(code, reason); } catch { /* already closed */ }
  }

  /** Send to one connection; JSON for an object, as is for bytes. */
  send(conn, msg) { return this.#send(conn, msg); }
  #send(conn, msg) {
    try { conn.socket.send(Buffer.isBuffer(msg) || msg instanceof Uint8Array ? msg : JSON.stringify(msg)); } catch { /* gone: its close will come */ }
  }

  /** The connections in a page's room. */
  connections(artifactId) { return [...(this.rooms.get(artifactId)?.conns ?? [])]; }

  // --- what happens elsewhere --------------------------------------------------------
  /** Page data written: tell everyone in the room who may read it. */
  #dataChanged({ artifactId, scope, items = [], cleared = false }) {
    const room = this.rooms.get(artifactId);
    if (!room) return;
    for (const conn of room.conns) {
      const reader = conn.viewerId != null ? `u${conn.viewerId}` : conn.anon != null ? `a${conn.anon}` : null;
      // A reader's own ('mine') values are theirs alone; 'each' and 'shared' are everyone's.
      const theirs = items.filter((i) => scope !== 'mine' || i.reader === reader).map((i) => ({
        key: i.key, rev: i.rev, updated_at: i.updated_at, ...(i.deleted ? { deleted: true } : { value: i.value }),
        by: i.author ? displayName(i.author, conn.viewerId) : null, ...(scope === 'each' ? { mine: i.reader === reader } : {}),
      }));
      if (cleared) this.#send(conn, { t: 'data', scope, cleared: true });
      else if (theirs.length) this.#send(conn, { t: 'data', scope, items: theirs });
    }
  }

  /** Something changed (a page's readers, a team, a version): check everyone may still be there, soon. */
  #scheduleRecheck() {
    if (this.recheckTimer || !this.rooms.size) return;
    this.recheckTimer = setTimeout(() => { this.recheckTimer = null; this.recheck(); }, 50);
    this.recheckTimer.unref?.();
  }

  /** Close the connections whose viewer can no longer read their page, or whose page has gone. */
  recheck(access = 'all') {
    const viewers = new Map();
    for (const room of [...this.rooms.values()]) {
      if (access !== 'all' && access !== room.id) continue;
      const a = this.store.artifactById(room.id);
      for (const conn of [...room.conns]) {
        if (!viewers.has(conn.viewerId)) viewers.set(conn.viewerId, this.store.access(conn.viewerId));
        if (!a || a.state !== ACTIVE) this.#drop(conn, CLOSE.gone, 'this page has gone');
        else if (!viewers.get(conn.viewerId).page(a).read) this.#drop(conn, CLOSE.lostAccess, 'you can no longer read this page');
      }
      if (!a || !room.conns.size) continue;
      for (const conn of room.conns) conn.canEdit = viewers.get(conn.viewerId).page(a).edit;
      this.#engine(room)?.changed(room, a);
    }
  }
}

/**
 * Rooms on node:http: answers WebSocket upgrades to /api/artifacts/<name>/room?ticket=...,
 * through the `ws` package, and refuses any other upgrade.
 */
export function attachRooms(server, store, { allowedOrigins = () => [] } = {}) {
  const hub = roomHub(store);
  // `ws` is loaded the first time someone asks for a room: Cloudflare has WebSockets of its own.
  let wss = null;
  // Named through a variable so the Cloudflare bundler leaves it out (cloudflare/rooms.js is used there).
  const WS = 'ws';
  const ready = () => (wss ??= import(WS).then(({ WebSocketServer }) => new WebSocketServer({ noServer: true, maxPayload: BINARY_MAX_BYTES })));
  const refuse = (socket, status, text) => {
    socket.end(`HTTP/1.1 ${status} ${status === 404 ? 'Not Found' : status === 403 ? 'Forbidden' : 'Bad Request'}\r\nContent-Type: text/plain\r\nConnection: close\r\nContent-Length: ${Buffer.byteLength(text)}\r\n\r\n${text}`);
  };
  server.on('upgrade', async (req, socket, head) => {
    socket.on('error', () => {});
    const url = new URL(req.url, 'http://localhost');
    const slug = roomSlug(url.pathname);
    if (!slug || (req.headers.upgrade || '').toLowerCase() !== 'websocket') return refuse(socket, 404, 'no such room');
    // A page on another site can't open a room as someone who has this site open: a browser
    // always says where a WebSocket comes from. (Tools that say nothing hold their own ticket.)
    const origin = req.headers.origin;
    if (origin != null && !sameSite(origin, req.headers, allowedOrigins())) return refuse(socket, 403, 'a room opens from this site only');
    let grant;
    try { grant = hub.redeem(url.searchParams.get('ticket'), slug); } catch (e) { return refuse(socket, e.status === 403 ? 403 : 400, String(e.message).replace(/[\r\n]/g, ' ')); }
    (await ready()).handleUpgrade(req, socket, head, (ws) => {
      const conn = hub.join(grant, { send: (d) => ws.send(d), close: (code, reason) => ws.close(code, reason) });
      if (!conn) return;
      ws.on('message', (data, isBinary) => hub.message(conn, data, isBinary));
      ws.on('close', () => hub.leave(conn));
      ws.on('error', () => hub.leave(conn));
    });
  });
  return hub;
}

/** Whether a browser's Origin is this site: as the request reached it, or its public address. */
export function sameSite(origin, headers, others = []) {
  const host = headers.host;
  return [`http://${host}`, `https://${host}`, ...others.filter(Boolean)].includes(origin);
}
