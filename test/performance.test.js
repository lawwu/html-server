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

async function statements(store, request) {
  let count = 0;
  const original = store.statement;
  store.statement = function (sql) { count++; return original.call(this, sql); };
  try { return { result: await request(), count }; }
  finally { store.statement = original; }
}

for (const backend of ['node', 'durable']) {

  test(backend + ' exact active names need one read without shortcutting permissions or alternative targets', async t => {
    const { store, tokens, invite, revoke } = await fixture(t, backend);
    const owner = store.userForToken(tokens.owner).id, viewer = store.userForToken(tokens.viewer).id;
    store.putVersion(owner, 'draft.md', '# Restricted', { visibility: 'private' });
    store.putVersion(owner, 'public.md', '---\naliases: [draft.md]\n---\n# Public');
    const read = id => store.readable('draft.md', id);
    assert.equal(read(null).slug, 'public.md');
    assert.equal(read(viewer).slug, 'public.md');
    await invite('viewer');
    for (const id of [owner, viewer]) {
      const { result, count } = await statements(store, () => read(id));
      assert.equal(result.title, 'Restricted');
      assert.equal(count, 1);
    }
    await revoke('viewer');
    assert.equal(read(viewer).slug, 'public.md');
    store.apply(owner, 'draft.md', 'trash');
    assert.equal(read(owner).slug, 'public.md');
    store.apply(owner, 'public.md', 'trash');
    assert.equal(read(owner).slug, 'draft.md');
    assert.throws(() => read(viewer), { status: 404 });
  });

  test(backend + ' adding or dropping one alias updates many inbound links in batches', async t => {
    const { store, tokens } = await fixture(t, backend);
    const owner = store.userForToken(tokens.owner).id;
    for (let i = 0; i < 101; i++) store.putVersion(owner, `note-${i}.md`, '[[Weekly brief]] [[Missing]]');
    const put = text => store.putVersion(owner, 'brief.md', text);
    const edit = await statements(store, () => put('---\naliases: [Weekly brief]\n---\n# Brief'));
    const page = store.find('brief.md');
    assert.equal(store.backlinks(page, null).length, 101);
    put('# Brief');
    assert.equal(store.backlinks(page, null).length, 0);
    assert.ok(edit.count < 100, `adding an alias took ${edit.count} statements`);
  });

  test(backend + ' editing prose and one link preserves other targets and later alias resolution', async t => {
    const { store, tokens, get } = await fixture(t, backend);
    const owner = store.userForToken(tokens.owner).id;
    const put = text => store.putVersion(owner, 'hub.md', text);
    const links = Array.from({ length: 48 }, (_, i) => `[[item-${i}]]`).join(' ');
    store.putVersion(owner, 'item-0.md', '# First');
    const initial = await statements(store, () => put('# Hub\n\n' + links));
    const prose = await statements(store, () => put('# Edited\n\n' + links));
    const edit = await statements(store, () => put('# Edited\n\n' + links.replace('item-0', 'later')));
    store.putVersion(owner, 'second.md', '---\naliases: [later, item-1]\n---\n# Second');
    const read = () => get(null, '/pages/hub.md?preview=1');
    assert.equal((await read()).match(/href="\/pages\/second.md"/g)?.length, 2);
    assert.doesNotMatch(await read(), /href="\/pages\/item-0.md"/);
    store.putVersion(owner, 'second.md', '# No more aliases');
    assert.doesNotMatch(await read(), /href="\/pages\/second.md"/);
    const self = '---\naliases: [later]\n---\n' + links.replace('item-0', 'later');
    put(self);
    assert.match(await read(), /href="\/pages\/hub.md">later/);
    assert.ok(initial.count < 90, `new linked note used ${initial.count} statements`);
    assert.ok(prose.count < 60, `prose edit used ${prose.count} statements`);
    assert.ok(edit.count < 90, `one link edit used ${edit.count} statements`);
  });
}
