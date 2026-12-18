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
}
