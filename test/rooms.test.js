// Rooms: the live channel of a page (presence, and page data changes as they land), batch
// page data writes, and the whiteboard type built on both.   node --test test/rooms.test.js
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join as joinPath } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import WebSocket from 'ws';
import { CLOSE, roomHub } from '../src/rooms.js';
import { makeServer } from '../src/server.js';
import { renderTyped, typeNamed, validateContent } from '../src/types.js';
import { testDatabase } from './fixture.js';

let dir, db, store, server, base, ann, bob;

beforeEach(async () => {
  dir = mkdtempSync(joinPath(tmpdir(), 'rooms-'));
  db = await testDatabase(dir);
  store = db.open();
  ann = store.createUser('ann', true);
  bob = store.createUser('bob');
  server = makeServer(store);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});

afterEach(async () => {
  server.closeAllConnections?.();
  await new Promise((r) => server.close(r));
  await store.close();
  await db.drop();
  rmSync(dir, { recursive: true, force: true });
});

async function req(method, path, { body, token, headers = {} } = {}) {
  if (token) headers.Authorization = `Bearer ${token}`;
  const r = await fetch(base + path, { method, body: typeof body === 'object' ? JSON.stringify(body) : body, headers });
  const text = await r.text();
  return [r.status, r.headers.get('content-type')?.includes('json') ? JSON.parse(text) : text];
}
const PAGE = '<title>Board</title><meta name="html-server-data" content=""><meta name="html-server-room" content=""><p>x';
const publish = (slug, token = ann, html = PAGE) => req('PUT', `/api/artifacts/${slug}`, { body: html, token });
const ticket = (slug, token, headers) => req('POST', `/api/artifacts/${slug}/room-ticket`, { token, headers });
const wsUrl = (t) => `${base.replace('http', 'ws')}${t.url}?ticket=${encodeURIComponent(t.ticket)}`;

/** Join a page's room: { ws, msgs, next(type) } once welcomed. */
async function join(slug, token, { anon } = {}) {
  const [s, t] = await ticket(slug, token, anon ? { 'X-Reader': anon } : {});
  assert.equal(s, 200, JSON.stringify(t));
  const ws = new WebSocket(wsUrl(t), { origin: base });
  const msgs = [], waiting = [];
  ws.on('message', (d, binary) => {
    if (binary) return;
    const m = JSON.parse(d);
    msgs.push(m);
    for (const w of [...waiting]) if (w.type === m.t) { waiting.splice(waiting.indexOf(w), 1); w.resolve(m); }
  });
  const closed = new Promise((r) => ws.on('close', (code, reason) => r({ code, reason: String(reason) })));
  /** The next message of this type, or one already received and not yet taken. */
  const next = (type, ms = 2000) => {
    const at = msgs.findIndex((m) => m.t === type && !m.taken);
    if (at >= 0) { msgs[at].taken = true; return Promise.resolve(msgs[at]); }
    return new Promise((resolve, reject) => {
      const w = { type, resolve: (m) => { m.taken = true; clearTimeout(timer); resolve(m); } };
      const timer = setTimeout(() => { waiting.splice(waiting.indexOf(w), 1); reject(new Error(`no ${type} message`)); }, ms);
      waiting.push(w);
    });
  };
  await new Promise((r, j) => { ws.on('open', r); ws.on('error', j); });
  const welcome = await next('welcome');
  return { ws, msgs, next, closed, welcome, ticket: t };
}
/** The HTTP status a refused upgrade answers with. */
function refused(url, origin = base) {
  return new Promise((resolve) => {
    const ws = new WebSocket(url, { origin });
    ws.on('unexpected-response', (_, res) => { resolve(res.statusCode); res.resume(); });
    ws.on('open', () => { ws.close(); resolve('opened'); });
    ws.on('error', () => {});
  });
}
const quiet = (ms = 150) => new Promise((r) => setTimeout(r, ms));

test('a room: who is here, presence to the others only, and page data as it changes', async () => {
  await publish('b.html');
  await req('POST', '/api/artifacts/b.html/visibility?to=public', { token: ann });
  const a = await join('b.html', ann);
  assert.equal(a.welcome.you.name, 'ann');
  assert.equal(a.welcome.you.editor, true);
  const b = await join('b.html', bob);
  assert.deepEqual((await a.next('join')).peer.name, 'bob');
  assert.deepEqual(b.welcome.peers.map((p) => p.name), ['ann']);

  b.ws.send(JSON.stringify({ t: 'presence', data: { c: [10, 20] } }));
  const p = await a.next('presence');
  assert.deepEqual(p.data, { c: [10, 20] });
  assert.equal(p.from, b.welcome.you.id);
  await quiet();
  assert.equal(b.msgs.filter((m) => m.t === 'presence').length, 0, 'not back to the sender');

  // A batch is one event, to everyone in the room.
  const [s] = await req('PUT', '/api/artifacts/b.html/data', { token: ann, body: { scope: 'shared', items: [{ key: 'el/e1', value: { x: 1 } }, { key: 'el/e2', value: { x: 2 } }] } });
  assert.equal(s, 200);
  for (const c of [a, b]) {
    const d = await c.next('data');
    assert.equal(d.scope, 'shared');
    assert.deepEqual(d.items.map((i) => [i.key, i.rev, i.value]), [['el/e1', 1, { x: 1 }], ['el/e2', 1, { x: 2 }]]);
  }
  // `mine` goes only to the reader whose it is.
  await req('PUT', '/api/artifacts/b.html/data', { token: bob, body: { scope: 'mine', key: 'seen', value: true } });
  assert.equal((await b.next('data')).scope, 'mine');
  await quiet();
  assert.equal(a.msgs.filter((m) => m.t === 'data' && m.scope === 'mine').length, 0);

  b.ws.close();
  assert.equal((await a.next('leave')).id, b.welcome.you.id);
  a.ws.close();
});

test('Excalidraw and React are served from node_modules to sandboxed pages', async () => {
  for (const path of ['@excalidraw/excalidraw/dist/excalidraw.production.min.js', 'react/umd/react.production.min.js', 'react-dom/umd/react-dom.production.min.js']) {
    const r = await fetch(`${base}/_static/vendor/${path}`);
    assert.equal(r.status, 200, path);
    assert.match(r.headers.get('content-type'), /javascript/);
    assert.equal(r.headers.get('access-control-allow-origin'), '*'); // an opaque-origin page loads its fonts with CORS
    assert.ok((await r.arrayBuffer()).byteLength > 10000);
  }
  const font = (await fetch(`${base}/_static/vendor/@excalidraw/excalidraw/dist/excalidraw-assets/Virgil.woff2`));
  assert.equal(font.status, 200);
  assert.equal(font.headers.get('content-type'), 'font/woff2');
  for (const bad of ['@excalidraw/excalidraw/package.json', 'react/index.js', 'react/umd/../package.json', '@excalidraw/excalidraw/dist/nope.js']) {
    assert.equal((await fetch(`${base}/_static/vendor/${bad}`)).status, 404, bad);
  }
});

test('tickets: one use, for one page, from this site, for whoever may read it', async () => {
  await publish('b.html');
  await publish('c.html');
  const [, t] = await ticket('b.html', ann);
  const a = new WebSocket(wsUrl(t), { origin: base });
  await new Promise((r) => a.on('open', r));
  assert.equal(await refused(wsUrl(t)), 403, 'used once already');
  a.close();

  const [, other] = await ticket('b.html', ann);
  assert.equal(await refused(wsUrl({ ...other, url: '/api/artifacts/c.html/room' })), 403, 'for another page');
  const [, t2] = await ticket('b.html', ann);
  assert.equal(await refused(wsUrl(t2), 'https://evil.example'), 403, 'from another site');
  assert.equal(await refused(`${base.replace('http', 'ws')}/api/artifacts/b.html/room?ticket=nope.nope`), 403, 'forged');
  assert.equal(await refused(`${base.replace('http', 'ws')}/api/other`), 404);

  // b.html is private to ann: bob can't get a ticket at all.
  await req('POST', '/api/artifacts/b.html/visibility?to=private', { token: ann });
  assert.equal((await ticket('b.html', bob))[0], 404);
  // A signed-out reader of a public page may watch, as a guest.
  await req('POST', '/api/artifacts/c.html/visibility?to=public', { token: ann });
  const g = await join('c.html', null, { anon: 'reader-0123456789abcdef' });
  assert.equal(g.welcome.you.editor, false);
  g.ws.close();
});

test('someone who can no longer read the page is dropped from its room', async () => {
  await publish('b.html');
  await req('POST', '/api/artifacts/b.html/visibility?to=public', { token: ann });
  const a = await join('b.html', ann);
  const b = await join('b.html', bob);
  await req('POST', '/api/artifacts/b.html/visibility?to=private', { token: ann });
  assert.equal((await b.closed).code, CLOSE.lostAccess);
  await req('PUT', '/api/artifacts/b.html/data', { token: ann, body: { scope: 'shared', key: 'k', value: 1 } });
  assert.equal((await a.next('data')).items[0].key, 'k', 'the owner stays');
  a.ws.close();
});

test('each page has at most one live engine, whatever order they are asked in', () => {
  const id = store.userForToken(ann).id, hub = roomHub(store);
  const make = (slug, body, options) => { store.putVersion(id, slug, Buffer.from(body), options); return store.find(slug); };
  const pages = [make('note.md', 'n'), make('doc.md', 'd', { kind: 'document' }), make('sheet.html', renderTyped('sheet', { title: 'S', sheets: [{ name: 'A' }] })), make('plain.html', '<p>x</p>')];
  assert.deepEqual(pages.map((a) => hub.engines.map((e) => e.owns(a, { id: a.id }))), [[true, false], [false, true], [false, true], [false, false]]);
  assert.throws(() => roomHub(store, { notes: { draftMs: 1 } }), /has its rooms already/);
});

test('presence is limited in size, and a room says what it relays only', async () => {
  await publish('b.html');
  const a = await join('b.html', ann);
  a.ws.send(JSON.stringify({ t: 'presence', data: 'x'.repeat(5000) }));
  assert.equal((await a.closed).code, CLOSE.tooBig);
});

test('batch page data writes are all or none', async () => {
  await publish('b.html');
  const put = (body) => req('PUT', '/api/artifacts/b.html/data', { token: ann, body: { scope: 'shared', ...body } });
  let [s, r] = await put({ items: [{ key: 'a', value: 1 }, { key: 'b', value: 2 }] });
  assert.equal(s, 200);
  assert.deepEqual(r.items.map((i) => [i.key, i.rev]), [['a', 1], ['b', 1]]);
  // One stale if_rev refuses all of them.
  [s] = await put({ items: [{ key: 'a', value: 10, if_rev: 1 }, { key: 'b', value: 20, if_rev: 0 }] });
  assert.equal(s, 409);
  [, r] = await req('GET', '/api/artifacts/b.html/data?scope=shared', { token: ann });
  assert.deepEqual(r.items.map((i) => [i.key, i.value]), [['a', 1], ['b', 2]]);
  // Deletes and writes together.
  [s, r] = await put({ items: [{ key: 'a', delete: true }, { key: 'b', value: 3, if_rev: 1 }] });
  assert.equal(s, 200);
  [, r] = await req('GET', '/api/artifacts/b.html/data?scope=shared', { token: ann });
  assert.deepEqual(r.items.map((i) => [i.key, i.value, i.rev]), [['b', 3, 2]]);
  // At most 100 at once, and each one checked.
  assert.equal((await put({ items: Array.from({ length: 101 }, (_, i) => ({ key: `k${i}`, value: i })) }))[0], 413);
  assert.equal((await put({ items: [{ key: 'bad key!', value: 1 }] }))[0], 400);
  assert.equal((await put({ items: 'nope' }))[0], 400);
});

test('a full page data batch computes storage and key usage just once', async (t) => {
  const name = 'full-batch.html';
  await publish(name);
  const owner = store.userForToken(ann).id;
  const read = t.mock.method(store, 'one');
  const batch = (value) => Array.from({ length: 100 }, (_, i) => ({ key: 'el/' + i, value: value + i }));
  for (const value of ['line', '三']) {
    read.mock.resetCalls();
    const saved = store.setPageDataBatch(name, owner, 'shared', batch(value));
    assert.equal(saved.length, 100);
    assert.equal(saved[99].value, value + '99');
    const usage = read.mock.calls.filter(({ arguments: [sql] }) => /FROM page_data/i.test(sql) && /SUM\(|COUNT\(/i.test(sql));
    assert.equal(usage.length, 1);
  }
});

test('old revisions stay invalid across delete, recreation, batch rollback and a scope clear', async () => {
  await publish('board.html');
  const path = '/api/artifacts/board.html/data';
  const put = (body) => req('PUT', path, { token: ann, body: { scope: 'shared', ...body } });
  const [, first] = await put({ key: 'a', value: 'one', if_rev: 0 });
  assert.equal((await req('DELETE', path + '?key=a', { token: bob }))[0], 200);
  const [, next] = await put({ key: 'a', value: 'two', if_rev: 0 });
  assert.ok(next.rev > first.rev);
  assert.equal((await put({ key: 'a', value: 'stale', if_rev: first.rev }))[0], 409);
  assert.equal((await put({ items: [{ key: 'b', value: 'extra' }, { key: 'a', delete: true, if_rev: first.rev }] }))[0], 409);
  assert.deepEqual((await req('GET', path, { token: ann }))[1].items.map(i => i.value), ['two']);
  const [, batch] = await put({ items: [{ key: 'a', delete: true, if_rev: next.rev }, { key: 'a', value: '三', if_rev: 0 }] });
  const rev = batch.items[1].rev;
  assert.ok(rev > next.rev);
  assert.equal((await req('DELETE', path + '?scope=shared', { token: ann }))[0], 200);
  assert.ok((await put({ key: 'a', value: 'four', if_rev: 0 }))[1].rev > rev);
  assert.equal((await put({ key: 'a', value: 'stale', if_rev: rev }))[0], 409);
});

test('shared initialization is atomic, versioned and survives deletion of every key', async () => {
  await publish('init.html');
  const path = '/api/artifacts/init.html/data';
  const snapshot = async () => (await req('GET', path + '?snapshot=1', { token: ann }))[1];
  const initialize = (items, initialize = 1) => req('PUT', path, { token: ann, body: { initialize, items } });
  const layout = (id) => Array.from({ length: 120 }, (_, i) => ({ key: 'el/' + i, value: { id, x: i } }));
  assert.equal((await snapshot()).initialized, false);
  assert.equal((await initialize(layout('old'), 2))[0], 409);
  assert.equal((await initialize([...layout('bad'), { key: '?' }]))[0], 400);
  assert.deepEqual(await snapshot(), { scope: 'shared', items: [], initialized: false });
  const results = await Promise.all([initialize(layout('one')), initialize(layout('two'))]);
  assert.deepEqual(results.map(([s]) => s).sort(), [200, 409]);
  const board = await snapshot();
  assert.equal(board.initialized, true);
  assert.equal(board.items.length, 120);
  assert.equal(new Set(board.items.map((i) => i.value.id)).size, 1);
  assert.equal((await req('DELETE', path, { token: ann }))[0], 200);
  assert.deepEqual(await snapshot(), { scope: 'shared', items: [], initialized: true });
  assert.equal((await initialize(layout('late')))[0], 409);
  await publish('init.html');
  assert.equal((await initialize([], 2))[0], 409);
});

test('the whiteboard type: its example is valid, its page joins a room, and the board is page data', async () => {
  const type = typeNamed('whiteboard');
  validateContent(type.example, type.schema);
  // Elements are Excalidraw's, whole or as skeletons: the board checks them, the schema only that each has a type.
  assert.throws(() => validateContent({ title: 'x', elements: [{ id: 'e1' }] }, type.schema), /type/);

  let [s, r] = await req('PUT', '/api/artifacts/boards/retro.html/content', { token: ann, body: { type: 'whiteboard', content: type.example } });
  assert.equal(s, 201, JSON.stringify(r));
  const [, html] = await req('GET', '/boards/retro.html?raw=1', { token: ann });
  assert.match(html, /name="html-server-room"/);
  assert.match(html, /name="html-server-data"/);
  assert.match(html, /"id":"e5","type":"arrow"/);
  // Excalidraw and React come from this server, never another site.
  for (const src of html.matchAll(/<script src="([^"]+)"/g)) assert.match(src[1], /^\/_static\/vendor\//);

  const a = await join('boards/retro.html', ann);
  [s] = await req('PUT', '/api/artifacts/boards/retro.html/data', {
    token: ann,
    body: { scope: 'shared', items: [{ key: 'el/n1', value: { type: 'rectangle', x: 0, y: 0, width: 200, height: 120, label: { text: 'Hi' } }, if_rev: 0 }] },
  });
  assert.equal(s, 200);
  assert.deepEqual((await a.next('data')).items[0].value.label.text, 'Hi');
  a.ws.close();
});

test('revocation closes a named session before its next data update and rejects outstanding tickets', async (t) => {
  const owner = store.userForToken(ann).id;
  store.putVersion(owner, 'board.html', Buffer.from(PAGE), { visibility: 'private' });
  store.setCollaborator(owner, 'board.html', 'bob', 'viewer');
  const active = await join('board.html', bob);
  t.after(() => active.ws.close());
  assert.equal(active.welcome.you.editor, false);
  const [, pending] = await ticket('board.html', bob);
  store.revokeCollaborator(owner, 'board.html', 'bob');
  store.setPageData('board.html', owner, 'shared', 'after', 42);
  assert.equal((await active.closed).code, CLOSE.lostAccess);
  assert.equal(active.msgs.some((m) => m.t === 'data'), false);
  assert.equal(await refused(wsUrl(pending)), 403);
});
