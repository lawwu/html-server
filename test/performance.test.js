// Protect scaling at real HTTP boundaries without depending on the speed
// of the CI runner. Allow for auth, usage logging and per-backend differences.
import assert from 'node:assert/strict';
import test from 'node:test';
import { fixture } from './page-fixture.js';

test('concurrent large gzip responses preserve HEAD lengths, private content and access checks', async t => {
  const { store, base, tokens, invite, revoke } = await fixture(t, 'node');
  const body = '# Confidential\n\n' + 'Only a reader can see this.\n'.repeat(14000);
  store.putVersion(store.userForToken(tokens.owner).id, 'draft.md', body, { visibility: 'private' });
  await invite('viewer');
  const read = (user, encoding, method = 'GET') => fetch(base + '/api/artifacts/draft.md/versions/1', {
    method, headers: { 'Accept-Encoding': encoding, Authorization: 'Bearer ' + tokens[user] },
  });
  const [gzip, head, plain, denied] = await Promise.all([
    read('viewer', 'gzip'), read('viewer', 'gzip', 'HEAD'), read('owner', 'identity'), read('other', 'gzip'),
  ]);
  assert.equal(gzip.headers.get('content-encoding'), 'gzip');
  assert.ok(Number(gzip.headers.get('content-length')) < Buffer.byteLength(body));
  assert.equal(head.headers.get('content-length'), gzip.headers.get('content-length'));
  assert.equal(await head.text(), '');
  assert.equal(await gzip.text(), body);
  assert.equal(await plain.text(), body);
  assert.equal(denied.status, 404);
  await revoke('viewer');
  assert.equal((await read('viewer', 'gzip')).status, 404);
});

test('only anonymous navigation populates shared compression blocks', async t => {
  const { store, tokens, get } = await fixture(t, 'node');
  const account = store.userForToken(tokens.owner);
  const publish = (text, visibility = 'public') => store.putVersion(account.id, 'report.md', '# Report\n\n' + text, { visibility });
  publish('first');
  const tree = label => Array.from({ length: 2200 }, (_, i) => ({
    slug: `${i}.md`, path: `${i}.md`, url: `/pages/${i}.md`, title: label + ' report '.repeat(16) + i,
  }));
  const guest = tree('Visible'), owner = tree('Confidential');
  store.explorer = id => id == null ? guest : owner;
  const open = user => get(user, '/', 200, { 'Accept-Encoding': 'gzip' });
  assert.match(await open('owner'), /Confidential/);
  assert.equal(store.memo.has('gzip-blocks'), false);
  assert.doesNotMatch(await open(null), /Confidential/);
  const blocks = store.memo.get('gzip-blocks');
  assert.ok(blocks?.bytes > 0);
  const size = blocks.bytes;
  assert.match(await open('owner'), /Confidential/);
  assert.equal(blocks.bytes, size);
  assert.doesNotMatch(await open(null), /Confidential/);
  publish('second');
  assert.match(await get(null, '/pages/report.md'), /second/);
  publish('private revision', 'private');
  assert.equal(store.memo.has('gzip-blocks'), false);
  await get(null, '/pages/report.md', 404);
});

test('static validators survive encoding changes and never outlive a replaced or missing file', async t => {
  const { base } = await fixture(t, 'node');
  const url = base + '/_static/style.css';
  const read = (headers, method) => fetch(url, { headers, method });
  const first = await read({ 'Accept-Encoding': 'gzip' });
  const etag = first.headers.get('etag');
  assert.equal(first.headers.get('content-encoding'), 'gzip');
  assert.match(etag, /^W\/".+"$/);
  const css = await first.text();
  const identity = await read({ 'Accept-Encoding': 'identity' });
  assert.equal(await identity.text(), css);
  assert.equal(identity.headers.get('etag'), etag);
  for (const method of ['GET', 'HEAD']) {
    const fresh = await read({ 'If-None-Match': '"old", ' + etag.slice(2) }, method);
    assert.equal(fresh.status, 304);
    assert.equal(fresh.headers.get('etag'), etag);
    assert.equal(fresh.headers.get('vary'), 'Accept-Encoding');
    assert.equal(fresh.headers.get('content-length'), null);
    assert.equal(await fresh.text(), '');
  }
  const previous = globalThis.__HTML_SERVER_FILES__;
  try {
    const files = globalThis.__HTML_SERVER_FILES__ = {};
    for (const content of ['red', 'tan']) {
      files['public/style.css'] = { data: Buffer.from(content).toString('base64'), mtime: 1 };
      const updated = await read({ 'If-None-Match': etag });
      assert.equal(updated.status, 200);
      assert.equal(await updated.text(), content);
    }
    delete files['public/style.css'];
    assert.equal((await read({ 'If-None-Match': '*' })).status, 404);
  } finally { globalThis.__HTML_SERVER_FILES__ = previous; }
});

test('Durable Object writes return new page and comment IDs without separate rowid reads', async t => {
  const { store, tokens } = await fixture(t, 'durable');
  const owner = store.userForToken(tokens.owner).id;
  let lookups = 0;
  const exec = store.db.sql.exec;
  store.db.sql.exec = function (sql, ...args) {
    if (/last_insert_rowid/i.test(sql)) lookups++;
    return exec.call(this, sql, ...args);
  };
  const admin = store.userForToken(tokens.admin);
  assert.equal(store.createTeam(admin, 'design').name, 'design');
  for (const slug of ['first.md', 'second.md']) {
    store.putVersion(owner, slug, '# ' + slug);
    assert.equal(store.createShareLink(owner, slug, { maxViews: 2 }).max_views, 2);
    for (let n = 1; n <= 2; n++) {
      const comment = store.addComment(owner, slug, slug + n, 1);
      assert.equal(comment.body, slug + n);
      assert.equal(store.one('SELECT artifact_id FROM comments WHERE id = ?', comment.id).artifact_id, store.find(slug).id);
    }
  }
  assert.equal(lookups, 0);
});
