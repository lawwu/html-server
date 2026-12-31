// Protect scaling at real HTTP boundaries without depending on the speed
// of the CI runner. Allow for auth, usage logging and per-backend differences.
import assert from 'node:assert/strict';
import test from 'node:test';
import { explorerNav } from '../src/pages.js';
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

// The in-memory adapter cannot emulate workerd's SQL expression and binding limits.
if (process.env.TEST_WRANGLER) test('workerd handles bulk edits, search and analytics at real storage limits', async t => {
  const { request, get } = await fixture(t, 'workerd');
  const pages = Array.from({ length: 96 }, (_, i) => `plans/${i}.md`);
  for (const slug of pages) {
    await request('owner', 'PUT', '/api/artifacts/' + slug, '---\ntags: [legacy]\n---\n# Existing evidence', 201);
  }
  await request('viewer', 'PUT', '/api/artifacts/hidden.md?visibility=private', '# Hidden', 201);
  const pin = await request('admin', 'POST', '/api/pins', { pages: [...pages, 'hidden.md'], pinned: true });
  assert.deepEqual(pin.results.slice(0, -1), pages.map(slug => ({ slug, pinned: true })));
  assert.equal(pin.results.at(-1).error, 'no such artifact');
  const stats = await get('owner', '/api/stats');
  assert.equal(stats.totals.featured, pages.length);
  assert.equal(stats.uploads_by_week.reduce((sum, week) => sum + week.versions, 0), pages.length);
  assert.equal(stats.views_by_day.length, 30);
  assert.ok((await get('admin', '/api/stats/usage')).retention);
  const hits = async q => (await get(null, '/api/artifacts?limit=100&q=' + q)).length;
  assert.equal(await hits('legacy'), pages.length);
  for (const [add, remove] of [['verified', 'legacy'], ['reviewed', 'verified']]) {
    const batch = await request('owner', 'POST', '/api/tags', { pages, add: [add], remove: [remove] });
    assert.deepEqual(batch.results, pages.map(slug => ({ slug, tags: [add] })));
    assert.equal(await hits(remove), 0);
    assert.equal(await hits(add), pages.length);
    assert.equal(await hits('evidence'), pages.length);
  }
  const queue = () => get('editor', '/?fragment=1&scope=review&filters=1');
  assert.doesNotMatch(await queue(), /hidden\.md/);
  await request('viewer', 'PUT', '/api/artifacts/hidden.md/collaborators', { name: 'editor', role: 'editor' });
  assert.match(await queue(), /hidden\.md/);
  await request('editor', 'POST', '/api/artifacts/hidden.md/reviewed', { version: 1 });
  assert.doesNotMatch(await queue(), /hidden\.md/);
  await request('owner', 'PUT', '/api/assets/plot.svg', '<svg/>');
  const graph = () => get(null, '/api/graph');
  assert.equal((await graph()).edges.length, 0);
  for (const slug of pages.slice(0, 90)) {
    await request('owner', 'PUT', '/api/artifacts/' + slug, '---\ntags: [legacy]\n---\n# Existing evidence\n\n[[95]] ![[plot.svg]]');
  }
  const { nodes, edges } = await graph();
  assert.equal(edges.length, 90);
  assert.equal(nodes.find(n => n.slug === pages[95]).links_in, 90);
  const previews = previewData(await get(null, '/plans/95.md'));
  assert.equal(Object.keys(previews).length, 90);
  assert.equal(Object.values(previews).filter(p => p.html?.includes('/assets/plot.svg')).length, 40);
});

const previewData = html => JSON.parse(html.match(/<script id="page-previews"[^>]*>(.*?)<\/script>/s)[1]);

async function statements(store, request) {
  let count = 0;
  const original = store.statement;
  store.statement = function (sql) { count++; return original.call(this, sql); };
  try { return { result: await request(), count }; }
  finally { store.statement = original; }
}

test('SQLite graph visit counts follow logs, transactions and other connections', async t => {
  const { Store } = await import('../src/store.js');
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const dir = mkdtempSync(join(tmpdir(), 'visits-'));
  const file = join(dir, 'views.db');
  const store = new Store(file), writer = new Store(file);
  t.after(() => { store.close(); writer.close(); rmSync(dir, { recursive: true, force: true }); });
  const owner = store.userForToken(store.createUser('owner')).id;
  for (let i = 0; i < 260; i++) store.putVersion(owner, i + '.md', '# City ' + i);
  const note = store.find('42.md');
  const log = () => store.recordApiCall({ client: 'other', method: 'GET', route: '/api/graph', status: 200 });
  const visit = s => s.countView(note, 1, ['loopback', 'Mozilla/5.0'], 'url');
  const read = () => store.graph(null).nodes.find(n => n.id === note.id)?.views;
  let scans = 0;
  const all = store.all;
  store.all = function(sql, ...args) {
    if (sql.includes('FROM views GROUP BY artifact_id')) scans++;
    return all.call(this, sql, ...args);
  };
  log();
  assert.equal(read(), 0);
  for (let i = 1; i <= 4; i++) {
    visit(store);
    log();
    assert.equal(read(), i);
  }
  assert.equal(scans, 1);
  assert.throws(() => store.tx(() => {
    visit(store);
    assert.equal(read(), 5);
    throw new Error('roll back');
  }), /roll back/);
  assert.equal(read(), 4);
  visit(writer);
  assert.equal(read(), 5);
  store.run('DELETE FROM views WHERE artifact_id = ?', note.id);
  assert.equal(read(), 0);
  store.tx(() => visit(store));
  assert.equal(read(), 1);
  writer.setVisibility(owner, note.slug, 'private');
  assert.equal(read(), undefined);
  assert.equal(store.graph(owner).nodes.find(n => n.id === note.id).views, 1);
});

test('catalog snapshots evict old readers and invalidate a revoked grant in every view', async t => {
  const { store, tokens, invite, revoke } = await fixture(t, 'durable');
  const id = name => store.userForToken(tokens[name]).id;
  store.putVersion(id('owner'), 'draft.md', '# Private', { visibility: 'private' });
  await invite('viewer');
  const viewer = id('viewer'), first = store.explorer(viewer);
  assert.equal(first.length, 1);
  assert.equal(store.explorer(viewer), first);
  for (let n = 0; n < 150; n++) assert.equal(store.explorer(1000 + n).length, 0);
  assert.notEqual(store.explorer(viewer), first);
  assert.equal(store.graph(viewer).nodes.length, 1);
  await revoke('viewer');
  assert.deepEqual(store.explorer(viewer), []);
  assert.deepEqual(store.graph(viewer).nodes, []);
});

test('a reused explorer highlights only the current path without reading every title again', () => {
  let reads = 0;
  const items = ['Guide/Part/one.md', 'Guide/Part/two.md', 'Old/index.md', 'Outside.md'].map((path, i) => {
    const slug = i === 2 ? 'legacy.md' : path;
    return { slug, path, url: '/pages/' + slug, get title() { reads++; return 'Title <' + i + '>'; } };
  });
  const neutral = explorerNav(items, null);
  assert.doesNotMatch(neutral, /aria-current|<details open>/);
  reads = 0;
  for (const [i, count] of [2, 2, 1, 0].entries()) {
    const html = explorerNav(items, items[i].slug);
    assert.equal(html.match(/<details open>/g)?.length ?? 0, count);
    assert.equal(html.match(/aria-current/g)?.length, 1);
    assert.ok(html.includes(`Title &lt;${i}&gt;`));
  }
  assert.equal(explorerNav(items, 'missing'), neutral);
  assert.equal(reads, 0);
  assert.doesNotMatch(explorerNav(items.slice(1), items[0].slug), /one\.md|aria-current/);
});

test('the default SQLite gallery can stop reading when the first page is full', async t => {
  const { store, get } = await fixture(t, 'durable');
  const plans = [];
  const all = store.all;
  store.all = function (sql, ...args) {
    if (sql.includes('ORDER BY') && sql.includes('LIMIT ? OFFSET ?')) {
      plans.push(...all.call(this, 'EXPLAIN QUERY PLAN ' + sql, ...args).map(r => r.detail));
    }
    return all.call(this, sql, ...args);
  };
  await get('viewer', '/api/artifacts?limit=48');
  assert.ok(plans.length);
  assert.doesNotMatch(plans.join('\n'), /TEMP B-TREE FOR .*ORDER BY/);
  plans.length = 0;
  await get('viewer', '/api/artifacts?folder=Team%2FNotes&limit=48');
  assert.match(plans.join('\n'), /SEARCH a USING INDEX artifacts_by_slug_nocase/);
  plans.length = 0;
  await get('viewer', '/api/artifacts?sort=title&limit=48');
  assert.match(plans.join('\n'), /USING INDEX artifacts_by_title/);
  plans.length = 0;
  await get('viewer', '/api/artifacts?sort=views&limit=48');
  assert.doesNotMatch(plans.join('\n'), /SCAN a USING INDEX artifacts_by_(source|title|recent)/);
  plans.length = 0;
  store.syncInventory(1, 'notes', 'active', 48, 0);
  assert.match(plans.join('\n'), /SEARCH a USING INDEX artifacts_by_source/);
  assert.doesNotMatch(plans.join('\n'), /TEMP B-TREE FOR .*ORDER BY/);
});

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

  test(backend + ' linked previews share one asset read but never a private grant', async t => {
    const { store, tokens, get } = await fixture(t, backend);
    const id = name => store.userForToken(tokens[name]).id;
    const owner = id('owner'), viewer = id('viewer');
    store.putVersion(owner, 'chart.html', '<!doctype html><title>Monthly</title>');
    store.putAsset(owner, 'restricted.svg', Buffer.from('<svg>restricted</svg>'));
    for (let i = 0; i < 38; i++) {
      store.putAsset(owner, `market-${i}.svg`, Buffer.from(`<svg>${i}</svg>`));
      store.putVersion(owner, `note-${i}.md`, `# City ${i}\n[[chart.html]] ![[market-${i}.svg]]`);
    }
    const secret = '# Forecasts\n[[chart.html]] ![[restricted.svg]]';
    store.putVersion(owner, 'internal.md', secret, { visibility: 'private' });
    store.putVersion(viewer, 'unrelated.md', secret, { visibility: 'private' });
    store.setCollaborator(owner, 'internal.md', 'viewer', 'viewer');
    const all = store.all;
    let reads = 0;
    store.all = function(sql, ...args) {
      if (/\basset_refs\b/.test(sql)) reads++;
      return all.call(this, sql, ...args);
    };
    const previews = async () => {
      const html = await get('viewer', '/pages/chart.html?frame=1', 200, { 'Sec-Fetch-Dest': 'document' });
      return previewData(html);
    };
    const items = await previews();
    assert.equal(Object.keys(items).length, 40);
    for (let i = 0; i < 38; i++) assert.ok(items[`note-${i}.md`].html.includes(`/assets/market-${i}.svg`));
    assert.match(items['internal.md'].html, /\/assets\/restricted\.svg\?from=/);
    assert.ok(!items['internal.md'].html.includes(store.find('internal.md').share_id));
    assert.doesNotMatch(items['unrelated.md'].html, /\/assets\/restricted\.svg/);
    assert.equal(reads, 1);
    const excess = Array.from({ length: 513 }, (_, i) => `![[attachment-${i}.svg]]`).join(' ');
    store.putVersion(owner, 'note-0.md', '# City 0\n[[chart.html]] ![[market-0.svg]] ' + excess);
    reads = 0;
    const many = await previews();
    assert.ok(reads > 1, 'oversized batches should fall back to individual reads');
    assert.ok(many['note-0.md'].html.includes('/assets/market-0.svg'));
    assert.match(many['internal.md'].html, /\/assets\/restricted\.svg\?from=/);
    assert.doesNotMatch(many['unrelated.md'].html, /\/assets\/restricted\.svg/);
    store.revokeCollaborator(owner, 'internal.md', 'viewer');
    assert.equal((await previews())['internal.md'], undefined);
  });

  test(backend + ' hover previews batch their sources, honor visibility and refresh after edits', async t => {
    const { store, tokens, get } = await fixture(t, backend);
    const owner = store.userForToken(tokens.owner).id;
    const names = Array.from({ length: 28 }, (_, i) => `card-${i}.md`);
    for (const [i, slug] of names.entries()) {
      const text = i === 0 ? 'Large body. '.repeat(6500) : 'See [[card-0]].';
      store.putVersion(owner, slug, `# Card ${i}\n\n${text}`, { visibility: i === 2 ? 'private' : 'public' });
    }
    store.putVersion(owner, 'index-notes.md', '# Cards\n\n' + names.map(n => `[[${n}]]`).join(' '));
    async function read() {
      const html = await get('owner', '/pages/index-notes.md');
      return JSON.parse(html.match(/<script id="page-previews" type="application\/json">([^<]*)<\/script>/)[1]);
    }
    const { result, count } = await statements(store, read);
    assert.equal(Object.keys(result).length, 27);
    assert.equal(result['card-2.md'], undefined);
    assert.match(result['card-1.md'].html, /href="\/pages\/card-0.md"/);
    assert.match(result['card-0.md'].text, /Large body/);
    assert.deepEqual(await read(), result);
    store.putVersion(owner, 'card-1.md', '# New\n\nUpdated text.');
    assert.match((await read())['card-1.md'].html, /Updated text/);
    assert.ok(count < 40, `one cold preview set used ${count} SQL calls`);
  });

  test(backend + ' attachment links skip file bodies, only authorized inline images read bytes', async t => {
    const { store, tokens, get } = await fixture(t, backend);
    const owner = store.userForToken(tokens.owner).id;
    const other = store.userForToken(tokens.other).id;
    store.putAsset(other, 'secret.svg', Buffer.from('unpublished'));
    store.putAsset(owner, 'cover.png', Buffer.from('cover'));
    store.putAsset(owner, 'print.pdf', Buffer.alloc(8192));
    const links = [];
    for (let i = 0; i < 25; i++) {
      store.putAsset(owner, `chart ${i}.png`, Buffer.alloc(2048));
      links.push(`[[chart ${i}.png]]`);
    }
    store.putVersion(owner, 'report.md', `# Results\n\n${links.join(' ')}\n\n[[cover.png]] ![[cover.png]] ![[cover.png]] ![[print.pdf]] ![[secret.svg]]`);
    // Inspect the actual BLOBs crossing the adapter, regardless of query shape.
    let bytes = 0;
    for (const method of ['one', 'all']) {
      const original = store[method];
      store[method] = function (...args) {
        const result = original.apply(this, args);
        for (const row of method === 'all' ? result : [result]) bytes += row?.data?.byteLength ?? 0;
        return result;
      };
    }
    const { result, count } = await statements(store, () => get('other', '/pages/report.md?preview=1'));
    assert.equal(result.match(/href="\/assets\/chart-/g)?.length, 25);
    assert.match(result, /href="\/assets\/print.pdf"/);
    assert.match(result, /href="\/assets\/cover.png"/);
    assert.equal(result.match(/src="data:image\/png;base64,Y292ZXI="/g)?.length, 2);
    assert.doesNotMatch(result, /\/assets\/secret|dW5wdWJsaXNoZWQ=/);
    assert.equal(bytes, 5);
    assert.ok(count < 30, `one attachment list used ${count} SQL calls`);
    store.putVersion(owner, 'report.md', '# Second edition');
    const previous = await get('owner', '/pages/report.md?preview=1&v=1');
    assert.match(previous, /href="\/assets\/chart-0.png"/);
    assert.doesNotMatch(previous, /\/assets\/secret/);
    store.deleteAsset(owner, 'cover.png');
    store.putAsset(other, 'cover.png', Buffer.from('other'));
    assert.doesNotMatch(await get('other', '/pages/report.md?preview=1&v=1'), /href="\/assets\/cover.png|src="data:image\/png/);
  });

  test(backend + ' resolves a link-heavy note in bulk with public-only fallbacks and historical paths', async t => {
    const { store, tokens, get } = await fixture(t, backend);
    const owner = store.userForToken(tokens.owner).id;
    store.putVersion(owner, 'plan.md', '# Public plan');
    store.putVersion(owner, 'team/plan.md', '# Confidential', { visibility: 'private' });
    store.putVersion(owner, 'alt.md', '---\naliases: [Existing]\n---\n# Alternative');
    const links = Array.from({ length: 25 }, (_, i) => `[[missing-${i}]]`).join(' ');
    store.putVersion(owner, 'team/hub.md', '# Notes\n\n[[plan]] [[Existing]] [A](../alt.md) ' + links);
    const read = () => get('owner', '/team/hub.md?preview=1');
    const { result, count } = await statements(store, read);
    assert.match(result, /class="wikilink" href="\/pages\/plan.md"/);
    assert.match(result, /class="wikilink" href="\/pages\/alt.md"/);
    assert.doesNotMatch(result, /href="\/team\/plan.md"/);
    assert.equal(result.match(/class="wikilink missing"/g)?.length, 25);
    store.movePages(owner, [{ from: 'alt.md', to: 'other/renamed.md' }]);
    store.putVersion(owner, 'team/hub.md', '# New\n\n[[plan]]');
    const old = await get('owner', '/team/hub.md?v=1&preview=1');
    assert.match(old, /class="wikilink" href="\/other\/renamed.md"/);
    assert.match(old, /href="\/other\/renamed.md">A/);
    assert.ok(count < 35, `one linked document used ${count} SQL calls`);
  });

  test(backend + ' rebuilds bound document reads and keep owner history across batch boundaries', async t => {
    const { store, tokens } = await fixture(t, backend);
    const owner = store.userForToken(tokens.owner).id;
    store.putAsset(owner, 'chart.svg', Buffer.from('<svg/>'));
    for (let i = 0; i < 68; i++) {
      const large = i === 32 ? 'x '.repeat(40000) : '';
      store.putVersion(owner, `note-${i}.md`, `# Note ${i}\n\n[[note-0]]\n\nsample${i} ${large}`);
    }
    for (let i = 0; i < 35; i++) {
      store.putVersion(owner, 'note-0.md', `# Revisions\n\n${i}${i === 32 ? '\n![[chart.svg]]' : ''}`);
    }
    const all = store.all;
    let max = 0;
    store.all = function (sql, ...args) {
      const rows = all.call(this, sql, ...args);
      if (/\bhtml\b/i.test(sql)) max = Math.max(max, rows.filter(r => r.html != null).length);
      return rows;
    };
    const search = await statements(store, () => store.ensureSearchIndex({ force: true }));
    const { count } = await statements(store, () => store.ensureLinks({ force: true }));
    store.run('DELETE FROM asset_grants');
    store.setSetting('asset_grants', '0');
    store.ensureAssetGrants();
    const page = store.find('note-0.md');
    assert.equal(store.backlinks(page, null).length, 67);
    assert.equal(store.one('SELECT COUNT(*) AS n FROM asset_grants WHERE artifact_id = ?', page.id).n, 1);
    assert.equal(store.list(null, { q: 'sample32' })[0].slug, 'note-32.md');
    assert.ok(max > 0 && max <= 20, `read up to ${max} bodies at once`);
    assert.ok(count < 68, `repeated links took ${count} statements`);
    assert.ok(search.count < 100, `indexing took ${search.count} statements`);
  });

  test(backend + ' bulk feature preserves selection order and exact-name, owner and admin rules', async t => {
    const { store, tokens, request, invite } = await fixture(t, backend);
    const owner = store.userForToken(tokens.owner).id;
    const pin = (who, pages, pinned = true, status = 200) => request(who, 'POST', '/api/pins', { pages, pinned }, status);
    const pages = Array.from({ length: 45 }, (_, i) => `plans/${i}.md`);
    for (const slug of pages) store.putVersion(owner, slug, '# Example');
    store.putVersion(owner, 'draft.md', '# Private draft', { visibility: 'private' });
    await invite('editor');
    await pin(null, pages, true, 401);
    await pin('ci', pages, true, 403);
    for (const who of ['owner', 'editor', 'viewer']) await pin(who, pages, true, 403);
    await pin('admin', [], true, 400);
    await pin('admin', Array(101).fill('draft.md'), true, 400);
    await pin('admin', ['draft.md'], 'false', 400);
    const { result: { results } } = await statements(store, () => pin('admin', [...pages, 'draft.md', 'draft', pages[0]]));
    assert.deepEqual(results.slice(0, pages.length), pages.map(slug => ({ slug, pinned: true })));
    assert.deepEqual(results.slice(-3, -1).map(r => r.error), ['no such artifact', 'no such artifact']);
    assert.deepEqual(results.at(-1), results[0]);
    assert.deepEqual(store.list(null).map(r => r.slug), pages);
    const first = store.find(pages[0]).pinned_at;
    await invite('admin', 'editor');
    assert.match((await pin('admin', ['draft.md'])).results[0].error, /private invitation/);
    assert.equal(store.find('draft.md').pinned_at, null);
    await pin('admin', [pages[0]]);
    assert.equal(store.find(pages[0]).pinned_at, first);
    const { count } = await statements(store, () => pin('admin', pages, false));
    assert.ok(count < 10, `unpin took ${count} statements`);
    assert.ok(store.list(null).every(r => !r.pinned));
  });

  test(backend + ' bulk tags update only changed pages, retaining aliases, access checks and indexed text', async t => {
    const { store, tokens, request, invite } = await fixture(t, backend);
    const owner = store.userForToken(tokens.owner).id;
    const pages = Array.from({ length: 46 }, (_, i) => `plans/${i}.md`);
    for (const slug of pages) store.putVersion(owner, slug, '---\naliases: [Budget]\ntags: [work]\n---\n# Quarter\n\nExisting evidence.');
    store.putVersion(owner, 'draft.md', '# Private', { visibility: 'private' });
    await invite('editor');
    const tag = (user, pages, add, remove) => request(user, 'POST', '/api/tags', { pages, add, remove });
    const apply = () => tag('owner', [...pages, pages[0]], ['endorsed'], ['work', 'endorsed']);
    const changed = await statements(store, apply);
    assert.deepEqual(changed.result.results, [...pages, pages[0]].map(slug => ({ slug, tags: ['endorsed'] })));
    const repeated = await statements(store, apply);
    assert.deepEqual(repeated.result, changed.result);
    assert.ok(repeated.count < 10, `unchanged tags took ${repeated.count} statements`);
    assert.ok(changed.count < 25, `batch took ${changed.count} statements`);
    const hits = q => store.list(null, { q }).length;
    for (const q of ['existing', 'budget', 'endorsed']) assert.equal(hits(q), pages.length);
    assert.equal(hits('work'), 0);
    const mixed = (await tag('editor', ['draft.md', pages[0], 'draft'], ['secretlabel'])).results;
    assert.deepEqual(mixed[0], { slug: 'draft.md', tags: ['secretlabel'] });
    assert.match(mixed[1].error, /belongs to owner/);
    assert.match(mixed[2].error, /did you mean 'draft.md'/);
    assert.equal(hits('secretlabel'), 0);
    assert.equal(store.list(owner, { q: 'secretlabel' }).length, 1);
    await tag('owner', pages, [], ['endorsed']);
    assert.equal(hits('endorsed'), 0);
    assert.equal(hits('budget'), pages.length);
  });

  test(backend + ' bulk editing loads grants once per selection and rechecks them on the next request', async t => {
    const { store, tokens, request, invite, revoke } = await fixture(t, backend);
    const owner = store.userForToken(tokens.owner).id;
    const pages = Array.from({ length: 40 }, (_, i) => `reports/${i}.md`);
    for (const slug of pages) {
      store.putVersion(owner, slug, '# Plan', { visibility: 'private' });
      await invite('editor', 'editor', slug);
    }
    const apply = tag => statements(store, () => request('editor', 'POST', '/api/tags', { pages, add: [tag] }));
    const first = await apply('read');
    assert.ok(first.count < 20, `editor tagging took ${first.count} calls`);
    assert.ok(first.result.results.every(r => r.tags.includes('read')));
    await revoke('editor', pages[0]);
    await invite('editor', 'commenter', pages[1]);
    const second = await apply('checked');
    assert.equal(second.result.results[0].error, 'no such artifact');
    assert.match(second.result.results[1].error, /belongs to owner/);
    assert.ok(second.result.results.slice(2).every(r => r.tags.includes('checked')));
    for (const slug of pages) store.setVisibility(owner, slug, 'public');
    store.setEditing('open');
    const open = await apply('public');
    assert.ok(open.count < 20, `open tagging took ${open.count} calls`);
    assert.ok(open.result.results.every(r => r.tags.includes('public')));
    store.setEditing('owner');
    assert.ok((await apply('closed')).result.results.every(r => /belongs to owner/.test(r.error)));
  });

  test(backend + ' readers without private access use only anonymous navigation, even after a grant is revoked', async t => {
    const { store, tokens, get, invite, revoke } = await fixture(t, backend);
    const id = name => store.userForToken(tokens[name]).id;
    const viewer = id('viewer'), owner = id('owner'), other = id('other');
    store.putVersion(owner, 'index.md', '# Index\n\n[[draft]] [[secret]]');
    store.putVersion(owner, 'draft.md', '# Draft', { visibility: 'private' });
    store.putVersion(other, 'secret.md', '# Hidden', { visibility: 'private' });
    const graph = who => store.graph(who, { views: false });
    const pages = who => graph(who).nodes.map(n => n.slug).sort();
    const shared = () => {
      assert.equal(graph(viewer).nodes, graph(null).nodes);
      assert.equal(store.explorer(viewer), store.explorer(null));
      assert.deepEqual(pages(viewer), ['index.md']);
      assert.deepEqual(graph(viewer).edges, []);
      assert.deepEqual(pages(owner), ['draft.md', 'index.md']);
      assert.deepEqual(pages(other), ['index.md', 'secret.md']);
    };
    shared();
    await invite('viewer');
    assert.deepEqual(pages(viewer), ['draft.md', 'index.md']);
    assert.equal(graph(viewer).edges.length, 1);
    assert.deepEqual(pages(null), ['index.md']);
    await get('viewer', '/api/graph?page=secret.md', 404);
    await revoke('viewer');
    shared();
    store.putVersion(viewer, 'mine.md', '# Personal', { visibility: 'private' });
    assert.deepEqual(pages(viewer), ['index.md', 'mine.md']);
    assert.deepEqual(pages(null), ['index.md']);
    store.apply(viewer, 'mine.md', 'trash');
    shared();
    store.apply(viewer, 'mine.md', 'restore');
    assert.deepEqual(pages(viewer), ['index.md', 'mine.md']);
    assert.deepEqual(pages(null), ['index.md']);
  });

  test(backend + ' changing only links refreshes each graph without losing the explorer', async t => {
    const { store, tokens, invite, revoke } = await fixture(t, backend);
    const owner = store.userForToken(tokens.owner).id, viewer = store.userForToken(tokens.viewer).id;
    const put = target => store.putVersion(owner, 'index.md', '# Index\n\n[[' + target + ']]');
    store.putVersion(owner, 'guide.md', '# Guide');
    store.putVersion(owner, 'draft.md', '# Private', { visibility: 'private' });
    store.putVersion(owner, 'unrelated.md', '# Unchanged');
    await invite('viewer');
    put('guide');
    const index = store.find('index.md').id, draft = store.find('draft.md').id;
    const tree = store.explorer(viewer);
    const edges = user => store.graph(user, { views: false }).edges;
    for (const id of [null, viewer]) assert.equal(edges(id)[0].target, store.find('guide.md').id);
    const graph = () => store.graph(viewer, { views: false });
    const previous = graph();
    const unchanged = g => g.nodes.find(n => n.slug === 'unrelated.md');
    put('draft');
    assert.deepEqual(edges(null), []);
    assert.deepEqual(edges(viewer), [{ source: index, target: draft }]);
    assert.equal(store.explorer(viewer), tree);
    assert.equal(unchanged(graph()), unchanged(previous));
    const incoming = g => g.nodes.find(n => n.id === draft).links_in;
    assert.equal(incoming(graph()), 1);
    assert.equal(incoming(previous), 0);
    put('guide');
    put('draft');
    assert.equal(incoming(graph()), 1);
    await revoke('viewer');
    assert.deepEqual(edges(viewer), []);
    assert.ok(!store.explorer(viewer).some(n => n.slug === 'draft.md'));
  });

  test(backend + ' graph refresh reads only changed sources and falls back for a large batch', async t => {
    const { store, tokens } = await fixture(t, backend);
    const owner = store.userForToken(tokens.owner).id;
    const put = (i, body) => store.putVersion(owner, 'p' + i + '.md', '# Page ' + i + '\n\n' + body);
    for (let i = 0; i < 94; i++) put(i, i ? '[[p0]]' : '');
    const read = () => store.graph(null, { views: false });
    const old = read();
    const checkFresh = cached => {
      store.changed();
      const fresh = read();
      const pairs = g => g.edges.map(e => [e.source, e.target]).sort();
      assert.deepEqual(cached.nodes, fresh.nodes);
      assert.deepEqual(pairs(cached), pairs(fresh));
    };
    const refresh = () => {
      const load = store.all;
      let rows = 0;
      store.all = function(sql, ...args) {
        const result = load.call(this, sql, ...args);
        if (sql.includes('FROM link_targets')) rows += result.length;
        return result;
      };
      let cached;
      try { cached = read(); } finally { store.all = load; }
      checkFresh(cached);
      return rows;
    };
    put(1, '[[p2]]');
    put(1, '[[p3]] [[p3.md]] [[p1]]'); // Two spellings and a self-link.
    put(2, '');
    assert.equal(refresh(), 3);
    assert.equal(old.edges.length, 93);
    assert.equal(old.nodes[0].links_in, 93);
    for (let i = 1; i <= 90; i++) put(i, '[[p93]]');
    assert.equal(refresh(), 90);
    for (let i = 1; i <= 91; i++) put(i, '[[p0]] [[p92]]');
    assert.equal(refresh(), 184);
  });

  test(backend + ' pin changes update the gallery without reloading the graph', async t => {
    const { store, tokens, get, request } = await fixture(t, backend);
    const owner = store.userForToken(tokens.owner);
    store.putVersion(owner.id, 'plan.md', '---\ntags: [blue]\n---\n# Plan');
    store.putVersion(owner.id, 'updates.md', '# Updates');
    const read = () => get('owner', '/?fragment=1&filters=1');
    const isPinned = async () => /class="card[^"]* pinned" data-slug="plan.md"/.test(await read());
    assert.equal(await isPinned(), false);
    const edges = store.graph(owner.id).edges;
    await request('admin', 'POST', '/api/pins', { pages: ['plan.md'], pinned: true });
    assert.equal(await isPinned(), true);
    assert.equal(store.graph(owner.id).edges, edges);
    store.pin(store.userForToken(tokens.admin), 'plan.md', false);
    assert.equal(await isPinned(), false);
    assert.equal(store.graph(owner.id).edges, edges);
  });

  test(backend + ' hearts and assets refresh what shows them without reloading navigation', async t => {
    const { store, tokens, get, request } = await fixture(t, backend);
    const owner = store.userForToken(tokens.owner).id;
    store.putVersion(owner, 'plan.md', '# Plan\n\n![[chart.svg]]');
    store.putVersion(owner, 'index.md', '# Index\n\n[[plan]]');
    const { edges } = store.graph(null), tree = store.explorer(null);
    const kept = () => {
      assert.equal(store.graph(null).edges, edges);
      assert.equal(store.explorer(null), tree);
    };
    const hearts = async () => (await get('owner', '/api/artifacts?sort=hearts')).map(p => [p.slug, p.hearts]);
    assert.deepEqual((await hearts()).map(([, n]) => n), [0, 0]);
    await request('viewer', 'POST', '/api/artifacts/plan.md/heart');
    assert.deepEqual(await hearts(), [['plan.md', 1], ['index.md', 0]]);
    kept();
    await request('viewer', 'DELETE', '/api/artifacts/plan.md/heart');
    assert.deepEqual((await hearts()).map(([, n]) => n), [0, 0]);
    kept();
    const svg = text => `<svg xmlns="http://www.w3.org/2000/svg"><!-- ${text} --></svg>`;
    const shows = async text => (await get(null, '/pages/plan.md?preview=1')).includes(Buffer.from(svg(text)).toString('base64'));
    assert.equal(await shows('first'), false);
    for (const text of ['first', 'second']) {
      await request('owner', 'PUT', '/api/assets/chart.svg', svg(text));
      assert.equal(await shows(text), true);
      kept();
    }
    await request('owner', 'DELETE', '/api/assets/chart.svg');
    assert.equal(await shows('second'), false);
    kept();
    // The kept snapshot still goes when access does.
    store.setVisibility(owner, 'plan.md', 'private');
    assert.ok(!store.explorer(null).some(p => p.slug === 'plan.md'));
    assert.ok(!store.graph(null).nodes.some(p => p.slug === 'plan.md'));
  });

  test(backend + ' prose edits reuse navigation but always refresh the source, previews and search', async t => {
    const { store, tokens, get } = await fixture(t, backend);
    const owner = store.userForToken(tokens.owner).id;
    const write = (word, tags = 'blue', options) => store.putVersion(owner, 'plan.md',
      `---\ntags: [${tags}]\n---\n# Plan\n\n${word} [[index]]`, options);
    store.putVersion(owner, 'index.md', '# Index\n\n[[plan]]');
    write('blueberry');
    const plan = () => get(null, '/pages/plan.md');
    const preview = () => get(null, '/pages/index.md');
    assert.match(await plan(), /blueberry/);
    assert.match(await preview(), /blueberry/);
    const before = store.graph(null, { views: false });
    const tree = store.explorer(null);
    write('peach');
    assert.match(await plan(), /peach/);
    assert.doesNotMatch(await preview(), /blueberry/);
    assert.match(await preview(), /peach/);
    assert.equal(store.list(null, { q: 'peach' })[0].slug, 'plan.md');
    assert.equal(store.explorer(null), tree);
    assert.equal(store.graph(null, { views: false }).nodes, before.nodes);
    write('peach', 'orange');
    const graph = () => store.graph(null, { views: false });
    assert.deepEqual(graph().nodes.find(n => n.slug === 'plan.md').tags, ['orange']);
    write('plum', 'orange', { title: 'Revised' });
    assert.equal(store.explorer(null).find(n => n.slug === 'plan.md').title, 'Revised');
    write('plum', 'orange', { title: 'Revised', visibility: 'private' });
    assert.ok(!graph().nodes.some(n => n.slug === 'plan.md'));
    assert.ok(!store.explorer(null).some(n => n.slug === 'plan.md'));
    await get(null, '/pages/plan.md', 404);
    assert.doesNotMatch(await preview(), /plum|Revised/);
  });

  test(backend + ' graph chooses visible alternatives before deduplication and excludes self links', async t => {
    const { store, tokens, invite, revoke } = await fixture(t, backend);
    const owner = store.userForToken(tokens.owner).id, viewer = store.userForToken(tokens.viewer).id;
    store.putVersion(owner, 'draft.md', '---\naliases: [Roadmap]\n---\n# Private', { visibility: 'private' });
    store.putVersion(owner, 'second.md', '---\naliases: [Roadmap]\n---\n# Fallback');
    store.putVersion(owner, 'self.md', '# Self\n\n[[self]] [[Roadmap]] [[second]]');
    store.putVersion(owner, 'another.md', '# Another\n\n[[Roadmap]]');
    const names = id => store.backlinks(store.find(id), viewer).map(r => r.title);
    assert.deepEqual(names('second.md'), ['Another', 'Self']);
    assert.deepEqual(names('draft.md'), []);
    await invite('viewer');
    assert.deepEqual(names('draft.md'), ['Another', 'Self']);
    assert.deepEqual(names('second.md'), ['Self']);
    assert.deepEqual(names('self.md'), []);
    await revoke('viewer');
    assert.deepEqual(names('draft.md'), []);
    assert.deepEqual(names('second.md'), ['Another', 'Self']);
  });

  test(backend + ' focused graph reads live view counts for its own neighborhood only', async t => {
    const { store, tokens, get } = await fixture(t, backend);
    const owner = store.userForToken(tokens.owner).id;
    for (let i = 0; i < 12; i++) store.putVersion(owner, `page-${i}.md`, `# Page ${i}\n\n[[page-${i + 1}]]`);
    const read = () => get(null, '/api/graph?page=page-4.md&depth=2');
    const first = await read();
    assert.deepEqual(first.nodes.map(n => n.slug), [2, 3, 4, 5, 6].map(i => `page-${i}.md`));
    assert.equal(first.edges.length, 4);
    store.render('page-4.md', 1, null, ['local', 'Mozilla/5.0']);
    const all = store.all;
    const counts = [];
    store.all = function (sql, ...args) {
      if (/FROM views GROUP BY artifact_id/.test(sql)) counts.push(sql);
      return all.call(this, sql, ...args);
    };
    const next = await read();
    assert.equal(next.nodes[2].views, first.nodes[2].views + 1);
    assert.deepEqual(next.edges, first.edges);
    assert.deepEqual(counts, []);
  });

  test(backend + ' sharing a public catalog never hides or exposes team pages across membership changes', async t => {
    const { store, tokens, request } = await fixture(t, backend);
    const user = name => store.userForToken(tokens[name]);
    const admin = user('admin');
    store.createTeam(admin, 'docs');
    store.setTeamMember(admin, 'docs', 'owner');
    store.putVersion(user('owner').id, 'finance.md', '# Budget', { team: 'docs', visibility: 'team' });
    const check = (id, visible) => {
      const want = visible ? ['finance.md'] : [];
      assert.deepEqual(store.explorer(id).map(n => n.slug), want);
      assert.deepEqual(store.graph(id).nodes.map(n => n.slug), want);
    };
    const viewer = user('viewer').id;
    check(viewer, false);
    check(null, false);
    check(admin.id, true);
    store.setTeamMember(admin, 'docs', 'viewer');
    check(viewer, true);
    check(null, false);
    assert.equal((await request('admin', 'POST', '/api/pins', { pages: ['finance.md'], pinned: true })).results[0].pinned, true);
    check(null, false);
    store.removeTeamMember(admin, 'docs', 'viewer');
    check(viewer, false);
    check(admin.id, true);
  });

  test(backend + ' public graph bytes reflect visits, title changes and revoked visibility', async t => {
    const { base, store, tokens, get } = await fixture(t, backend);
    const owner = store.userForToken(tokens.owner).id;
    for (let i = 0; i < 260; i++) store.putVersion(owner, i + '.md', '# Report ' + i);
    const read = async () => {
      const response = await fetch(base + '/api/graph', { headers: { 'Accept-Encoding': 'gzip' } });
      assert.equal(response.status, 200);
      const text = await response.text();
      assert.equal(text, JSON.stringify(store.graph(null)) + '\n');
      return JSON.parse(text).nodes.find(n => n.slug === '129.md');
    };
    assert.equal((await read()).views, 0);
    await get(null, '/pages/129.md', 200, { 'User-Agent': 'Mozilla/5.0' });
    assert.equal((await read()).views, 1);
    store.putVersion(owner, '129.md', '# Revised – Montréal\n\n[[12]]');
    assert.equal((await read()).title, 'Revised – Montréal');
    store.setVisibility(owner, '129.md', 'private');
    assert.equal(await read(), undefined);
    assert.ok((await get('owner', '/api/graph')).nodes.some(n => n.slug === '129.md'));
    assert.equal(await read(), undefined);
  });

  test(backend + ' popularity sorting applies permissions, pins and ties before the page boundary', async t => {
    const { store, tokens } = await fixture(t, backend);
    const owner = store.userForToken(tokens.owner).id, admin = store.userForToken(tokens.admin);
    for (const [i, name] of ['pinned', 'first', 'second', 'private'].entries()) {
      const slug = name + '.md';
      store.putVersion(owner, slug, '# ' + name, { visibility: i === 3 ? 'private' : 'public' });
      const page = store.find(slug);
      for (let n = 0; n < i; n++) store.countView(page, 1, ['127.0.0.1', 'Mozilla/5.0'], 'url');
      if (i) store.heart(owner, slug, true);
    }
    store.pin(admin, 'pinned.md', true);
    for (const sort of ['views', 'hearts', 'created']) {
      for (const viewer of [null, owner]) {
        const list = opts => store.list(viewer, { sort, ...opts }).map(r => [r.slug, r.views, r.hearts]);
        const expected = [['pinned.md', 0, 0], ['second.md', 2, 1], ['first.md', 1, 1]];
        if (viewer) expected.splice(1, 0, ['private.md', 3, 1]);
        assert.deepEqual(list({}), expected);
        assert.deepEqual(list({ owner: 'owner' }), expected);
        assert.deepEqual(list({ offset: 1, limit: 1 }), expected.slice(1, 2));
        assert.deepEqual(list({ pinnedFirst: false, limit: 1 }), expected.slice(1, 2));
      }
    }
  });

  test(backend + ' title pagination honors ties, full titles, Unicode, pins and access', async t => {
    const { store, tokens } = await fixture(t, backend);
    const owner = store.userForToken(tokens.owner);
    const prefix = 'Shared heading 🎨'.repeat(3);
    const titles = ['Zulu', 'Álbum', 'Alpha', prefix + 'z', prefix + 'a', 'alpha', prefix, '🎨', 'alpha'];
    for (const [i, title] of titles.entries()) {
      store.putVersion(owner.id, i + '.md', '# ' + title, { visibility: i === 5 ? 'private' : 'public' });
    }
    store.pin(store.userForToken(tokens.admin), '0.md', true);
    for (const viewer of [null, owner.id]) {
      const expected = store.all("SELECT slug FROM artifacts WHERE state = 'active' AND (visibility = 'public' OR owner_id = ?)"
        + ' ORDER BY pinned_at IS NULL, pinned_at, lower(title), id', viewer).map(r => r.slug);
      const actual = [];
      for (let offset = 0; offset < titles.length; offset += 2) {
        actual.push(...store.list(viewer, { sort: 'title', limit: 2, offset }).map(r => r.slug));
      }
      assert.deepEqual(actual, expected);
    }
  });

  test(backend + ' folder lists, totals and searches agree for mixed case, punctuation and hidden siblings', async t => {
    const { store, tokens, invite, revoke } = await fixture(t, backend);
    const owner = store.userForToken(tokens.owner).id;
    const viewer = store.userForToken(tokens.viewer).id;
    const child = 'Café_2/notes/child/Draft.md';
    const first = 'Café_2/notes/intro.md';
    for (const name of [first, child, 'Café_20/notes/sibling.md', 'Café_2/notes-old/outside.md', 'CaféX2/notes/other.md']) {
      store.putVersion(owner, name, '# Example\n\nTopology', { visibility: name === child ? 'private' : 'public' });
    }
    const check = (recursive, want) => {
      for (const q of ['', 'topology']) {
        const options = { folder: 'café_2/NOTES', recursive, q };
        assert.deepEqual(store.list(viewer, options).map(r => r.slug).sort(), want.slice().sort());
        assert.equal(store.count(viewer, options), want.length);
      }
    };
    check(true, [first]);
    await invite('viewer', 'viewer', child);
    check(false, [first]);
    check(true, [first, child]);
    await revoke('viewer', child);
    check(true, [first]);
  });

  test(backend + ' repeated category counts are isolated by reader and kind, with live review status', async t => {
    const { store, tokens, invite, revoke } = await fixture(t, backend);
    const owner = store.userForToken(tokens.owner).id, reader = store.userForToken(tokens.commenter).id;
    store.putVersion(owner, 'draft.md', '---\ntags: [unreleased]\n---\n# Draft', { visibility: 'private' });
    store.putVersion(owner, 'readme.md', '---\ntags: [guide]\n---\n# Readme');
    const names = (id, scope, kind) => store.tags(id, [], scope, kind).map(r => r.tag);
    await invite('commenter');
    store.tags(reader).pop(); // callers can sort or edit their copy
    assert.deepEqual(names(null), ['guide']);
    assert.deepEqual(names(reader, null, 'html'), []);
    const { result, count } = await statements(store, () => names(reader));
    assert.deepEqual(result, ['guide', 'unreleased']);
    assert.deepEqual(names(reader, 'review'), ['unreleased']);
    store.markReviewed(reader, 'draft.md', 1);
    assert.deepEqual(names(reader, 'review'), []);
    assert.deepEqual(names(reader, 'shared'), ['unreleased']);
    await revoke('commenter');
    assert.deepEqual(names(reader), ['guide']);
    assert.deepEqual(names(reader, 'shared'), []);
    store.tagPages(owner, ['readme.md'], { add: ['latest'] });
    assert.deepEqual(names(reader), ['guide', 'latest']);
    if (backend === 'durable' || store.db.backend === 'postgres') assert.equal(count, 0);
  });

  test(backend + ' detail, history and pins check just the current review badges together', async t => {
    const { store, tokens } = await fixture(t, backend);
    const owner = store.userForToken(tokens.owner).id, reader = store.userForToken(tokens.commenter).id;
    const views = [];
    for (let i = 0; i < 12; i++) {
      const slug = `proposal-${i}.md`;
      store.putVersion(owner, slug, '# Under review', { visibility: 'private' });
      store.setCollaborator(owner, slug, 'commenter', 'commenter');
      store.pinFor(reader, slug, true);
      views.push({ id: store.find(slug).id, at: 100 - i });
    }
    store.noteViewed(reader, views);
    const detail = () => store.describe('proposal-0.md', reader);
    assert.equal(detail().needs_review, true);
    store.addComment(reader, 'proposal-0.md', 'Looks good.', 1);
    assert.equal(detail().needs_review, false);
    for (const read of [() => store.pagesViewed(reader, views), () => store.recentlyViewed(reader, 12), () => store.pinsOf(reader, 12)]) {
      const { result, count } = await statements(store, read);
      assert.equal(result.length, views.length);
      assert.deepEqual(result.filter(row => !row.needs_review).map(row => row.slug), ['proposal-0.md']);
      assert.ok(count < 8, `history lookup took ${count} statements`);
    }
  });

  test(backend + ' review counts, search and tags follow the current version, role and author', async t => {
    const { store, tokens, invite, revoke } = await fixture(t, backend);
    const owner = store.userForToken(tokens.owner).id, editor = store.userForToken(tokens.editor).id;
    const update = id => store.putVersion(id, 'draft.md', '---\ntags: [launch]\n---\n# Pilot evidence', { visibility: 'private' });
    const check = pending => {
      for (const q of ['', 'evidence']) {
        const opts = { scope: 'review', category: 'launch', q };
        assert.equal(store.count(editor, opts), Number(pending));
        assert.deepEqual(store.list(editor, opts).map(r => [r.slug, r.needs_review]), pending ? [['draft.md', true]] : []);
        assert.equal(store.list(editor, { q, scope: 'shared' }).some(r => r.needs_review), pending);
      }
      assert.deepEqual(store.tags(editor, [], 'review'), pending ? [{ tag: 'launch', count: 1 }] : []);
      assert.deepEqual(store.tags(editor, [], 'review', 'html'), []);
    };
    update(owner);
    await invite('editor', 'viewer');
    check(false);
    await invite('editor', 'editor');
    check(true);
    store.addComment(editor, 'draft.md', 'Checked', 1);
    check(false);
    update(owner);
    check(true);
    update(editor);
    check(false);
    update(owner);
    check(true);
    await revoke('editor');
    check(false);
  });

  test(backend + ' stats count distinct visitor days, versions and accessible bytes in bounded queries', async t => {
    const { store, tokens, get, invite, revoke } = await fixture(t, backend);
    const owner = store.userForToken(tokens.owner).id;
    const body = '# Draft\n\nThe latest text 📝';
    store.putVersion(owner, 'draft.md', '# Old', { visibility: 'private' });
    store.putVersion(owner, 'draft.md', body);
    await invite('viewer');
    const page = store.find('draft.md');
    for (const days of [0, 0, 1, 32, 100]) {
      const date = new Date();
      date.setHours(12, 0, 0, 0);
      date.setDate(date.getDate() - days);
      store.run("INSERT INTO views (artifact_id, n, at, visitor, via) VALUES (?,?,?,?,'url')", page.id, 2, date / 1000, 'visitor');
    }
    const read = () => get('viewer', '/api/stats');
    const { result: { totals, views_by_day }, count } = await statements(store, read);
    assert.deepEqual([totals.pages, totals.versions, totals.bytes], [1, 2, Buffer.byteLength(body)]);
    assert.deepEqual([totals.views, totals.views_recent, totals.visitor_days_recent, totals.views_previous], [5, 3, 2, 1]);
    assert.deepEqual(views_by_day.filter(d => d.views).map(d => d.views), [1, 2]);
    await revoke('viewer');
    assert.ok(Object.values((await read()).totals).every(n => n === 0));
    assert.ok(count <= 14, `stats used ${count} statements`);
  });

  test(backend + ' fast calendar groups match database dates at midnight and beyond the chart', async t => {
    const { store, tokens } = await fixture(t, backend);
    const owner = store.userForToken(tokens.owner).id;
    t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-11-03T12:00') });
    store.putVersion(owner, 'dates.md', '# Dates');
    const page = store.find('dates.md');
    for (const back of [44, 30, 7, 1, 0, -1, -2]) {
      const midnight = new Date();
      midnight.setHours(0, 0, 0, 0);
      midnight.setDate(midnight.getDate() - back);
      for (const delta of [-1, 0, 1]) {
        store.run("INSERT INTO views (artifact_id, n, at, visitor, via, viewer_id) VALUES (?,1,?,'one','url',?)",
          page.id, (midnight.getTime() + delta) / 1000, owner);
      }
    }
    // A short SQLite chart only needs its cutoffs and visibility filter.
    // Future visits must still form separate days after the last bucket.
    let dailyBindings = 0;
    const all = store.all;
    store.all = function (sql, ...args) {
      if (sql.includes('COUNT(DISTINCT x.visitor) AS visitors')) dailyBindings = args.length;
      return all.call(this, sql, ...args);
    };
    const fast = store.stats(owner, { days: 45, weeks: 45 });
    store.all = all;
    if (store.db.backend !== 'postgres') assert.ok(dailyBindings && dailyBindings <= 51, dailyBindings + ' daily bindings');
    const full = store.stats(owner, { days: 46, weeks: 46 });
    assert.deepEqual(fast.views_by_day, full.views_by_day.slice(1));
    assert.deepEqual(fast.uploads_by_week, full.uploads_by_week.slice(1));
    assert.equal(fast.totals.views_recent, full.totals.views_recent - 1);
    assert.equal(fast.totals.visitor_days_recent, full.totals.visitor_days_recent - 1);
    // The 30-day usage report starts 29 midnights ago and includes later timestamps.
    assert.equal(store.usage().people.find(p => p.name === 'owner').views, 5 * 3);
  });

  test(backend + ' activity report batches visibility, including revocation and owner trash', async t => {
    const { store, tokens, get } = await fixture(t, backend);
    const owner = store.userForToken(tokens.owner).id, admin = store.userForToken(tokens.admin).id;
    store.setTrackPeople('on');
    for (let i = 0; i < 30; i++) {
      const slug = `sensitive-${i}.html`;
      store.putVersion(owner, slug, '<title>Draft ' + i + '</title>', { visibility: 'private' });
      store.render(slug, 1, owner, ['local', 'Mozilla/5.0']);
    }
    store.setCollaborator(owner, 'sensitive-0.html', 'admin', 'viewer');
    store.putVersion(admin, 'mine.html', '<title>Mine</title>');
    store.render('mine.html', 1, owner, ['local', 'Mozilla/5.0']);
    store.apply(admin, 'mine.html', 'trash');
    const report = () => get('admin', '/api/stats/usage/people/owner');
    const { result, count } = await statements(store, report);
    assert.deepEqual(result.pages.map(p => p.slug).sort(), ['mine.html', 'sensitive-0.html']);
    assert.deepEqual(result.hidden, { pages: 29, views: 29 });
    store.revokeCollaborator(owner, 'sensitive-0.html', 'admin');
    const after = await report();
    assert.deepEqual(after.hidden, { pages: 30, views: 30 });
    assert.doesNotMatch(JSON.stringify(after), /sensitive|Draft/);
    assert.ok(count < 25, `one report used ${count} statements`);
  });

  test(backend + ' page outcomes separate the owner from others, never name readers and stay private', async t => {
    const { store, tokens, get } = await fixture(t, backend);
    const [owner, admin, viewer] = ['owner', 'admin', 'viewer'].map(n => store.userForToken(tokens[n]).id);
    const now = Date.now() / 1000, DAY = 86400;
    const put = (slug, ago, options, versions = 1) => {
      for (let i = 0; i < versions; i++) store.putVersion(owner, slug, `# ${slug} ${i}`, options);
      const page = store.find(slug);
      store.run('UPDATE artifacts SET created_at = ? WHERE id = ?', now - ago * DAY, page.id);
      store.run('UPDATE versions SET created_at = ? WHERE artifact_id = ?', now - ago * DAY, page.id);
      return page;
    };
    const view = (page, ago, visitor, by = null, n = 1) => {
      const at = new Date();
      at.setHours(0, 0, 1, 0);
      at.setDate(at.getDate() - ago);
      store.run("INSERT INTO views (artifact_id, n, at, visitor, via, viewer_id) VALUES (?,?,?,?,'url',?)", page.id, n, at / 1000, visitor + ago, by);
    };
    const guide = put('guide.md', 200, {}, 2), mine = put('only-mine.md', 10), fresh = put('fresh.md', 1);
    put('draft.md', 10, { visibility: 'private' });
    put('invited.md', 10, { visibility: 'private' });
    store.setCollaborator(owner, 'invited.md', 'viewer', 'viewer');
    for (const ago of [0, 0, 1, 2, 3, 100]) view(guide, ago, 'anyone');
    for (const ago of [1, 4]) view(guide, ago, 'viewer', viewer);
    view(guide, 1, 'admin', admin);
    for (const page of [guide, mine]) for (const ago of [0, 1, 2]) view(page, ago, 'owner', owner, page.latest_version);
    const asked = store.addComment(admin, 'guide.md', 'Which one?', 1), answered = store.addComment(admin, 'guide.md', 'Thanks', 1);
    store.addComment(owner, 'guide.md', 'Welcome', 1, answered.id);

    const { result: o, count } = await statements(store, () => get('owner', '/api/stats/pages'));
    assert.ok(count <= 20, `the report used ${count} statements`);
    assert.equal(o.days, 90);
    assert.deepEqual(o.totals, { pages: 5, pages_shared: 4, pages_opened: 1, visits: 7, visits_previous: 1, own_visits: 6,
      readers: 2, readers_returned: 1, comments: 2, open_threads: 2, unanswered: 1 });
    const top = o.pages[0];
    assert.deepEqual([top.slug, top.visits, top.own_visits, top.readers, top.readers_returned, top.latest_version_visits], ['guide.md', 7, 3, 2, 1, 0]);
    const kinds = Object.fromEntries(o.attention.map(g => [g.kind, g.items.map(i => i.url)]));
    assert.deepEqual(Object.keys(kinds), ['unanswered', 'unopened', 'stale']);
    assert.deepEqual(kinds.unanswered, [`/review/guide.md?v=1#comment-${asked.id}`]);
    assert.deepEqual(kinds.unopened.sort(), ['/review/invited.md?share=1', '/review/only-mine.md?share=1']); // not the new page, nor the private one
    assert.deepEqual(kinds.stale, ['/review/guide.md']);
    assert.doesNotMatch(JSON.stringify(o), /viewer_id|"viewer"/);
    assert.equal(fresh.latest_version, 1);

    // The owner's recorded views don't make a page popular.
    assert.deepEqual(store.popularPages(owner).map(p => [p.slug, p.visits]), [['guide.md', 7]]);
    const all = await get('owner', '/api/stats/pages?days=all');
    assert.deepEqual([all.days, all.totals.visits, all.totals.visits_previous], [null, 8, null]);
    assert.equal((await get('viewer', '/api/stats/pages')).totals.pages, 0);
    await get(null, '/api/stats/pages', 401);
    await get(null, '/stats/pages', 401);
    await get('owner', '/stats/pages?days=0', 400);

    // Only admins see searches, and one that finds something now is off the list.
    store.setTrackSearches('on');
    for (const query of ['holiday', 'handbook']) store.recordSearch({ query, empty: true });
    store.putVersion(owner, 'handbook.md', '# Handbook');
    const searches = o => o.attention.filter(g => g.kind === 'searches').flatMap(g => g.items.map(i => i.title));
    assert.deepEqual(searches(await get('admin', '/api/stats/pages')), ['holiday']);
    assert.deepEqual(searches(await get('owner', '/api/stats/pages')), []);
    store.putVersion(owner, 'xss.md', '# <img src=x>');
    const html = await get('owner', '/stats/pages');
    assert.match(html, /data-admin="false"/);
    assert.match(html, /&lt;img src=x&gt;/);
    assert.doesNotMatch(html, /<img/);
  });

  test(backend + ' period changes fetch only the visible Popular chart, with the same form and links', async t => {
    const { store, tokens, get, invite, revoke } = await fixture(t, backend);
    const owner = store.userForToken(tokens.owner).id;
    store.putVersion(owner, 'draft.md', '# Private plan', { visibility: 'private' });
    store.countView(store.find('draft.md'), 1, ['127.0.0.1', 'Mozilla/5.0'], 'url');
    await invite('viewer');
    const url = '/stats?weeks=4&fragment=popular';
    const { result: chart, count } = await statements(store, () => get('viewer', url));
    assert.match(chart, /^<figure class="chart" id="popular">/);
    assert.match(chart, /Private plan/);
    assert.doesNotMatch(chart, /<body|<script|<header/);
    assert.ok((await get('viewer', '/stats?weeks=4')).includes(chart));
    assert.ok(count <= 4, `period change used ${count} SQL calls`);
    await revoke('viewer');
    assert.doesNotMatch(await get('viewer', url), /Private plan/);
    assert.doesNotMatch(await get(null, url), /Private plan/);
    await get(null, '/stats?weeks=0&fragment=popular', 400);
  });
}

test('server-drawn pages preload their main fonts and carry a description', async t => {
  const { store, tokens, get, base } = await fixture(t, 'node');
  // Cached for a year, so a preloaded font is not fetched again on the next visit.
  assert.equal((await fetch(base + '/_static/fonts/funnel-sans.woff2')).headers.get('cache-control'), 'public, max-age=31536000');
  store.putVersion(store.userForToken(tokens.owner).id, 'deck.html', '<!doctype html><title>Deck</title><p>hi</p>', { visibility: 'public' });
  for (const path of ['/', '/docs', '/pages/deck.html']) {
    const html = await get('owner', path, 200, { 'Sec-Fetch-Dest': 'document' });
    const head = html.slice(0, html.indexOf('</head>'));
    // Fonts fetched beside the stylesheet, not after it, so text does not shift when they swap in.
    for (const font of ['funnel-sans', 'funnel-display']) {
      assert.match(head, new RegExp(`<link rel="preload" href="/_static/fonts/${font}\\.woff2" as="font" type="font/woff2" crossorigin>`), `${path}: ${font}`);
    }
    if (path !== '/pages/deck.html') assert.equal(head.match(/<meta name="description"/g)?.length, 1, `${path}: one description`);
  }
});
