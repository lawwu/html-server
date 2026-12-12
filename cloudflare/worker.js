// HTML Server on Cloudflare: a Worker that hands every request to one Durable Object,
// which holds the whole database in its built-in SQLite and runs the same request
// handler as `html-server serve` (src/server.js). Deploy with `html-server deploy
// cloudflare` (or `npx wrangler deploy`); see guide/cloudflare.md.
//
// One Durable Object, so every request sees one consistent database, like the single
// Node process. Its SQLite holds at most 2 MB per row, so uploads are capped below that,
// and a bigger request is refused before it's read (cloudflare/body.js).
import './files.generated.js'; // first: the package's own files, before anything reads them
import { Readable } from 'node:stream';
import { DurableObject } from 'cloudflare:workers';
import { MAX_PUBLISH_LINE_BYTES, setGitHubSignIn, setPublicUrl, setSso, setUploadLimits } from '../src/config.js';
import { handleRequest } from '../src/server.js';
import { readBody } from './body.js';
import { cloudflareRooms } from './rooms.js';
import { openWorkerStore } from './sqlite.js';

const ROW_LIMIT = Math.floor(1.9 * 1024 * 1024); // under the 2 MB row limit, leaving room for the row's other columns
setUploadLimits({ body: ROW_LIMIT, asset: ROW_LIMIT });
const TOO_BIG = `too big: this server takes up to ${+(ROW_LIMIT / 1024 / 1024).toFixed(1)} MB per upload`; // as the handler says it

export class HtmlServer extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    setGitHubSignIn(env); // the Worker's GitHub OAuth app secrets: GitHub sign-in for claim links
    setSso(env); // OIDC_ISSUER, OIDC_CLIENT_ID, OIDC_CLIENT_SECRET…: single sign-on
    setPublicUrl(env); // HTML_SERVER_PUBLIC_URL: the address people use, if a proxy in front changes it
    this.store = openWorkerStore(ctx.storage, env);
    this.rooms = cloudflareRooms(this.store, ctx); // live rooms: WebSockets the object holds itself
  }

  webSocketMessage(ws, message) { this.rooms.message(ws, message); }
  webSocketClose(ws) { this.rooms.close(ws); }
  webSocketError(ws) { this.rooms.close(ws); }

  async fetch(request) {
    const room = this.rooms.upgrade(request);
    if (room) return room;
    const url = new URL(request.url);
    // The publish handler limits metadata separately. Only the version goes in the row.
    const extra = url.pathname.startsWith('/api/publish/') ? MAX_PUBLISH_LINE_BYTES + 1 : 0;
    const body = await readBody(request, ROW_LIMIT + extra);
    if (!body) return Response.json({ error: TOO_BIG }, { status: 413 });
    const req = Readable.from(body.length ? [body] : []);
    Object.assign(req, {
      method: request.method,
      url: url.pathname + url.search,
      headers: Object.fromEntries(request.headers),
      socket: { remoteAddress: request.headers.get('cf-connecting-ip') || '' },
    });
    delete req.headers['accept-encoding']; // Cloudflare compresses responses itself
    return new Promise((resolve) => {
      let status = 200, headers = {};
      const res = {
        headersSent: false,
        writeHead(s, h = {}) { status = s; headers = h; this.headersSent = true; return this; },
        end(chunk) {
          this.headersSent = true;
          const h = new Headers();
          for (const [k, v] of Object.entries(headers)) {
            if (k.toLowerCase() === 'content-length') continue;
            for (const one of Array.isArray(v) ? v : [v]) h.append(k, String(one)); // several Set-Cookie headers stay several
          }
          resolve(new Response(status === 204 || status === 304 ? null : chunk ?? null, { status, headers: h }));
        },
      };
      handleRequest(this.store, req, res).catch((e) => {
        console.error(e);
        if (!res.headersSent) resolve(Response.json({ error: 'internal error' }, { status: 500 }));
      });
    });
  }
}

export default {
  fetch(request, env) {
    return env.HTML_SERVER.get(env.HTML_SERVER.idFromName('main')).fetch(request);
  },
};
