// Live notes: several people editing one Markdown note at once, through its room.
//   node --test test/live-notes.test.js
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join as joinPath } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import WebSocket from 'ws';
import * as Y from 'yjs';
import { editFrame } from '../public/note-protocol.js';
import { SYNC1, SYNC2, UPDATE, attachLiveNotes } from '../src/live-notes.js';
import { CLOSE, roomHub } from '../src/rooms.js';
import { makeServer } from '../src/server.js';
import { testDatabase } from './fixture.js';

let dir, db, store, server, base, ann, bob, cat;
const clients = [];

async function start() {
  store = db.open();
  server = makeServer(store);
  attachLiveNotes(roomHub(store), { draftMs: 20, autosaveMs: 60 * 60 * 1000 });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
}
async function stop() {
  // Wait for each socket to close, so the server hears the last reader leave before the database closes.
  await Promise.all(clients.splice(0).map(({ ws }) => ws.readyState === ws.CLOSED ? null : new Promise((r) => { ws.once('close', r); ws.once('error', r); ws.close(); })));
  server.closeAllConnections?.();
  await new Promise((r) => server.close(r));
  await store.close();
}

beforeEach(async () => {
  dir = mkdtempSync(joinPath(tmpdir(), 'live-'));
  db = await testDatabase(dir);
  await start();
  ann = store.createUser('ann', true);
  bob = store.createUser('bob');
  cat = store.createUser('cat');
});
afterEach(async () => {
  await stop();
  await db.drop();
  rmSync(dir, { recursive: true, force: true });
});

async function req(method, path, { body, token } = {}) {
  const headers = token ? { Authorization: `Bearer ${token}` } : {};
  const r = await fetch(base + path, { method, body: typeof body === 'object' ? JSON.stringify(body) : body, headers });
  const text = await r.text();
  return [r.status, r.headers.get('content-type')?.includes('json') ? JSON.parse(text) : text];
}
const until = async (check, what = 'the condition', ms = 3000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (check()) return; await new Promise((r) => setTimeout(r, 10)); }
  assert.fail(`timed out waiting for ${what}`);
};
const frame = (kind, bytes) => { const out = new Uint8Array(bytes.length + 1); out[0] = kind; out.set(bytes, 1); return out; };

/** An editor in a note's room, as the browser's is: its own Yjs document, kept in step. */
async function open(slug, token, doc = new Y.Doc()) {
  const [s, t] = await req('POST', `/api/artifacts/${slug}/room-ticket`, { token });
  assert.equal(s, 200, JSON.stringify(t));
  const ws = new WebSocket(`${base.replace('http', 'ws')}${t.url}?ticket=${encodeURIComponent(t.ticket)}`, { origin: base });
  const c = { ws, doc, msgs: [], state: null, synced: false };
  c.text = () => c.doc.getText('source').toString();
  let seq = 0;
  const send = (u) => ws.send(editFrame(c.state, ++seq, u));
  const observe = () => c.doc.on('update', (u, origin) => { if (origin !== 'remote' && ws.readyState === 1) send(u); });
  observe();
  ws.on('message', (d, binary) => {
    if (!binary) {
      const m = JSON.parse(d);
      c.msgs.push(m);
      if (m.t === 'note') {
        if (c.state && c.state.gen !== m.gen) { c.doc.destroy(); c.doc = new Y.Doc(); observe(); }
        c.state = m;
      }
      return;
    }
    const bytes = new Uint8Array(d), body = bytes.subarray(1);
    if (bytes[0] === SYNC1) {
      const missing = Y.encodeStateAsUpdate(c.doc, body);
      if (missing.length > 2) send(missing);
      c.synced = true; // the vector completes the handshake, after the snapshot
    } else if (bytes[0] === SYNC2 || bytes[0] === UPDATE) Y.applyUpdate(c.doc, body, 'remote');
  });
  clients.push(c); // closed after the test, whatever happens to it
  await new Promise((r, j) => { ws.on('open', r); ws.on('error', j); });
  await until(() => c.state && c.synced, 'the note');
  return c;
}
const typeAt = (c, at, s) => c.doc.getText('source').insert(at, s);
const latest = (slug) => store.one('SELECT latest_version FROM artifacts WHERE slug = ?', slug).latest_version;
const versionText = async (slug, n, token = ann) => (await req('GET', `/api/artifacts/${slug}/versions/${n}`, { token }))[1];

test('two editors typing at once end with the same note, and the server keeps the draft', async () => {
  await req('PUT', '/api/artifacts/plan.md', { token: ann, body: '# Plan\n' });
  await req('POST', '/api/artifacts/plan.md/visibility?to=public', { token: ann });
  store.setEditing('open'); // anyone signed in edits a public page
  const a = await open('plan.md', ann), b = await open('plan.md', bob);
  assert.equal(a.text(), '# Plan\n');
  assert.equal(b.text(), '# Plan\n');
  assert.deepEqual([a.state.base, a.state.unsaved, a.state.editor], [1, false, true]);

  typeAt(a, 7, 'ann was here\n');
  typeAt(b, 7, 'bob too\n'); // the same spot, before either has seen the other's
  await until(() => a.text() === b.text() && a.text().includes('ann') && a.text().includes('bob'), 'both to converge');
  await until(() => a.state.unsaved && b.state.unsaved, 'unsaved changes');
  assert.match(a.text(), /^# Plan\n/);

  await until(() => store.liveDraft(store.one("SELECT id FROM artifacts WHERE slug = 'plan.md'").id)?.unsaved, 'the draft');
  const draft = store.liveDraft(store.one("SELECT id FROM artifacts WHERE slug = 'plan.md'").id);
  const kept = new Y.Doc();
  Y.applyUpdate(kept, draft.state);
  assert.equal(kept.getText('source').toString(), a.text());
  assert.equal(latest('plan.md'), 1, 'no version until someone saves');
});

test('a reader watches but cannot change the note', async () => {
  await req('PUT', '/api/artifacts/plan.md', { token: ann, body: 'hello' });
  await req('POST', '/api/artifacts/plan.md/visibility?to=public', { token: ann });
  const a = await open('plan.md', ann), r = await open('plan.md', cat);
  assert.equal(r.state.editor, false);
  typeAt(r, 0, 'vandal ');
  await until(() => r.msgs.some((m) => m.t === 'error' && /only editors/.test(m.error)), 'the refusal');
  typeAt(a, 5, ' world');
  await until(() => r.text().endsWith(' world'), 'the reader to see the editor\'s change');
  assert.equal(a.text(), 'hello world');
  r.ws.send(JSON.stringify({ t: 'save' }));
  await until(() => r.msgs.some((m) => m.t === 'error' && /only editors save/.test(m.error)), 'save refused');
  assert.equal(latest('plan.md'), 1);
});

test('saving makes the next version from the draft; a version made elsewhere is announced or taken in', async () => {
  await req('PUT', '/api/artifacts/plan.md', { token: ann, body: 'one' });
  const a = await open('plan.md', ann);
  typeAt(a, 3, ' two');
  await until(() => a.state.unsaved, 'unsaved');
  a.ws.send(JSON.stringify({ t: 'save', note: 'from the room' }));
  await until(() => a.msgs.some((m) => m.t === 'saved'), 'saved');
  const saved = a.msgs.find((m) => m.t === 'saved');
  assert.deepEqual([saved.version, saved.by, saved.note], [2, 'ann', 'from the room']);
  assert.equal(await versionText('plan.md', 2), 'one two');
  assert.equal(store.one("SELECT note FROM versions v JOIN artifacts a ON a.id = v.artifact_id WHERE a.slug = 'plan.md' AND n = 2").note, 'from the room');
  await until(() => a.state.base === 2 && !a.state.unsaved, 'clean again');

  // Nothing unsaved: a version from the CLI simply becomes the text.
  await req('PUT', '/api/artifacts/plan.md', { token: ann, body: 'three' });
  await until(() => a.text() === 'three' && a.state.base === 3, 'the new version to arrive');

  // Unsaved changes: they're kept, and the room hears that a newer version exists.
  typeAt(a, 5, '!');
  await until(() => a.state.unsaved, 'unsaved');
  await req('PUT', '/api/artifacts/plan.md', { token: ann, body: 'four' });
  await until(() => a.msgs.some((m) => m.t === 'newer' && m.version === 4), 'newer');
  assert.equal(a.text(), 'three!');
  // Saving now would overwrite v4: refused, as an upload from v3 would be.
  a.ws.send(JSON.stringify({ ...a.state, t: 'save' }));
  await until(() => a.msgs.some((m) => m.t === 'error' && m.status === 409), 'the conflict');
  // Starting over takes v4.
  a.ws.send(JSON.stringify({ ...a.state, t: 'reset' }));
  await until(() => a.text() === 'four' && a.state.base === 4 && !a.state.unsaved, 'reset to v4');
});

test('durable edit acknowledgements, a clean replacement, and delayed edit and save frames', async () => {
  const publish = (body) => req('PUT', '/api/artifacts/edits.md', { token: ann, body });
  await publish('old');
  const c = await open('edits.md', ann), id = store.find('edits.md').id;
  typeAt(c, 0, 'local ');
  await until(() => c.msgs.some((m) => m.t === 'kept' && m.seq === 1 && m.gen === c.state.gen), 'durable acknowledgement of the first edit');
  assert.equal(store.liveDraft(id).unsaved, true);
  c.ws.send(JSON.stringify({ ...c.state, t: 'save' }));
  await until(() => c.state.base === 2);
  const old = c.state, late = new Y.Doc();
  Y.applyUpdate(late, Y.encodeStateAsUpdate(c.doc));
  late.getText('source').insert(0, 'too late ');
  await publish('replacement');
  await until(() => c.text() === 'replacement');
  assert.notEqual(c.state.gen, old.gen);
  assert.equal(store.liveDraft(id).gen, c.state.gen);
  c.ws.send(editFrame(old, 2, Y.encodeStateAsUpdate(late)));
  c.ws.send(JSON.stringify({ ...old, t: 'save' }));
  await until(() => c.msgs.filter((m) => m.t === 'stale').length === 2);
  assert.equal(c.text(), 'replacement');
  assert.equal(store.liveDraft(id).unsaved, false);
  assert.equal(latest('edits.md'), 3);
  late.destroy();
});

test('unsaved changes outlive the server, and are autosaved as a version', async () => {
  await req('PUT', '/api/artifacts/plan.md', { token: ann, body: 'draft' });
  const a = await open('plan.md', ann);
  typeAt(a, 5, ' kept');
  await until(() => a.state.unsaved, 'unsaved');
  await new Promise((r) => setTimeout(r, 60));
  await stop(); // as a restart, or a Durable Object hibernating, would

  await start();
  const b = await open('plan.md', ann);
  assert.equal(b.text(), 'draft kept');
  assert.deepEqual([b.state.base, b.state.unsaved], [1, true]);
  // The same document as before (gen): a browser that kept it carries on from it.
  assert.equal(b.state.gen, a.state.gen);

  attachLiveNotes(roomHub(store), { draftMs: 20, autosaveMs: 50 });
  b.ws.close();
  const c = await open('plan.md', ann);
  typeAt(c, 0, '> ');
  await until(() => latest('plan.md') === 2, 'the autosave');
  assert.equal(await versionText('plan.md', 2), '> draft kept');
  assert.equal(store.one("SELECT note FROM versions v JOIN artifacts a ON a.id = v.artifact_id WHERE a.slug = 'plan.md' AND n = 2").note, 'autosaved');
  await until(() => c.msgs.some((m) => m.t === 'saved' && m.note === 'autosaved'), 'the room to hear it');
});

test('the last editor can reconnect to the same generation and autosave the latest draft', async () => {
  attachLiveNotes(roomHub(store), { draftMs: 10, autosaveMs: 500 });
  await req('PUT', '/api/artifacts/reconnect.md', { token: ann, body: 'A' });
  const leave = (c) => new Promise((resolve) => { c.ws.once('close', resolve); c.ws.close(); });
  const a = await open('reconnect.md', ann);
  await leave(a);
  typeAt(a, 1, 'B'); // offline in the original document
  const b = await open('reconnect.md', ann, a.doc);
  assert.equal(b.state.gen, a.state.gen);
  await until(() => b.state.unsaved && b.text() === 'AB');
  await leave(b);
  const c = await open('reconnect.md', ann);
  typeAt(c, 2, 'C');
  await until(() => store.liveDraft(store.find('reconnect.md').id)?.unsaved && c.text() === 'ABC');
  await leave(c);
  await until(() => latest('reconnect.md') === 2, 'the final autosave');
  assert.equal(await versionText('reconnect.md', 2), 'ABC');
});

test('a pending draft save follows a move and expires with its original page', async () => {
  const id = store.userForToken(ann).id;
  attachLiveNotes(roomHub(store), { draftMs: 10, autosaveMs: 200 });
  for (const name of ['move.md', 'remove.md']) {
    store.putVersion(id, name, Buffer.from('A'));
    const c = await open(name, ann);
    typeAt(c, 1, 'B');
    await until(() => c.state.unsaved);
    const closed = new Promise((r) => c.ws.once('close', r));
    c.ws.close(); await closed;
  }
  store.movePages(id, [{ from: 'move.md', to: 'moved.md' }]);
  store.apply(id, 'remove.md', 'trash');
  store.apply(id, 'remove.md', 'purge');
  store.putVersion(id, 'remove.md', Buffer.from('New page'));
  await until(() => latest('moved.md') === 2);
  await new Promise((r) => setTimeout(r, 250));
  assert.equal(await versionText('moved.md', 2), 'AB');
  assert.equal(latest('remove.md'), 1);
  assert.equal(store.liveDraft(store.find('remove.md').id), null);
});

test('only Markdown notes take edits; a synced note and an HTML page refuse them', async () => {
  await req('PUT', '/api/artifacts/page.html', { token: ann, body: '<title>P</title><meta name="html-server-room" content="">' });
  const [, t] = await req('POST', '/api/artifacts/page.html/room-ticket', { token: ann });
  const ws = new WebSocket(`${base.replace('http', 'ws')}${t.url}?ticket=${encodeURIComponent(t.ticket)}`, { origin: base });
  const msgs = [];
  ws.on('message', (d, binary) => msgs.push(binary ? 'bytes' : JSON.parse(d).t));
  clients.push({ ws });
  await new Promise((r) => ws.on('open', r));
  const closed = new Promise((r) => ws.on('close', (code) => r(code)));
  await until(() => msgs.includes('welcome'), 'welcome');
  assert.ok(!msgs.includes('note') && !msgs.includes('bytes'));
  ws.send(frame(UPDATE, new Uint8Array([0, 0])));
  assert.equal(await closed, 4400);

  await req('PUT', '/api/artifacts/synced.md?source=notes', { token: ann, body: 'from a folder' });
  const s = await open('synced.md', ann).catch((e) => e);
  assert.match(String(s.message), /timed out waiting for the note/);
});

test('a connected named editor loses write access on downgrade and read access on revocation', async () => {
  const owner = store.userForToken(ann).id;
  store.putVersion(owner, 'brief.md', Buffer.from('hello'), { visibility: 'private' });
  store.setCollaborator(owner, 'brief.md', 'bob', 'editor');
  const a = await open('brief.md', ann), b = await open('brief.md', bob);
  assert.equal(b.state.editor, true);
  typeAt(b, 5, ' world');
  await until(() => a.text() === 'hello world', 'a shared edit');
  store.setCollaborator(owner, 'brief.md', 'bob', 'commenter');
  b.ws.send(JSON.stringify({ t: 'save' }));
  await until(() => b.msgs.some((m) => m.t === 'error' && /only editors/.test(m.error)), 'refusal after downgrade');
  await until(() => !b.state.editor, 'a read-only editor');
  assert.equal(latest('brief.md'), 1);
  const closed = new Promise((resolve) => b.ws.on('close', resolve));
  store.revokeCollaborator(owner, 'brief.md', 'bob');
  assert.equal(await closed, CLOSE.lostAccess);
  assert.equal((await req('POST', '/api/artifacts/brief.md/room-ticket', { token: bob }))[0], 404);
  a.ws.send(JSON.stringify({ t: 'save' }));
  await until(() => latest('brief.md') === 2, 'the owner saving the draft');
  assert.equal(await versionText('brief.md', 2), 'hello world');
});
