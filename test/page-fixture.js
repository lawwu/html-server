// Exercise the same HTTP boundaries on Node SQLite (PostgreSQL with TEST_DATABASE_URL)
// and the Durable Object SQLite adapter. All identities go through real credentials.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DurableSqlite } from '../cloudflare/sqlite.js';
import { makeServer } from '../src/server.js';
import { Store } from '../src/store.js';
import { fakeStorage } from './durable-storage.js';
import { testDatabase } from './fixture.js';
import { localWorker } from './worker-fixture.js';

const members = ['owner', 'viewer', 'commenter', 'editor', 'other', 'ci'];

export async function fixture(t, kind) {
  if (kind === 'workerd') {
    const { base, admin } = await localWorker(t);
    const client = httpClient(base, { admin });
    for (const name of members) {
      client.tokens[name] = (await client.request('admin', 'POST', '/api/users', { name, claims_only: name === 'ci' }, 201)).token;
    }
    return client;
  }
  const dir = mkdtempSync(join(tmpdir(), 'html-pages-'));
  const db = kind === 'durable' ? null : await testDatabase(dir);
  const store = db ? db.open() : new Store(new DurableSqlite(fakeStorage()));
  const server = makeServer(store);
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  t.after(async () => {
    await new Promise((done) => server.close(done));
    await store.close();
    await db?.drop();
    rmSync(dir, { recursive: true, force: true });
  });
  const base = 'http://127.0.0.1:' + server.address().port;
  const tokens = {};
  for (const name of [...members, 'admin']) {
    tokens[name] = store.createUser(name, name === 'admin', { claimsOnly: name === 'ci' });
  }
  return { store, ...httpClient(base, tokens) };
}

function httpClient(base, tokens) {
  async function request(user, method, path, body, status = 200, headers = {}) {
    if (user) headers = { ...headers, Authorization: 'Bearer ' + tokens[user] };
    const r = await fetch(base + path, { method, body: typeof body === 'object' ? JSON.stringify(body) : body, headers, redirect: 'manual' });
    const text = await r.text();
    assert.equal(r.status, status, [user || 'guest', method, path, r.status, text.slice(0, 160)].join(' '));
    if (method === 'HEAD') return r.headers;
    return text && r.headers.get('content-type')?.includes('application/json') ? JSON.parse(text) : text;
  }
  const get = (user, path, status, headers) => request(user, 'GET', path, undefined, status, headers);
  const invite = (name, role = name, page = 'draft.md') => request('owner', 'PUT', '/api/artifacts/' + page + '/collaborators', { name, role });
  const revoke = (name, page = 'draft.md') => request('owner', 'DELETE', '/api/artifacts/' + page + '/collaborators?name=' + encodeURIComponent(name));
  return { base, tokens, request, get, invite, revoke };
}
