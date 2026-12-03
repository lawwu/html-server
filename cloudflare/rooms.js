// Live rooms (src/rooms.js) on Cloudflare: the Durable Object takes the WebSocket itself,
// with the hibernation API, so an idle room costs nothing. Hibernating forgets what was in
// memory, so each socket carries what its connection was (serializeAttachment), and the hub
// takes them all back when the object wakes. Kept apart from worker.js so tests can drive it
// with stand-ins for WebSocketPair and the Durable Object's state.
import { Buffer } from 'node:buffer';
import { publicOrigin } from '../src/config.js';
import { roomHub, roomSlug, sameSite } from '../src/rooms.js';

/**
 * `ctx`: the Durable Object's state (acceptWebSocket, getWebSockets). `Pair` and `respond`
 * stand in for Cloudflare's WebSocketPair and its status-101 Response in tests.
 */
export function cloudflareRooms(store, ctx, {
  Pair = globalThis.WebSocketPair,
  respond = (client) => new Response(null, { status: 101, webSocket: client }),
} = {}) {
  const hub = roomHub(store);
  const conns = new WeakMap(); // socket -> its connection in the hub
  const socketOf = (ws) => ({ send: (d) => ws.send(d), close: (code, reason) => { try { ws.close(code, reason); } catch { /* closed already */ } } });
  const restore = (ws) => {
    const saved = ws.deserializeAttachment?.();
    if (!saved) return null;
    const conn = hub.join(saved, socketOf(ws), { restore: saved });
    if (conn) conns.set(ws, conn);
    return conn;
  };
  // Woken from hibernation: everyone who was here still is.
  for (const ws of ctx.getWebSockets?.() ?? []) restore(ws);

  return {
    /** A Response for a room upgrade, or null when the request isn't one. */
    upgrade(request) {
      const url = new URL(request.url);
      const slug = roomSlug(url.pathname);
      if (!slug || (request.headers.get('upgrade') || '').toLowerCase() !== 'websocket') return null;
      const origin = request.headers.get('origin');
      if (origin != null && !sameSite(origin, { host: request.headers.get('host') || url.host }, [publicOrigin()])) {
        return Response.json({ error: 'a room opens from this site only' }, { status: 403 });
      }
      let grant;
      try { grant = hub.redeem(url.searchParams.get('ticket'), slug); } catch (e) {
        return Response.json({ error: e.message }, { status: e.status === 403 ? 403 : 400 });
      }
      const [client, server] = Object.values(new Pair());
      ctx.acceptWebSocket(server);
      const conn = hub.join(grant, socketOf(server));
      if (conn) { conns.set(server, conn); server.serializeAttachment(hub.saved(conn)); }
      return respond(client);
    },
    message(ws, data) {
      const conn = conns.get(ws) ?? restore(ws);
      if (conn) hub.message(conn, typeof data === 'string' ? data : Buffer.from(data), typeof data !== 'string');
    },
    close(ws) {
      const conn = conns.get(ws);
      conns.delete(ws);
      if (conn) hub.leave(conn);
    },
  };
}
