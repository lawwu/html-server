// The Cloudflare adapter (cloudflare/sqlite.js) against a stand-in for a Durable
// Object's storage, built on node:sqlite with the same API shape: sql.exec(query,
// ...bindings) → cursor (toArray, one, rowsWritten), BLOBs back as ArrayBuffers,
// BEGIN refused, transactionSync for transactions. The real thing is exercised with
// `npx wrangler dev` (guide/cloudflare.md).
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { readBody } from '../cloudflare/body.js';
import { openWorkerStore } from '../cloudflare/sqlite.js';
import { secretNames } from '../src/deploy.js';

function fakeStorage() {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  const toAB = (v) => (v instanceof Uint8Array ? v.buffer.slice(v.byteOffset, v.byteOffset + v.byteLength) : v);
  const sql = {
    exec(query, ...args) {
      if (/^\s*(BEGIN|COMMIT|ROLLBACK|SAVEPOINT)\b/i.test(query)) throw new Error('use transactionSync');
      if (!args.length && query.includes(';')) { db.exec(query); return { toArray: () => [], one: () => undefined, rowsWritten: 0 }; }
      const st = db.prepare(query);
      let rows = [], written = 0;
      if (st.columns().length) rows = st.all(...args).map((r) => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, toAB(v)])));
      else written = Number(st.run(...args).changes);
      return { toArray: () => rows, one: () => rows[0], rowsWritten: written };
    },
  };
  return {
    sql,
    transactionSync(fn) {
      db.exec('BEGIN');
      try { const out = fn(); db.exec('COMMIT'); return out; } catch (e) { db.exec('ROLLBACK'); throw e; }
    },
  };
}

test('the store runs on a Durable Object-shaped database', () => {
  const store = openWorkerStore(fakeStorage(), { ADMIN_NAME: 'ann', ADMIN_TOKEN: 'ak_given' });
  const ann = store.userForToken('ak_given');
  assert.equal(ann.name, 'ann');

  store.putVersion(ann.id, 'trip.html', Buffer.from('<title>Trip</title><p>Uber XL every leg</p>'));
  store.putVersion(ann.id, 'trip.html', Buffer.from('<title>Trip</title><p>Uber XL every leg, booked</p>'));
  store.putVersion(ann.id, 'Notes.md', Buffer.from('# Notes\n\nSee [[trip]].'));
  const r = store.render('trip', null, ann.id, null);
  assert.ok(Buffer.isBuffer(r.body)); // BLOBs come back as Buffers, as from node:sqlite
  assert.match(r.body.toString(), /booked/);
  assert.equal(r.latest, 2);
  assert.deepEqual(store.list(ann.id, { q: 'uber' }).map((p) => p.slug), ['trip.html']); // FTS5
  assert.deepEqual(store.backlinks(store.find('trip.html'), ann.id).map((b) => b.slug), ['Notes.md']);

  // A failed multi-statement write leaves nothing behind (transactionSync rolls back).
  assert.throws(() => store.tx(() => { store.run("INSERT INTO meta VALUES ('x', '1')"); throw new Error('boom'); }), /boom/);
  assert.equal(store.one("SELECT value FROM meta WHERE key = 'x'"), undefined);

  store.apply(ann.id, 'trip.html', 'trash');
  store.apply(ann.id, 'trip.html', 'purge'); // versions cascade away
  assert.equal(store.one('SELECT COUNT(*) AS n FROM versions WHERE artifact_id NOT IN (SELECT id FROM artifacts)').n, 0);
});

test('the Worker adapter reads bounded file slices and commits bundle edits in one transactionSync', () => {
  const store = openWorkerStore(fakeStorage(), { ADMIN_NAME: 'owner', ADMIN_TOKEN: 'ak_test' });
  const { id } = store.userForToken('ak_test'), name = 'board.html';
  const bundle = new Map([['index.html', Buffer.from('entry')], ['app.js', Buffer.from('first')], ['data.bin', Buffer.from([255, 2])]]);
  store.putVersion(id, name, bundle.get('index.html'), { bundle });
  const changes = [{ op: 'edit', path: 'app.js', old_text: 'first', new_text: 'second' }];
  const options = { base: 1, bundlePatch: { changes } };
  assert.throws(() => store.putVersion(id, name, null, { ...options, made: { bad: true } }), /unknown field/);
  assert.equal(store.putVersion(id, name, null, options).version, 2);
  assert.equal(store.readBundleFile(name, id, { path: 'app.js', limit: 4 }).text, 'seco');
  assert.equal(store.readBundleFile(name, id, { path: 'data.bin' }).base64, '/wI=');
  assert.equal(store.listBundleFiles(name, id).file_count, 3);
});

test('a pending proposal survives reopening Worker storage and publishes through the normal version path', () => {
  const storage = fakeStorage();
  const env = { ADMIN_NAME: 'ann', ADMIN_TOKEN: 'ak_given' };
  let store = openWorkerStore(storage, env);
  const owner = store.userForToken('ak_given').id, name = 'weekly.md';
  store.putVersion(owner, name, Buffer.from('# Week one'));
  const plan = store.maintenance.configure(owner, name, { purpose: 'Weekly metrics', instructions: 'Update totals',
    data_sources: ['Export'], freshness_days: 7, validation_criteria: ['Totals match'] });
  const { proposal_id } = store.maintenance.propose(owner, name, { ...plan, source: '# Week two',
    summary: 'New totals', checks: [{ passed: true, evidence: '123 rows' }] });
  store = openWorkerStore(storage, env);
  assert.equal(store.maintenance.stale(owner).pages[0].pending, true);
  store.maintenance.decide(owner, name, { proposal_id, decision: 'approve' });
  assert.equal(store.version(store.find(name)).toString(), '# Week two');
  assert.equal(store.describe(name, owner).freshness.status, 'fresh');
});

test('Worker team creation policy applies to existing users and survives a restart', () => {
  const storage = fakeStorage();
  const initial = openWorkerStore(storage, {});
  assert.equal(initial.teamCreation, 'anyone');
  const user = initial.userForToken(initial.createUser('ann'));

  const restricted = openWorkerStore(storage, { HTML_SERVER_TEAM_CREATION: 'admin' });
  assert.throws(() => restricted.createTeam(user, 'docs'), /only an admin makes teams/);
  assert.equal(openWorkerStore(storage, {}).teamCreation, 'admin');
  assert.throws(() => openWorkerStore(storage, { HTML_SERVER_TEAM_CREATION: 'invalid' }), /teams must be one of/);
  assert.equal(openWorkerStore(storage, {}).teamCreation, 'admin');

  const reopened = openWorkerStore(storage, { HTML_SERVER_TEAM_CREATION: 'anyone' });
  assert.equal(reopened.createTeam(user, 'docs').role, 'maintainer');
});

test('a request over the upload limit is refused before it is read, with or without a Content-Length', async () => {
  const put = (body, headers = {}) => new Request('https://x.workers.dev/api/artifacts/a.html', { method: 'PUT', body, headers, duplex: 'half' });
  assert.deepEqual(await readBody(put('hello'), 10), Buffer.from('hello'));
  assert.equal((await readBody(new Request('https://x.workers.dev/'), 10)).length, 0);
  let pulled = 0;
  const stream = (chunks) => new ReadableStream({ pull(c) { if (pulled < chunks) { pulled++; c.enqueue(new Uint8Array(4)); } else c.close(); } },
    { highWaterMark: 0 }); // pulled only when read
  assert.equal(await readBody(put(stream(100)), 10), null); // chunked: read up to the limit, no further
  assert.equal(pulled, 3);
  pulled = 0;
  assert.equal(await readBody(put(stream(100), { 'content-length': '400' }), 10), null); // said to be too big: not read at all
  assert.equal(pulled, 0);
  assert.deepEqual(await readBody(put(stream(2)), 10), Buffer.alloc(8));
});

test("deploy reads the Worker's secrets in full or not at all: a guess would replace the admin token", () => {
  const list = '[\n  {\n    "name": "ADMIN_TOKEN",\n    "type": "secret_text"\n  }\n]\n';
  assert.deepEqual(secretNames({ code: 0, stdout: list }), ['ADMIN_TOKEN']);
  assert.deepEqual(secretNames({ code: 0, stdout: `\n ⛅️ wrangler 4.147.0\n───────────\n${list}` }), ['ADMIN_TOKEN']); // after a banner
  assert.deepEqual(secretNames({ code: 0, stdout: '[]\n' }), []); // a first deploy: none yet
  for (const r of [{ code: 1, stdout: list }, { code: 0, stdout: '' }, { code: 0, stdout: '✘ [ERROR] A request to the Cloudflare API failed.' },
    { code: 0, stdout: '[\n  {"name": "ADMIN_TOKEN"' }, { code: 0, stdout: '[{"type": "secret_text"}]' }]) {
    assert.equal(secretNames(r), null, JSON.stringify(r));
  }
});

test('rooms on a Durable Object: a live note survives the object hibernating', async () => {
  const { cloudflareRooms } = await import('../cloudflare/rooms.js');
  const { roomHub } = await import('../src/rooms.js');
  const { attachLiveNotes, SYNC1, SYNC2, UPDATE } = await import('../src/live-notes.js');
  const Y = await import('yjs');
  const env = { ADMIN_NAME: 'ann', ADMIN_TOKEN: 'ak_given' };
  const storage = fakeStorage();
  let store = openWorkerStore(storage, env);
  const ann = store.userForToken('ak_given');
  store.putVersion(ann.id, 'n.md', Buffer.from('hello'));

  // Stand-ins for the Durable Object's sockets: each remembers what it was sent and its attachment.
  const socket = () => ({ sent: [], att: null, send(d) { this.sent.push(d); }, close() {}, serializeAttachment(a) { this.att = structuredClone(a); }, deserializeAttachment() { return this.att; } });
  class Pair { constructor() { return { 0: socket(), 1: socket() }; } }
  const ctx = { sockets: [], acceptWebSocket(ws) { this.sockets.push(ws); }, getWebSockets() { return this.sockets; } };
  const open = (s) => { const rooms = cloudflareRooms(s, ctx, { Pair, respond: (client) => ({ status: 101, client }) }); attachLiveNotes(roomHub(s), { draftMs: 5 }); return rooms; };
  const frame = (kind, bytes) => { const out = new Uint8Array(bytes.length + 1); out[0] = kind; out.set(bytes, 1); return out.buffer; };
  const binary = (ws, kind) => ws.sent.filter((d) => typeof d !== 'string' && d[0] === kind).map((d) => new Uint8Array(d).subarray(1));

  let rooms = open(store);
  const t = roomHub(store).ticket('n.md', ann.id);
  const res = rooms.upgrade(new Request(`https://x.test${t.url}?ticket=${encodeURIComponent(t.ticket)}`, { headers: { upgrade: 'websocket', host: 'x.test', origin: 'https://x.test' } }));
  assert.equal(res.status, 101);
  const ws = ctx.sockets[0];
  assert.equal(JSON.parse(ws.sent.find((d) => typeof d === 'string' && d.includes('"note"'))).editor, true);
  const doc = new Y.Doc();
  Y.applyUpdate(doc, binary(ws, SYNC2)[0]);
  assert.equal(doc.getText('source').toString(), 'hello');
  doc.on('update', (u) => rooms.message(ws, frame(UPDATE, u)));
  doc.getText('source').insert(5, ' world');
  await new Promise((r) => setTimeout(r, 30)); // the draft is written

  // Hibernation: memory goes, the storage and the sockets stay.
  store = openWorkerStore(storage, env);
  rooms = open(store);
  assert.throws(() => roomHub(store).redeem(t.ticket, 'n.md'), /has been used/);
  ws.sent.length = 0;
  rooms.message(ws, frame(SYNC1, Y.encodeStateVector(new Y.Doc())));
  const back = new Y.Doc();
  Y.applyUpdate(back, binary(ws, SYNC2)[0]);
  assert.equal(back.getText('source').toString(), 'hello world');
});

test('bundled comparisons on Durable Objects return source lines from versioned blobs', () => {
  const store = openWorkerStore(fakeStorage(), {});
  const owner = store.userForToken(store.createUser('ann')).id;
  const entry = Buffer.from('<link rel="stylesheet" href="site.css">');
  for (const color of ['red', 'blue']) {
    const bundle = new Map([['index.html', entry], ['site.css', Buffer.from(`main{color:${color}}`)]]);
    store.putVersion(owner, 'demo.html', entry, { visibility: 'private', bundle });
  }
  assert.throws(() => store.diff('demo.html', null, 1, 2, 'files'), { status: 404 });
  const { files } = store.diff('demo.html', owner, 1, 2);
  assert.deepEqual(files, [{ path: 'site.css', status: 'modified', before: 15, after: 16,
    kind: 'text', lines: [['main{color:red}'], ['main{color:blue}']] }]);
  store.close();
});
