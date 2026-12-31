// End-to-end API tests: a fresh database and server per test, so tests can't see
// each other's pages.   npm test   (or: node --test test/server.test.js)
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { ACTIVE, PURGED, TRASHED } from '../src/lifecycle.js';
import { TOOLS } from '../src/mcp.js';
import { accountPage } from '../src/pages.js';
import { MAX_BODY_BYTES, MAX_PUBLISH_LINE_BYTES, SEARCH_RATE, setUploadLimits } from '../src/config.js';
import { ROUTES, makeServer, searchLimiter, searchLog, webhooksFor } from '../src/server.js';
import { createServer as createHttpServer } from 'node:http';
import { createHmac } from 'node:crypto';
import { SKILLS, SKILLS_REPO, examples } from '../src/examples.js';
import { normalizeTag } from '../src/store.js';
import { onPostgres, sqliteOnly, testDatabase } from './fixture.js';
import { BUILTIN_TYPE_NAMES, REPORT_DEFINITION, REPORT_DEFINITION_V2, REPORT_TEMPLATE, REPORT_TEMPLATE_V2 } from './type-fixture.js';

const BROWSER = 'Mozilla/5.0 test';
let dir, db, store, server, base, admin;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'artifacts-'));
  db = await testDatabase(dir);
  store = db.open();
  admin = store.createUser('admin', true);
  server = makeServer(store);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});

afterEach(async () => {
  await new Promise((r) => server.close(r));
  await store.close();
  await db.drop();
  rmSync(dir, { recursive: true, force: true });
});

/** [status, parsed JSON or text, headers] */
async function req(method, path, { body, token, ua = BROWSER, raw = false } = {}) {
  const headers = { 'User-Agent': ua };
  if (token) headers.Authorization = `Bearer ${token}`;
  const r = await fetch(base + path, { method, body, headers });
  const text = await r.text();
  return [r.status, raw || !r.headers.get('content-type')?.includes('json') ? text : JSON.parse(text), r.headers];
}
const put = (slug, html, token = admin, query = '') => req('PUT', `/api/artifacts/${slug}${query}`, { body: html, token });
const slugs = (items) => items.map((i) => i.slug);
// A time that many days back, at local noon: calls a minute or two apart are then on one local day
// whenever the test runs (just before a local midnight they'd fall on two, and daily totals would split).
const noonDaysAgo = (days) => { const d = new Date(Date.now() - days * 86400e3); d.setHours(12, 0, 0, 0); return d.getTime() / 1000; };
const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d4944415478da63f8ffff3f0005fe02fea7d6a4a00000000049454e44ae426082', 'hex');
/** The graph's edges as "from>to" page names, sorted, as this token's owner (or anyone, without one) sees them. */
const graphEdges = async (token) => {
  const [, g] = await req('GET', '/api/graph', { token });
  const name = (id) => g.nodes.find((n) => n.id === id).slug;
  return g.edges.map((e) => `${name(e.source)}>${name(e.target)}`).sort();
};
const backlinksOf = (slug, viewer = null) => store.backlinks(store.find(slug), viewer).map((b) => b.slug);

test('versions, rendering, search and the lifecycle', async () => {
  let [s, a] = await put('trip.html', '<title>Trip Plan</title><p>shelling at low tide</p>', admin, '?note=first');
  assert.deepEqual([s, a.latest_version, a.title, a.url, a.visibility], [201, 1, 'Trip Plan', '/pages/trip.html', 'public']);
  [s, a] = await put('trip.html', '<title>Trip Plan</title><p>uber xl every leg</p>');
  assert.deepEqual([s, a.latest_version], [200, 2]);

  let [, body, h] = await req('GET', '/trip.html'); // no token: public by default
  assert.match(body, /uber xl/);
  assert.match(h.get('content-security-policy'), /sandbox/);
  assert.match((await req('GET', '/trip'))[1], /uber xl/); // .html optional
  assert.match((await req('GET', '/trip.html?v=1'))[1], /shelling/);
  assert.match((await req('GET', '/api/artifacts/trip.html/versions/1'))[1], /shelling/);

  assert.deepEqual(slugs((await req('GET', '/api/artifacts?q=ube'))[1]), ['trip.html']); // prefix
  assert.deepEqual((await req('GET', '/api/artifacts?q=shelling'))[1], []); // latest version only
  for (const typo of ['evrey+xl', 'trip+paln']) { // "paln": "pla" + n isn't a word here, and it's the last word typed
    assert.deepEqual(slugs((await req('GET', `/api/artifacts?q=${typo}`))[1]), typo === 'evrey+xl' ? ['trip.html'] : [], typo);
  }
  assert.deepEqual((await req('GET', '/api/artifacts?q=tirp'))[1], []); // four letters: too short to tell a typo from another word
  assert.deepEqual((await req('GET', '/api/artifacts?q=zebra'))[1], []);
  assert.match((await req('GET', '/?q=uber'))[1], /href="\/pages\/trip.html"/);

  [s, a] = await req('DELETE', '/api/artifacts/trip.html', { token: admin });
  assert.equal(a.state, TRASHED);
  assert.equal((await req('GET', '/trip.html'))[0], 404);
  assert.equal((await put('trip.html', '<p>x</p>'))[0], 409); // trashed: no new versions
  const guard = `?trashed_at=${a.updated_at}`;
  [s, a] = await req('POST', '/api/artifacts/trip.html/restore' + guard, { token: admin });
  assert.equal(a.state, ACTIVE);
  await req('DELETE', '/api/artifacts/trip.html', { token: admin });
  assert.equal((await req('POST', '/api/artifacts/trip.html/restore' + guard, { token: admin }))[0], 409);
  [s, a] = await req('POST', '/api/artifacts/trip.html/restore', { token: admin });
  assert.equal(a.state, ACTIVE);
  assert.equal((await req('DELETE', '/api/artifacts/trip.html?purge=1', { token: admin }))[0], 409); // trash first
  await req('DELETE', '/api/artifacts/trip.html', { token: admin });
  [s, a] = await req('DELETE', '/api/artifacts/trip.html?purge=1', { token: admin });
  assert.deepEqual([s, a.state], [200, PURGED]);
  assert.equal((await req('GET', '/api/artifacts/trip.html', { token: admin }))[0], 404);
});

test('visibility, ownership and users', async () => {
  const [s, u] = await req('POST', '/api/users', { body: JSON.stringify({ name: 'bob' }), token: admin });
  assert.equal(s, 201);
  const other = u.token;
  await put('shared.html', '<p>everyone sees this</p>');
  const [, a] = await put('notes.html', '<p>private notes</p>', admin, '?visibility=private');

  assert.deepEqual(slugs((await req('GET', '/api/artifacts?q=everyone', { token: other }))[1]), ['shared.html']);
  assert.deepEqual((await req('GET', '/api/artifacts?q=private', { token: other }))[1], []);
  assert.equal((await req('GET', '/notes.html'))[0], 404);
  assert.equal((await req('GET', '/notes.html', { token: admin }))[0], 200);
  assert.match((await req('GET', a.share_url))[1], /private notes/);

  // names are server-wide: someone else can't take or delete yours
  assert.equal((await put('shared.html', '<p>mine</p>', other))[0], 409);
  assert.equal((await req('DELETE', '/api/artifacts/shared.html', { token: other }))[0], 403);
  assert.equal((await req('DELETE', '/api/artifacts/notes.html', { token: other }))[0], 404);
  assert.equal((await put('api', '<p>x</p>', other))[0], 400); // reserved
  const [s2, err] = await req('PUT', '/api/artifacts/?note=x', { body: '<p>x</p>', token: other }); // curl -T + query
  assert.equal(s2, 400);
  assert.match(err.error, /X-Note/);

  await req('POST', '/api/artifacts/notes.html/visibility?to=public', { token: admin });
  assert.equal((await req('GET', '/notes.html'))[0], 200);

  assert.equal((await req('POST', '/api/users', { body: '{"name":"x"}', token: other }))[0], 403);
  assert.equal((await req('GET', '/api/artifacts', { token: 'ak_wrong' }))[0], 401);
  assert.equal((await req('DELETE', '/api/users/bob', { token: admin }))[0], 200);
  assert.equal((await req('GET', '/api/me', { token: other }))[0], 401);
});

test('page views', async () => {
  const [, a] = await put('views.html', '<p>v1</p>');
  await put('views.html', '<p>v2</p>');
  await req('GET', '/views.html');
  await req('GET', '/views.html'); // same visitor, same day
  await req('GET', '/views.html?v=1', { ua: 'Mozilla/5.0 other' });
  await req('GET', a.share_url);
  await req('GET', '/views.html', { ua: 'Slackbot-LinkExpanding 1.0' }); // not counted
  await req('GET', '/views.html', { ua: 'curl/8.7' }); // not counted
  await req('GET', '/api/artifacts/views.html/versions/1'); // API reads don't count

  const [s, r] = await req('GET', '/api/artifacts/views.html/views', { token: admin });
  assert.equal(s, 200);
  assert.deepEqual([r.views, r.visitor_days], [4, 2]);
  assert.deepEqual(r.by_version, { 1: 1, 2: 3 });
  assert.deepEqual(r.by_link, { url: 3, share: 1 });
  assert.equal(r.last_30_days[0].views, 4);
  assert.equal((await req('GET', '/api/artifacts/views.html'))[1].views, 4);
  assert.match((await req('GET', '/'))[1], /4 views/);

  assert.equal((await req('GET', '/api/artifacts/views.html/views'))[0], 401); // owner only
  await req('DELETE', '/api/artifacts/views.html', { token: admin });
  await req('DELETE', '/api/artifacts/views.html?purge=1', { token: admin });
  assert.equal(store.one('SELECT COUNT(*) AS n FROM views').n, 0); // purge takes its views with it
});

test('activity: when a page was made, its viewers and views, and names only for those who may have them', async () => {
  const pal = store.createUser('activity-pal'), other = store.createUser('activity-other');
  await put('activity.html', '<title>Activity</title><p>x</p>');
  const path = '/api/artifacts/activity.html/activity';
  const see = async (token) => (await req('GET', path, { token }))[1];
  const adminName = store.userForToken(admin).name;

  let a = await see(admin);
  assert.deepEqual([a.views, a.viewers, a.guests, a.last_viewed_at, a.people, a.more_people, a.track_people, a.owner], [0, 0, 0, null, [], 0, false, adminName]);
  assert.equal(a.created_at, store.describe('activity.html', store.userForToken(admin).id).created_at);

  await req('GET', '/activity.html', { token: pal }); // names aren't recorded yet
  store.setTrackPeople('on');
  await req('GET', '/activity.html', { token: pal });
  await req('GET', '/activity.html', { token: pal, ua: 'Mozilla/5.0 phone' }); // the same person
  await req('GET', '/activity.html', { token: admin });
  await req('GET', '/activity.html', { ua: 'Mozilla/5.0 guest' });
  store.run('UPDATE views SET at = at + 60 WHERE viewer_id = ?', store.userForToken(admin).id);

  a = await see(pal);
  assert.deepEqual([a.views, a.viewers, a.guests, a.track_people], [5, 4, 2, true]);
  assert.deepEqual(a.people.map((p) => [p.name, p.views, !!p.owner, !!p.you]), [[adminName, 1, true, false], ['activity-pal', 2, false, true]]);
  assert.equal(a.people[0].last_viewed_at, a.last_viewed_at);
  assert.ok(!('people_hidden' in a));
  // Not signed in: totals alone.
  a = await see();
  assert.deepEqual([a.views, a.viewers, a.people, a.people_hidden], [5, 4, null, 'signed-out']);

  // Private: the names would say who else is invited.
  store.setVisibility(store.userForToken(admin).id, 'activity.html', 'private');
  assert.equal((await req('GET', path, { token: other }))[0], 404);
  assert.equal((await req('GET', path))[0], 404);
  store.setCollaborator(store.userForToken(admin).id, 'activity.html', 'activity-other', 'editor');
  a = await see(other);
  assert.deepEqual([a.views, a.viewers, a.people, a.people_hidden], [5, 4, null, 'private']);
  assert.equal((await see(admin)).people.length, 2);

  // A deleted user's views stay, without a name.
  await req('DELETE', '/api/users/activity-pal', { token: admin });
  a = await see(admin);
  assert.deepEqual([a.views, a.people.map((p) => p.name)], [5, [adminName]]);
});

test('diff and restoring a version', async () => {
  await put('plan.html', '<h1>Plan</h1><p>Rental car</p><p>Beach day</p>');
  await put('plan.html', '<h1>Plan</h1><p>Uber XL</p><p>Beach day</p>');
  let [, d] = await req('GET', '/api/artifacts/plan.html/diff'); // default: v1 -> v2, visible text
  assert.match(d, /-Rental car\n\+Uber XL/);
  assert.doesNotMatch(d, /<p>/);
  assert.match((await req('GET', '/api/artifacts/plan.html/diff?of=source'))[1], /<p>Uber XL<\/p>/);
  let h;
  [, d, h] = await req('GET', '/review/plan.html/changes?from=1&to=2');
  assert.match(d, /<table/);
  assert.match(d, /Uber XL/);
  assert.match(h.get('content-security-policy'), /sandbox/);

  const [s, a] = await req('POST', '/api/artifacts/plan.html/versions/1/restore', { token: admin });
  assert.deepEqual([s, a.latest_version, a.versions.at(-1).note, a.versions.length], [200, 3, 'restored from v1', 3]);
  assert.match((await req('GET', '/plan.html'))[1], /Rental car/);
  assert.equal((await req('GET', '/api/artifacts/plan.html/diff?from=1&to=3'))[1], ''); // identical
  assert.match((await req('GET', '/review/plan.html/changes?from=1&to=3'))[1], /No differences/);
  assert.equal((await req('POST', '/api/artifacts/plan.html/versions/9/restore', { token: admin }))[0], 404);
  assert.equal((await req('POST', '/api/artifacts/plan.html/versions/0/restore', { token: admin }))[0], 404);
  assert.equal((await req('GET', '/api/artifacts/plan.html'))[1].versions.length, 3);
  for (const path of ['/api/artifacts/plan.html/versions/0', '/plan.html?v=0', a.share_url + '?v=0',
    '/api/artifacts/plan.html/diff?from=0', '/api/artifacts/plan.html/diff?to=0']) {
    assert.equal((await req('GET', path))[0], 404, path);
  }
});

test('comments', async () => {
  const reviewer = (await req('POST', '/api/users', { body: JSON.stringify({ name: 'reviewer' }), token: admin }))[1].token;
  const stranger = (await req('POST', '/api/users', { body: JSON.stringify({ name: 'stranger' }), token: admin }))[1].token;
  await put('handout.html', '<p>draft</p>');
  await put('handout.html', '<p>draft 2</p>');
  const post = (body, token) => req('POST', '/api/artifacts/handout.html/comments', { body: JSON.stringify(body), token });

  const [s, c] = await post({ body: 'Soften the second point', version: 1 }, reviewer);
  assert.deepEqual([s, c.version, c.author], [201, 1, 'reviewer']);
  const [, r] = await post({ body: 'Done in v2', parent: c.id, version: 2 }, admin);
  assert.deepEqual([r.parent, r.version], [c.id, 1]); // replies stay on the parent's version
  assert.equal((await post({ body: 'x', parent: r.id }, admin))[0], 400); // one level of replies
  assert.equal((await post({ body: '  ' }, reviewer))[0], 400);
  assert.equal((await post({ body: 'anon' }))[0], 401);

  const [, cs] = await req('GET', '/api/artifacts/handout.html/comments?version=1'); // public page: anyone reads
  assert.deepEqual(cs.map((x) => x.body), ['Soften the second point', 'Done in v2']);
  assert.equal(cs.some((x) => x.can_change || 'author_id' in x), false);
  for (const [token, expected] of [[admin, [true, true]], [reviewer, [true, false]], [stranger, [false, false]]]) {
    const [, comments] = await req('GET', '/api/artifacts/handout.html/comments', { token });
    assert.deepEqual(comments.map((x) => x.can_change), expected);
    assert.equal(comments.some((x) => 'author_id' in x), false);
  }
  assert.deepEqual((await req('GET', '/api/artifacts/handout.html/comments?version=2'))[1], []);
  assert.equal((await post({ body: 'No such version', version: 0 }, reviewer))[0], 404);
  assert.deepEqual((await req('GET', '/api/artifacts/handout.html/comments?version=0'))[1], []);

  assert.ok((await req('POST', `/api/comments/${c.id}/resolve`, { token: admin }))[1].resolved_at); // page owner
  assert.equal((await req('POST', `/api/comments/${c.id}/resolve?undo=1`, { token: reviewer }))[1].resolved_at, null); // author
  assert.equal((await req('DELETE', `/api/comments/${c.id}`, { token: stranger }))[0], 403);
  assert.equal((await req('DELETE', `/api/comments/${c.id}`, { token: reviewer }))[0], 200);
  assert.deepEqual((await req('GET', '/api/artifacts/handout.html/comments'))[1], []); // reply went with it

  const [s2, page] = await req('GET', '/review/handout.html');
  assert.equal(s2, 200);
  assert.match(page, /data-slug="handout.html"/);
});

test('gallery: description, category, filtering and live-search fragments', async () => {
  const doc = (title, cat, desc) =>
    `<title>${title}</title><meta name="description" content="${desc}"><meta name="category" content="${cat}"><p>${title}</p>`;
  await put('kmeans.html', doc('K-means step through', 'machine-learning', 'Watch clusters settle.'));
  await put('anscombe.html', doc('Anscombe quartet', 'data-science', 'Same stats, different data.'));
  await put('plain.html', '<p>no metadata</p>');

  const [, a] = await req('GET', '/api/artifacts/kmeans.html');
  assert.deepEqual([a.category, a.description], ['machine-learning', 'Watch clusters settle.']);
  assert.deepEqual(slugs((await req('GET', '/api/artifacts?category=data-science'))[1]), ['anscombe.html']);
  assert.deepEqual((await req('GET', '/api/categories'))[1],
    [{ category: 'data-science', count: 1 }, { category: 'machine-learning', count: 1 }]);

  const [, page] = await req('GET', '/');
  assert.match(page, /<title>Artifacts · HTML Server<\/title>/);
  assert.match(page, /<h1>Artifacts<\/h1>/);
  assert.match(page, /Machine learning <span>1<\/span>/);
  assert.match(page, /Watch clusters settle\./);
  const [, filtered] = await req('GET', '/?category=machine-learning');
  assert.match(filtered, /K-means/);
  assert.doesNotMatch(filtered.slice(filtered.indexOf('id="results"')), /Anscombe/); // (the explorer still lists every page)
  assert.match(page, /id="results" class="grid"/);
  const [, listPage] = await req('GET', '/?view=list&category=data-science');
  assert.match(listPage, /id="results" class="list"/);
  assert.match(listPage, /href="\/\?category=machine-learning&amp;view=list"/); // chips keep the layout
  assert.match(listPage, /data-view="grid" href="\/\?category=data-science"/); // grid is the implicit default
  assert.match((await req('GET', '/?view=bogus'))[1], /id="results" class="grid"/);
  const [, frag] = await req('GET', '/?q=clustrs&fragment=1'); // typo, fragment only
  assert.match(frag, /K-means/);
  assert.doesNotMatch(frag, /<html/);
});

test('MCP tool groups list every registered tool once, with a title and a description', async () => {
  const markdown = await (await fetch(`${base}/docs.md`)).text();
  const tools = markdown.split('### Tools\n')[1]?.split('## HTTP API\n')[0];
  assert.ok(tools, 'MCP has a Tools index');
  assert.doesNotMatch(tools, /#### Other tools/);
  const groups = tools.split(/^#### /m).slice(1);
  assert.ok(groups.length > 1);
  for (const group of groups) assert.match(group, /^[^\n]+\n\n\| Tool \| Title \| What it does \|\n[^\n]+\n\| `/);
  const listed = [...tools.matchAll(/^\| `(\w+)` \| \S.*? \| \S.*? \|$/gm)].map(([, name]) => name);
  assert.deepEqual(listed.sort(), TOOLS.map((t) => t.name).sort());
  const groupOf = (name) => groups.find((g) => g.includes('`' + name + '`')).split('\n')[0];
  assert.equal(groupOf('publish_page'), groupOf('restore_version'));
  assert.equal(groupOf('restore_page'), groupOf('trash_page'));
  assert.notEqual(groupOf('restore_page'), groupOf('restore_version'));
});

test('the docs, from Markdown: /docs in brief for MCP and the API, whose own pages have the rest; static files', async () => {
  const [s, page, h] = await req('GET', '/docs');
  assert.equal(s, 200);
  const [, api] = await req('GET', '/docs/api');
  const [, mcp] = await req('GET', '/docs/mcp');
  assert.equal((await req('GET', '/api'))[1], api); // /api is the same page
  // All three are under Docs in the menu, which marks the one that's open.
  for (const [p, open, label] of [[page, '/docs', 'All'], [api, '/docs/api', 'API'], [mcp, '/docs/mcp', 'MCP']]) {
    assert.match(p, /<a href="\/docs" target="_top" class="on" aria-current="(page|true)">Docs<\/a><ul class="subnav" aria-label="Docs">/);
    const items = [...p.match(/<ul class="subnav".*?<\/ul>/)[0].matchAll(/<a href="([^"]+)" target="_top"( class="on" aria-current="page")?>(\w+)</g)];
    assert.deepEqual(items.map((m) => m[3]), ['All', 'API', 'MCP']);
    assert.deepEqual(items.filter((m) => m[2]).map((m) => [m[1], m[3]]), [[open, label]]);
  }
  // The opening names each way in and links to it; so do the MCP and API summaries.
  assert.match(page, /four ways in: the <a href="#browser">browser<\/a>, the <a href="#command-line">command line<\/a>, <a href="\/docs\/mcp">AI apps over MCP<\/a> and the <a href="\/docs\/api">HTTP API<\/a>/);
  assert.match(page, /<a href="\/docs\/mcp">Connect your agent<\/a>/);
  assert.match(page, /<a href="\/docs\/api">Use the API<\/a>/);
  assert.doesNotMatch(page, /<code>patch_page<\/code>|artifacts\/&lt;slug&gt;\/restore/); // the tables are on their own pages
  assert.match(api, /\/api\/artifacts\/&lt;slug&gt;\/restore/);
  assert.ok(api.includes(`A=${base}`)); // commands name this server
  assert.match(mcp, /claude mcp add html-server -- html-server mcp/);
  assert.ok(mcp.includes(`html-server login --url ${base}`));
  for (const p of [api, mcp]) assert.match(p, /<a href="\/account">Account<\/a>/); // the server's page, not a page called account
  // An old link to a heading that moved goes on to where it is now; each one named is there.
  const moved = Object.fromEntries([...page.matchAll(/<a data-id="([^"]+)" href="([^"]+)">/g)].map(([, id, url]) => [id, url]));
  assert.deepEqual([moved.tools, moved.endpoints, moved['share-pages'], moved.assets], ['/docs/mcp#tools', '/docs/api#endpoints', '/docs/mcp#share-pages', '/docs/api#assets']);
  assert.equal(moved['skills-over-mcp'], '/docs/mcp#skills-over-mcp');
  for (const [id, url] of Object.entries(moved)) {
    assert.ok(!page.includes(` id="${id}"`), id);
    assert.ok((url.startsWith('/docs/mcp#') ? mcp : api).includes(` id="${id}"`), url);
  }
  // The new addresses take none from pages: a folder called mcp works.
  assert.equal((await put('mcp/setup.html', '<title>Our setup</title>'))[0], 201);
  assert.equal((await req('GET', '/mcp/setup.html'))[0], 200);
  for (const [path, title] of [['/docs/mcp.md', 'Connect your agent'], ['/docs/api.md', 'Use the API']]) {
    const [status, source, headers] = await req('GET', path);
    assert.equal(status, 200);
    assert.match(headers.get('content-type'), /text\/markdown/);
    assert.ok(source.startsWith(`# ${title}\n`));
  }
  assert.match(page, /<h2 id="command-line">Command line<\/h2>/);
  assert.match(page, /sync DIR \[--private \| \[--team NAME\] \[--team-only\]/); // the CLI's own usage text
  assert.match(mcp, /<code>publish_page<\/code>/); // the MCP tools
  assert.doesNotMatch(page, /\/Users\//); // generic paths, not this machine's
  assert.match(page, /<button type="button" class="copy-source" data-copy-source="page-source">.*<span>Copy markdown<\/span><\/button>/);
  assert.match(page, /The reference on one page, as Markdown: <a href="\/docs\.md">/); // its own Markdown, not a page called docs.md
  const md = await fetch(`${base}/docs.md`);
  assert.match(md.headers.get('content-type'), /text\/markdown/);
  const text = await md.text();
  assert.match(text, /^# Docs\n/);
  assert.match(text, /\| PUT \| `\/api\/artifacts\/<slug>` \| token \|/);
  const endpoints = text.slice(text.indexOf('### Endpoints'));
  const groups = endpoints.split(/^#### /m).slice(1);
  assert.doesNotMatch(endpoints, /#### Other endpoints/);
  assert.ok(groups.length > 1);
  for (const group of groups) assert.match(group, /^[^\n]+\n\n\| Method \| Path \| Who \| What \|\n[^\n]+\n\| (GET|PUT|POST|DELETE) /);
  assert.match(groups.find((g) => g.startsWith('Stats and usage\n')), /\| GET \| `\/api\/stats\/usage\/people\/<name>`/);
  assert.match(groups.find((g) => g.startsWith('Reviews and comments\n')), /\| POST \| `\/api\/comments\/<cid>\/resolve`/);
  const documented = [...endpoints.matchAll(/^\| (\w+) \| `([^`]+)` \|/gm)].map(([, method, path]) => `${method} ${path}`);
  assert.deepEqual(documented.sort(), ROUTES.filter((r) => r.doc).map((r) => `${r.method} ${r.label}`).sort());
  assert.equal(JSON.parse(page.match(/<script id="page-source" type="application\/json">([^<]*)<\/script>/)[1]), text); // what copy copies
  assert.equal(h.get('content-security-policy'), null); // our page, not a sandboxed artifact
  assert.equal((await req('GET', '/_static/review.js'))[0], 200);
  assert.equal((await req('GET', '/_static/..%2Fsrc%2Fconfig.js'))[0], 404); // no path traversal
});

test('table of contents is added at render time only, for pages with headings', async () => {
  const long = '<title>Guide</title><body><h2>One</h2><p>a</p><h2>Two</h2><h3>Two A</h3><p>b</p></body>';
  const [, a] = await put('guide.html', long);
  await put('short.html', '<h2>Only</h2><h2>Two</h2>');
  await put('optout.html', `<meta name="toc" content="off">${long}`);
  const toc = /data-artifact-toc-script/;

  const [, page] = await req('GET', '/guide.html');
  assert.match(page, toc);
  assert.ok(page.indexOf('data-artifact-toc-script') < page.lastIndexOf('</body>')); // inside the body
  assert.match((await req('GET', a.share_url))[1], toc);
  assert.doesNotMatch((await req('GET', '/guide.html?toc=0'))[1], toc);
  assert.doesNotMatch((await req('GET', '/short.html'))[1], toc); // fewer than 3 headings
  assert.doesNotMatch((await req('GET', '/optout.html'))[1], toc);
  // Stored versions, raw source and diffs never contain it.
  assert.equal((await req('GET', '/api/artifacts/guide.html/versions/1'))[1], long);
  await put('guide.html', long.replace('Two A', 'Two B'));
  assert.doesNotMatch((await req('GET', '/api/artifacts/guide.html/diff'))[1], /toc/i);
});

test('token reset: admin resets a lost token, users rotate their own, pages survive', async () => {
  const bob = (await req('POST', '/api/users', { body: JSON.stringify({ name: 'bob' }), token: admin }))[1].token;
  await put('bobs.html', '<p>bob wrote this</p>', bob);

  assert.equal((await req('POST', '/api/users/bob/token', { token: bob }))[0], 403); // admins only
  const [s, r] = await req('POST', '/api/users/bob/token', { token: admin });
  assert.equal(s, 200);
  assert.equal((await req('GET', '/api/me', { token: bob }))[0], 401); // old token dead
  assert.equal((await req('GET', '/api/me', { token: r.token }))[1].name, 'bob');
  assert.equal((await put('bobs.html', '<p>v2</p>', r.token))[1].latest_version, 2); // still owns the page

  const [, own] = await req('POST', '/api/me/token', { token: r.token });
  assert.equal((await req('GET', '/api/me', { token: r.token }))[0], 401);
  assert.equal((await req('GET', '/api/me', { token: own.token }))[1].name, 'bob');
  assert.equal((await req('POST', '/api/users/nobody/token', { token: admin }))[0], 404);
  assert.equal(store.resetToken('admin').length, 46); // the CLI path, for a lost admin token
});

test('email usernames: a per-deployment setting, masked for anonymous visitors', async () => {
  assert.equal((await req('POST', '/api/users', { body: '{"name":"bob@example.com"}', token: admin }))[0], 400); // default: handles
  store.setUsernames('email'); // what `node src/server.js config usernames email` does
  assert.equal(store.usernames, 'email');
  assert.equal((await req('POST', '/api/users', { body: '{"name":"bob"}', token: admin }))[0], 400);
  const [s, u] = await req('POST', '/api/users', { body: '{"name":" Bob@Example.com "}', token: admin });
  assert.deepEqual([s, u.name], [201, 'bob@example.com']); // trimmed and lowercased

  await put('bobs.html', '<p>hello</p>', u.token);
  await req('POST', '/api/artifacts/bobs.html/comments', { body: '{"body":"nice"}', token: u.token });
  // Anonymous: masked everywhere a name shows.
  assert.equal((await req('GET', '/api/artifacts/bobs.html'))[1].owner, 'bob@…');
  assert.equal((await req('GET', '/api/artifacts/bobs.html/comments'))[1][0].author, 'bob@…');
  const [, page] = await req('GET', '/');
  assert.match(page, /bob@…/);
  assert.doesNotMatch(page, /example\.com/);
  // Signed in: full address. Routes accept addresses, any case.
  assert.equal((await req('GET', '/api/artifacts/bobs.html', { token: admin }))[1].owner, 'bob@example.com');
  assert.equal((await req('GET', '/api/artifacts?owner=BOB@example.com', { token: admin }))[1].length, 1);
  assert.equal((await req('POST', '/api/users/Bob@Example.com/token', { token: admin }))[0], 200);
  assert.equal((await req('DELETE', '/api/users/bob@example.com', { token: admin }))[0], 200);
  assert.throws(() => store.setUsernames('phone'), /usernames must be one of/);
});

test('legacy /pages/{slug} URLs: new uploads, with or without .html', async () => {
  const doc = '<title>Showstopper timeline</title><h1>Showstopper timeline</h1><p>v1</p>';
  const [s, a] = await put('showstopper-timeline.html', doc);
  assert.equal(s, 201);
  assert.equal(a.url, '/pages/showstopper-timeline.html'); // canonical URL is under /pages/

  for (const path of ['/pages/showstopper-timeline', '/pages/showstopper-timeline.html', '/showstopper-timeline']) {
    const [code, body, h] = await req('GET', path);
    assert.equal(code, 200, path);
    assert.match(body, /Showstopper timeline/, path);
    assert.match(h.get('content-security-policy'), /sandbox/, path); // same sandbox as every page
  }
  // A page stored without an extension resolves exactly (and isn't confused with a .html one).
  await put('roadmap', '<p>no extension</p>');
  assert.match((await req('GET', '/pages/roadmap'))[1], /no extension/);
  assert.equal((await req('GET', '/pages/roadmap.html'))[0], 404);

  // Versions, views and visibility behave the same at the legacy path.
  await put('showstopper-timeline.html', doc.replace('v1', 'v2'));
  assert.match((await req('GET', '/pages/showstopper-timeline?v=1'))[1], /v1/);
  assert.match((await req('GET', '/pages/showstopper-timeline'))[1], /v2/);
  assert.equal((await req('GET', '/api/artifacts/showstopper-timeline.html/views', { token: admin }))[1].views, 5); // 3 paths + ?v=1 + latest
  await put('secret.html', '<p>x</p>', admin, '?visibility=private');
  assert.equal((await req('GET', '/pages/secret'))[0], 404);
  assert.equal((await req('GET', '/pages/secret', { token: admin }))[0], 200);
  await req('DELETE', '/api/artifacts/showstopper-timeline.html', { token: admin });
  assert.equal((await req('GET', '/pages/showstopper-timeline'))[0], 404); // trashed
  assert.equal((await req('GET', '/pages/nope'))[0], 404);
  assert.equal((await req('GET', '/pages/'))[0], 404);
  assert.equal((await put('pages', '<p>x</p>'))[0], 400); // reserved name

  // The gallery links to the /pages/ form.
  assert.match((await req('GET', '/'))[1], /href="\/pages\/roadmap"/);
  assert.match((await req('GET', '/review/roadmap'))[1], /<a id="open" target="_blank" rel="noopener">/);
});

test('open editing: others add versions to public pages; the owner keeps control', async () => {
  const bob = (await req('POST', '/api/users', { body: '{"name":"bob"}', token: admin }))[1].token;
  await put('plan.html', '<p>v1 by admin</p>');
  await put('mine.html', '<p>private</p>', admin, '?visibility=private');

  assert.equal((await put('plan.html', '<p>bob</p>', bob))[0], 409); // default: owner-only
  store.setEditing('open'); // what `html-server config editing open` does

  let [s, a] = await put('plan.html', '<p>v2 by bob</p>', bob, '?note=tightened');
  assert.deepEqual([s, a.latest_version, a.owner], [200, 2, 'admin']); // still admin's page
  assert.deepEqual(a.versions.map((v) => v.author), ['admin', 'bob']);
  assert.equal(a.can_edit, true);
  assert.equal((await req('GET', '/api/artifacts/plan.html'))[1].can_edit, false); // anonymous

  // Bob can restore an old version; it is credited to him.
  [s, a] = await req('POST', '/api/artifacts/plan.html/versions/1/restore', { token: bob });
  assert.deepEqual([a.latest_version, a.versions.at(-1).author, a.versions.at(-1).note], [3, 'bob', 'restored from v1']);

  // Only the owner trashes, deletes or changes visibility; private pages stay off-limits.
  assert.equal((await req('DELETE', '/api/artifacts/plan.html', { token: bob }))[0], 403);
  assert.equal((await req('POST', '/api/artifacts/plan.html/visibility?to=private', { token: bob }))[0], 403);
  assert.equal((await put('plan.html', '<p>x</p>', bob, '?visibility=private'))[0], 403);
  assert.equal((await put('mine.html', '<p>x</p>', bob))[0], 409);
  await req('DELETE', '/api/artifacts/plan.html', { token: admin });
  assert.equal((await put('plan.html', '<p>x</p>', bob))[0], 409); // trashed: nobody adds versions
});

test('base guard: an upload started from an old version is refused', async () => {
  await put('doc.html', '<p>1</p>');
  await put('doc.html', '<p>2</p>');
  const [s, e] = await put('doc.html', '<p>3</p>', admin, '?base=1');
  assert.equal(s, 409);
  assert.match(e.error, /at v2 now, but you started from v1/);
  assert.equal((await put('doc.html', '<p>3</p>', admin, '?base=2'))[1].latest_version, 3);
  const r = await fetch(`${base}/api/artifacts/doc.html`, { method: 'PUT', body: '<p>4</p>',
    headers: { Authorization: `Bearer ${admin}`, 'X-Base': '2' } });
  assert.equal(r.status, 409); // the header form works too
});

test('version text ranges respect page access, the selected revision and UTF-16 bounds', async () => {
  const name = 'private/example.md';
  await put(name, '# 💡hello', admin, '?visibility=private');
  await put(name, '# Updated');
  const read = (version, body, token) => req('POST', '/api/source/' + name, {
    token, body: JSON.stringify({ ...body, version }),
  });
  assert.equal((await read(1, { find: 'hello' }))[0], 404);
  assert.equal((await read(3, {}, admin))[0], 404);
  const [status, part, headers] = await read(1, { find: '💡', limit: 2 }, admin);
  assert.equal(status, 200);
  assert.match(headers.get('cache-control'), /no-store/);
  assert.deepEqual([part.html, part.offset, part.end, part.total, part.match, part.truncated], ['💡', 2, 4, 9, 2, true]);
  for (const args of [{ offset: 3 }, { offset: -1 }, { offset: 0.5 }, { limit: 0 }, { limit: 200001 },
    { offset: 2, limit: 1 }, { find: 5 }, { find: '' }, { find: 'hello', limit: 4 }]) {
    assert.equal((await read(1, args, admin))[0], 400, JSON.stringify(args));
  }
  assert.equal((await read(2, {}, admin))[1].html, '# Updated');
});

test('a positive base cannot recreate a purged page through a page, folder or metadata upload', async () => {
  const name = 'delayed.html', path = '/api/artifacts/' + name;
  const send = (method, route, body) => req(method, route, { token: admin, body });
  assert.equal((await put(name, 'first', admin, '?base=0'))[0], 201);
  assert.equal((await put(name, 'duplicate', admin, '?base=0'))[0], 409);
  assert.equal((await put(name, 'second', admin, '?base=1'))[0], 200);
  assert.equal((await send('DELETE', path))[0], 200);
  assert.equal((await send('DELETE', path + '?purge=1'))[0], 200);

  for (const [route, body] of [
    [path, 'late edit'],
    ['/api/bundles/' + name, JSON.stringify({ files: [{ path: 'index.html', base64: 'eA==' }] })],
    ['/api/publish/' + name, '{"kind":"page","made":{"model":"test"}}\nlate edit'],
  ]) {
    const [status, result] = await send('PUT', route + '?base=2', body);
    assert.equal(status, 409, route);
    assert.deepEqual(result.details, { code: 'version_conflict', base_version: 2, latest_version: null });
    assert.equal((await send('GET', path))[0], 404);
  }
  assert.equal((await put(name, 'intentional new page'))[0], 201);
});

test('older databases: existing versions are credited to the page owner', async () => {
  await put('old.html', '<p>before authors existed</p>');
  store.db.exec('DROP INDEX versions_by_activity');
  store.db.exec('ALTER TABLE versions DROP COLUMN author_id'); // what a 0.2.0 database looks like
  store.close();
  store = db.open();
  server.close();
  server = makeServer(store);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
  assert.deepEqual((await req('GET', '/api/artifacts/old.html'))[1].versions.map((v) => v.author), ['admin']);
});

test('history page: every version, view links, and compare any two', async () => {
  await put('guide.html', '<title>Guide</title><p>one</p>', admin, '?note=first');
  await put('guide.html', '<title>Guide</title><p>two</p>', admin, '?note=second');
  await put('guide.html', '<title>Guide</title><p>three</p>');
  const [s, page] = await req('GET', '/history/guide');
  assert.equal(s, 200);
  assert.match(page, /3 versions/);
  assert.match(page, /href="\/pages\/guide.html\?v=1">v1<\/a>/);
  assert.match(page, /v3<\/a> <span class="cur">current<\/span>/);
  assert.match(page, /href="\/review\/guide.html\/changes\?from=2&amp;to=3&amp;back=1">changes/);
  assert.match((await req('GET', '/review/guide/changes?from=2&to=3&back=1'))[1], /href="\/history\/guide" target="_top">← History/);
  assert.doesNotMatch((await req('GET', '/review/guide/changes?from=2&to=3'))[1], /← History/); // framed in review: no link
  assert.match(page, /<td>second<\/td>/);
  assert.match(page, /<select name="from"[^>]*>.*<option value="2" selected>/s); // compare defaults: previous vs latest
  assert.match((await req('GET', '/review/guide/changes?from=1&to=3'))[1], /one/); // what the compare form opens
  assert.match((await req('GET', '/'))[1], /href="\/history\/guide\.html" title="History" aria-label="History of [^"]+"/);
  await put('hidden.html', '<p>x</p>', admin, '?visibility=private');
  assert.equal((await req('GET', '/history/hidden'))[0], 404);
  assert.equal((await req('GET', '/history/hidden', { token: admin }))[0], 200);
});

test('search ranks title matches first, then file names, then body text', async () => {
  await put('notes.html', '<title>Misc notes</title><p>budget budget budget budget budget planning</p>');
  await put('plan.html', '<title>Family budget</title><p>see the spreadsheet</p>');
  await put('household-budget.html', '<title>House</title><p>numbers</p>');
  const order = async (q) => slugs((await req('GET', `/api/artifacts?q=${q}`))[1]);
  assert.deepEqual(await order('budget'), ['plan.html', 'household-budget.html', 'notes.html']);
  assert.deepEqual((await order('family budget'))[0], 'plan.html'); // whole query in the title
  assert.deepEqual(await order('household'), ['household-budget.html']); // file name is searchable
  assert.deepEqual((await order('budgt'))[0], 'plan.html'); // typos still work, same ranking
});

test('search finds what scripts write, aliases, tags, joined-up file names and other forms of words', async () => {
  await put('board.html', `<title>Triage</title><div id="board"></div><script>
    const tickets = [{ title: 'Rotate a share link' }, { title: 'Per-version deletion' }];</script>`);
  await put('reading.md', '---\ntitle: Reading list\naliases: [Bookshelf]\n---\nCase studies in plotting data.\n');
  await put('ObsidianFlavoredMarkdown.md', '# Syntax\n\nCallouts and more.\n');
  const found = async (q) => slugs((await req('GET', `/api/search?q=${encodeURIComponent(q)}`))[1].results);
  assert.deepEqual(await found('rotate share link'), ['board.html']); // only in its script
  assert.deepEqual(await found('bookshelf'), ['reading.md']); // an alias
  assert.deepEqual(await found('flavored'), ['ObsidianFlavoredMarkdown.md']); // a word inside a file name
  assert.deepEqual(await found('study plot'), ['reading.md']); // "studies", "plotting"
  assert.deepEqual(await found('kanban'), []);
  await req('POST', '/api/tags', { body: JSON.stringify({ pages: ['board.html'], add: ['kanban'] }), token: admin });
  assert.deepEqual(await found('kanban'), ['board.html']); // a tag added by hand
});

test('search: phrases, words left out, any of the words when none has them all, and what was matched instead', async () => {
  await put('qs-one.html', '<title>Quarterly zebra forecast</title><p>the zebra forecast for the quarter, a first draft</p>');
  await put('qs-two.html', '<title>Forecast</title><p>a forecast with no zebra in it; the zebra left, said the forecast</p>');
  await put('qs-three.html', '<title>Zebras</title><p>stripes and wombats</p>');
  const search = async (q, more = '') => (await req('GET', `/api/search?q=${encodeURIComponent(q)}${more}`))[1];
  assert.deepEqual(slugs((await search('zebra forecast')).results), ['qs-one.html', 'qs-two.html']);
  assert.deepEqual(slugs((await search('"zebra forecast"')).results), ['qs-one.html']); // the words together, in that order
  assert.deepEqual(slugs((await search('"zebra"')).results), ['qs-one.html', 'qs-two.html']); // quoted: not "zebras"
  assert.deepEqual(slugs((await search('zebra -draft')).results).sort(), ['qs-three.html', 'qs-two.html']);
  assert.deepEqual(slugs((await search('zebra -"first draft" -wombats')).results), ['qs-two.html']);
  assert.match((await search('"Quarterly zebra"')).results[0].title_highlight, /^\[Quarterly(\] \[| )zebra\] forecast$/); // FTS5 marks a phrase as one
  await put('list.html', '<title>Packing</title><p>Suitcase</p>');
  assert.equal((await search('"packing list"')).total, 0); // a phrase cannot cross from the title to the file name
  assert.deepEqual(slugs((await search('suitcase -"packing list"')).results), ['list.html']);
  assert.equal((await req('GET', '/api/search?q=-draft'))[0], 400);
  assert.equal((await req('GET', '/api/search?q=unobtainium&sort=nope'))[0], 400);
  assert.equal((await req('GET', `/api/search?q=${'zebra+'.repeat(33)}`))[0], 400); // too many words
  assert.match((await req('GET', '/?q=%22zebra+forecast%22+-draft&fragment=1'))[1], /data-count="0 /); // the home page reads a search the same way

  // No page has every word: the pages with some, most first, and the answer says so.
  let r = await search('zebra forecast wombats');
  assert.deepEqual([r.match, r.total], ['any', 3]);
  r = await search('zebra wombats quokka');
  assert.deepEqual([r.match, r.results[0].slug], ['any', 'qs-three.html']); // two of the three words
  assert.deepEqual([(await search('zebra forecast')).match, (await search('quokka')).total], ['all', 0]); // one word: nothing to relax
  assert.deepEqual((await search('zebra forecast wombats', '&match=all')).results, []); // asked for every word
  assert.equal((await search('forecast wombats', '&match=any')).total, 3);
  assert.deepEqual(slugs((await search('zebra forecast -draft wombats')).results).sort(), ['qs-three.html', 'qs-two.html']); // still without what's left out
  assert.equal((await req('GET', '/api/search?q=zebra&match=some'))[0], 400);

  r = await search('zebrra forcast');
  assert.deepEqual(r.expanded, [{ word: 'zebrra', matched: ['zebra'] }, { word: 'forcast', matched: ['forecast'] }]);
  assert.deepEqual((await search('zebra')).expanded, []);
});

test('search: so many a minute from one address or one user, then a 429 that says how long to wait', async () => {
  await put('limited.html', '<title>Limited</title><p>quokka</p>');
  const limiter = searchLimiter(store), started = limiter.now();
  limiter.now = () => started; // no time passes, so none of the count comes back while the test runs
  // The test's requests come from this machine, as a reverse proxy's do, so the address is the one it passes on.
  const from = async (address, n) => {
    const answers = [];
    for (; n > 0; n -= 25) answers.push(...await Promise.all(Array.from({ length: Math.min(n, 25) }, () => fetch(`${base}/api/search?q=quokka`, { headers: { 'X-Forwarded-For': address } }))));
    return answers;
  };
  assert.deepEqual([...new Set((await from('203.0.113.7', SEARCH_RATE.anonymous)).map((r) => r.status))], [200]);
  const [refused] = await from('203.0.113.7', 1);
  const wait = Number(refused.headers.get('retry-after'));
  assert.deepEqual([refused.status, wait >= 1 && wait <= 60, refused.headers.get('access-control-allow-origin')], [429, true, '*']);
  assert.deepEqual(await refused.json(), { error: `too many searches: try again in ${wait} second${wait === 1 ? '' : 's'}`, retry_after: wait });
  // What the client put first is not taken ahead of the address the proxy added after it.
  assert.equal((await fetch(`${base}/api/search?q=quokka`, { headers: { 'X-Forwarded-For': '198.51.100.99, 203.0.113.7' } })).status, 429);
  // Another address has its own count, and so does a signed-in user, wherever they call from.
  assert.equal((await from('203.0.113.8', 1))[0].status, 200);
  const signedIn = () => fetch(`${base}/api/search?q=quokka`, { headers: { 'X-Forwarded-For': '203.0.113.7', Authorization: `Bearer ${admin}` } });
  assert.equal((await signedIn()).status, 200);
  // Other routes are not counted with it.
  assert.equal((await fetch(`${base}/api/artifacts?q=quokka`, { headers: { 'X-Forwarded-For': '203.0.113.7' } })).status, 200);
  // The count comes back with time: one search every fifth of a second at 300 a minute.
  limiter.now = () => started + 60 / SEARCH_RATE.anonymous;
  assert.deepEqual((await from('203.0.113.7', 2)).map((r) => r.status).sort(), [200, 429]);
});

test('search: with track-searches on, what was searched for and what found nothing, by day and never by who', async () => {
  await put('rota.html', '<title>Holiday rota</title><p>who is away in August</p>');
  const log = searchLog(store);
  let t = log.now();
  log.now = () => t;
  const search = (q, opts) => req('GET', `/api/search?q=${encodeURIComponent(q)}`, opts);
  const stats = async () => (await req('GET', '/api/stats/usage', { token: admin }))[1].searches;
  const counted = (list) => list.map((r) => `${r.query}: ${r.searches} (${r.empty} empty)`);

  // Off unless turned on: nothing is kept.
  await search('rota');
  t += 60;
  let s = await stats();
  assert.deepEqual([s.track_searches, s.totals, s.top, s.empty], [false, { searches: 0, empty: 0, queries: 0 }, [], []]);
  store.setTrackSearches('on');

  // Typed a letter at a time, as the ⌘K box sends it: one search, the one it ended on.
  for (const q of ['h', 'ho', 'hol', 'holi', 'holid', 'holida', 'Holiday']) await search(q);
  await search('expenses  policy'); // a different search settles the last, and finds nothing
  t += 60;
  await search('Expenses Policy', { token: admin }); // the same one from someone else, signed in
  await req('GET', '/api/search?q=expenses+policy&offset=20', { token: admin }); // reading on isn't another search
  t += 60;
  s = await stats(); // reading the stats counts the searches that have settled
  assert.equal(s.track_searches, true);
  assert.deepEqual(s.totals, { searches: 3, empty: 2, queries: 2 });
  assert.deepEqual(counted(s.top), ['expenses policy: 2 (2 empty)', 'holiday: 1 (0 empty)']);
  assert.deepEqual(counted(s.empty), ['expenses policy: 2 (2 empty)']);
  // Kept by day and query alone: no user, address or time.
  assert.deepEqual(Object.keys(store.one('SELECT * FROM search_queries_daily LIMIT 1')).sort(), ['day', 'empty', 'query', 'searches']);

  // Admins only, and on the Stats page; the Account page says searches are counted.
  assert.equal((await req('GET', '/api/stats/usage'))[0], 401);
  const page = (await req('GET', '/stats/usage', { token: admin }))[1];
  assert.match(page, /Most searched/);
  assert.match(page, /Searches that found nothing[\s\S]*expenses policy/);
  const account = (trackSearches) => accountPage({ user: { name: 'pal', is_admin: 0 }, sso: {}, server: base, trackSearches });
  assert.match(account(true), /counts what is searched for/);
  assert.doesNotMatch(account(false), /counts what is searched for/);

  // Turned off, nothing more is counted; what was kept stays until it is 90 days old.
  store.setTrackSearches('off');
  await search('quarterly numbers');
  t += 60;
  assert.deepEqual((await stats()).totals, { searches: 3, empty: 2, queries: 2 });
  store.setTrackSearches('on');
  store.recordSearch({ query: 'long ago', empty: true, at: noonDaysAgo(100) });
  assert.equal(store.searchStats({ days: null }).totals.searches, 4);
  store.lastPrune = 0;
  await search('rota'); // the hourly tidy-up runs with a request
  assert.deepEqual(counted(store.searchStats({ days: null }).empty), ['expenses policy: 2 (2 empty)']);
});

test('search: a page of results at a time with the total, by owner and team, and longer excerpts', async () => {
  const carol = (await req('POST', '/api/users', { body: '{"name":"carol-search"}', token: admin }))[1].token;
  for (let i = 0; i < 5; i++) await put(`pg-${i}.html`, `<title>Paging ${i}</title><p>okapi number ${i}</p>`, i < 2 ? carol : admin);
  const search = async (qs) => (await req('GET', `/api/search?q=okapi&sort=title&${qs}`))[1];
  let r = await search('limit=2');
  assert.deepEqual([r.count, r.total, r.offset, slugs(r.results)], [2, 5, 0, ['pg-0.html', 'pg-1.html']]);
  r = await search('limit=2&offset=4');
  assert.deepEqual([r.count, r.total, r.offset, slugs(r.results)], [1, 5, 4, ['pg-4.html']]);
  assert.deepEqual([(await search('offset=9')).count, (await search('limit=0')).total], [0, 5]);
  assert.equal((await req('GET', '/api/search?q=okapi&offset=-1'))[0], 400);
  assert.equal((await req('GET', '/api/search?q=okapi&offset=9007199254740992'))[0], 400);
  assert.deepEqual(slugs((await search('owner=carol-search')).results), ['pg-0.html', 'pg-1.html']);
  assert.equal((await search('owner=nobody-here')).total, 0);
  await req('POST', '/api/teams', { body: '{"name":"okapi-keepers"}', token: admin });
  await req('PUT', '/api/teams/okapi-keepers/members/carol-search', { token: admin });
  await put('pg-team.html', '<title>Team paging</title><p>okapi kept by the team</p>', carol, '?team=okapi-keepers&visibility=team');
  assert.equal((await search('team=okapi-keepers')).total, 0); // not theirs to read
  assert.deepEqual(slugs((await req('GET', '/api/search?q=okapi&team=okapi-keepers', { token: carol }))[1].results), ['pg-team.html']);

  const filler = (n) => Array.from({ length: n }, (_, i) => `filler${i}`).join(' ');
  await put('passages.md', `# Passages\n\nThe narwhal opens the page. ${filler(120)}\n\nMuch later the narwhal dives. ${filler(120)}\n\nAt the end, a narwhal again.`);
  r = (await req('GET', '/api/search?q=narwhal&excerpts=2'))[1].results[0];
  assert.equal(r.excerpts.length, 2);
  assert.match(r.excerpts[0], /The \[narwhal\] opens the page/);
  assert.ok(r.excerpts[0].split(/\s+/).length > 30, 'a passage, not a snippet');
  assert.equal((await req('GET', '/api/search?q=narwhal&excerpts=9'))[1].results[0].excerpts.length, 3); // at most five, and only where it matches
  assert.equal((await req('GET', '/api/search?q=narwhal'))[1].results[0].excerpts, undefined); // only when asked for
});

test('pages with the words as typed rank before pages found through another form or a typo', async () => {
  await put('a.html', '<title>One</title><p>study study study study study</p>'); // another form of "studies"
  await put('b.html', '<title>Two</title><p>two studies, among many other words that make this page longer than the first</p>');
  assert.deepEqual(slugs((await req('GET', '/api/artifacts?q=studies'))[1]), ['b.html', 'a.html']);
  await put('c.html', '<title>Three</title><p>graph graph graph graph graph</p>'); // "graph" is close to "grape"
  await put('d.html', '<title>Four</title><p>a grape</p>');
  assert.deepEqual(slugs((await req('GET', '/api/artifacts?q=grape'))[1]), ['d.html']); // a word some page has isn't a typo of another
  assert.deepEqual(slugs((await req('GET', '/api/artifacts?q=grahp'))[1]).sort(), ['c.html', 'd.html']); // a word no page has may be, of either
});

test('a typo is guessed only for a longer word that finds nothing as typed', async () => {
  await put('so.html', '<title>Notes</title><p>so it goes, and so on</p>');
  await put('sso.html', '<title>Access</title><p>sso through the identity provider</p>');
  await put('blocker.html', '<title>Review</title><p>one blocker left</p>');
  await put('docker.html', '<title>Containers</title><p>the docker image and how it is built</p>');
  const found = async (q) => slugs((await req('GET', `/api/search?q=${encodeURIComponent(q)}`))[1].results);
  assert.deepEqual(await found('sso'), ['sso.html']); // not "so"
  assert.deepEqual(await found('docker'), ['docker.html']); // a word pages have: not "blocker"
  assert.deepEqual(await found('dock'), ['docker.html']); // the start of one, still being typed
  assert.deepEqual(await found('dokcer'), ['docker.html']); // a word no page has or starts with
  const [, r] = await req('GET', '/api/search?q=dokcer');
  assert.deepEqual(r.expanded, [{ word: 'dokcer', matched: ['docker'] }]);
});

test('words run together or apart find each other', async () => {
  await put('one.html', '<title>Alpha</title><p>take a backup every night</p>');
  await put('two.html', '<title>Beta</title><p>remember to back up the disk; the rate limit is generous</p>');
  await put('three.html', '<title>Gamma</title><p>the back door stays shut, and prices went up</p>');
  const search = async (q) => (await req('GET', `/api/search?q=${encodeURIComponent(q)}`))[1];
  let r = await search('backup');
  assert.deepEqual(slugs(r.results), ['one.html', 'two.html']); // as typed first, then the two words together
  assert.equal(r.results[1].snippet.includes('[back] [up]'), true);
  assert.deepEqual(r.expanded, [{ word: 'backup', matched: ['back up'] }]);
  r = await search('back up');
  assert.deepEqual(slugs(r.results), ['two.html', 'three.html', 'one.html']); // both words, close together; both, apart; the one word
  r = await search('ratelimit');
  assert.deepEqual(slugs(r.results), ['two.html']);
  assert.match(r.results[0].snippet, /\[rate\] \[limit\]/);
  assert.deepEqual(slugs((await search('"backup"')).results), ['one.html']); // quoted: as typed only
});

test('a word far into a long page is found', async () => {
  await put('long.html', `<title>Long</title><p>${'lorem ipsum dolor sit amet '.repeat(4000)} zanzibar is here</p>`); // about 108,000 characters
  assert.deepEqual(slugs((await req('GET', '/api/search?q=zanzibar'))[1].results), ['long.html']);
});

test('a search does not insist on words like "how" and "the" when it has others', async () => {
  await put('install.html', '<title>Install and run</title><p>npm does it in one line</p>');
  await put('howto.html', '<title>Recipes</title><p>how to boil an egg, how to do it well, and what to install first</p>');
  const search = async (q) => (await req('GET', `/api/search?q=${encodeURIComponent(q)}`))[1];
  let r = await search('how do I install');
  assert.deepEqual([r.total, r.match, slugs(r.results)], [2, 'all', ['install.html', 'howto.html']]); // found without "how", "do" or "I"; the title has the word
  assert.equal(r.results[1].snippet.includes('[how]'), false); // and only what was looked for is marked
  r = await search('to do');
  assert.deepEqual(slugs(r.results), ['howto.html']); // nothing else to look for: these are the search
  assert.match(r.results[0].snippet, /\[to\] \[do\]/);
  assert.deepEqual(slugs((await search('"how to" install')).results), ['howto.html']); // quoted, they count
  assert.deepEqual(slugs((await search('install -how')).results), ['install.html']); // and left out, they are
});

test('pages with every word whole, then with the words close together, come first', async () => {
  await put('far.html', '<title>Far</title><p>the rate was high. ' + 'filler words go here. '.repeat(20) + 'a limit applies. a limit, a limit, a limit.</p>');
  await put('near.html', '<title>Near</title><p>' + 'filler words go here. '.repeat(20) + 'the rate limit is strict</p>');
  await put('longer.html', '<title>Longer</title><p>rates and limitations, rates and limitations, rates and limitations</p>');
  assert.deepEqual(slugs((await req('GET', '/api/search?q=rate+limit'))[1].results), ['near.html', 'far.html', 'longer.html']);
  assert.deepEqual(slugs((await req('GET', '/api/search?q=rate+limit&sort=title'))[1].results), ['far.html', 'longer.html', 'near.html']); // a chosen order is kept
});

test('every card on a page of the home page has its snippet, and a one-letter search none', async () => {
  const { PAGE_SIZE } = await import('../src/config.js');
  for (let i = 0; i < PAGE_SIZE + 2; i++) await put(`p${i}.html`, `<title>Page ${i}</title><p>common words</p>`);
  for (const [page, n] of [[1, PAGE_SIZE], [2, 2]]) {
    const [, frag] = await req('GET', `/?q=common&fragment=1&page=${page}`);
    assert.equal((frag.match(/<article /g) || []).length, n);
    assert.equal((frag.match(/<mark>common<\/mark>/g) || []).length, n);
  }
  assert.ok((await req('GET', '/api/search?q=common&limit=60'))[1].results.every((r) => r.snippet)); // the API: all of them
  assert.ok((await req('GET', '/api/search?q=c'))[1].results.every((r) => r.snippet === null));
});

test('an older search index is rebuilt on startup, keeping every page findable', { skip: sqliteOnly }, async () => {
  await put('old.html', '<title>Lighthouse keeper</title><p>fog horn</p>');
  // Put back the 0.3.0 layout (title, body) and its version marker, as an old database has.
  store.db.exec("DROP TABLE artifacts_vocab; DROP TABLE artifacts_fts; CREATE VIRTUAL TABLE artifacts_fts USING fts5(title, body);"
    + " CREATE VIRTUAL TABLE artifacts_vocab USING fts5vocab(artifacts_fts, 'row'); DELETE FROM meta WHERE key = 'search_index'");
  store.close();
  store = db.open();
  server.close();
  server = makeServer(store);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
  assert.deepEqual(slugs((await req('GET', '/api/artifacts?q=lighthouse'))[1]), ['old.html']);
  assert.deepEqual(slugs((await req('GET', '/api/artifacts?q=horn'))[1]), ['old.html']);
  assert.equal(store.setting('search_index'), '3');
});

test('site header, title and search box', async () => {
  const [, page] = await req('GET', '/');
  assert.match(page, /<title>HTML Server<\/title>/);
  assert.match(page, /<header class="topbar nav">[^]*<a class="brand" href="\/\?home=1" target="_top">HTML Server<\/a>/);
  assert.match(page, /<a href="\/gallery" target="_top">Gallery<\/a>/);
  assert.match(page, /data-quick-search aria-label="Search all artifacts ⌘K"/);
  assert.match(page, /<h1 id="first-page">Publish your first page<\/h1>/);
  assert.match(page, /href="\/gallery">Browse gallery /);
  assert.match(page, /<a href="\/docs\/mcp">Connect an agent<\/a><a href="\/docs\/api">Use the API<\/a>/);
  assert.match(page, /From the gallery/);
  assert.doesNotMatch(page, /data-strip="(?:recent|popular)"/);
  assert.match(page, /data-first-upload/);
  assert.doesNotMatch(page, /id="q"/);
  assert.match((await req('GET', '/?q=none'))[1], /placeholder="Filter this view"/);
  assert.doesNotMatch(page, /typos are fine/);
  assert.match((await req('GET', '/docs'))[1], /<a href="\/docs" target="_top" class="on"/);
});

test('landing windows follow public creation order and the Stats ranking without recording preview visits', async () => {
  await put('earlier.html', '<title>First</title>');
  const landing = async () => (await req('GET', '/?home=1', { token: admin }))[1];
  assert.match(await landing(), /data-strip="recent"[^]*data-strip="gallery"/);
  await put('work/later.md', '# Second');
  await put('earlier.html', '<title>Changed</title>');
  await put('private.md', '# Not for the public site', admin, '?visibility=private');
  await put('removed.html', '<title>Discard</title>');
  await req('GET', '/pages/removed.html');
  await req('DELETE', '/api/artifacts/removed.html', { token: admin });
  for (const ua of ['reader one', 'reader two']) {
    await req('GET', '/pages/earlier.html', { ua });
    await req('GET', '/pages/private.md', { ua, token: admin });
  }
  await req('GET', '/work/later.md');
  const home = await landing();
  assert.match(home, /Publish your next page/);
  assert.doesNotMatch(home, /private\.md|removed\.html|data-strip="gallery"/);
  const urls = (strip) => [...home.split(`data-strip="${strip}"`)[1].split('</section>')[0].matchAll(/data-url="([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(urls('recent'), ['/work/later.md', '/pages/earlier.html']);
  assert.deepEqual(urls('popular'), store.stats(null).popular.pages.map((p) => p.url));
  assert.equal(urls('popular')[0], '/pages/earlier.html');
  const before = store.stats(null).totals.views;
  for (const [, url] of home.matchAll(/<iframe src="([^"]+)"/g)) {
    assert.match(url, /\?preview=1$/);
    assert.equal((await req('GET', url))[0], 200);
  }
  assert.equal(store.stats(null).totals.views, before);
  const library = (await req('GET', '/'))[1];
  assert.match(library, /id="results"/);
  assert.doesNotMatch(library, /data-strip=/);
});

test('/gallery: the bundled example pages, filterable and searchable', async () => {
  const [s, page] = await req('GET', '/gallery');
  assert.equal(s, 200);
  assert.match(page, /<title>Gallery · HTML Server<\/title>/);
  assert.equal(page.match(/<article class="card[^"]*"/g).length, examples().length);
  assert.match(page, /Machine learning <span>2<\/span>/);
  assert.match(page, /href="\/gallery\/kmeans-step-through.html\?raw=1"/);
  assert.match(page, /data-base="\/gallery"/);
  const [, ml] = await req('GET', '/gallery?category=machine-learning');
  assert.equal(ml.match(/<article class="card[^"]*"/g).length, 2);
  const [, frag] = await req('GET', '/gallery?q=kmeans&fragment=1');
  assert.equal(frag.match(/<article class="card[^"]*"/g).length, 1);
  assert.doesNotMatch(frag, /<html/);

  const [s2, ex, h] = await req('GET', '/gallery/kmeans-step-through.html');
  assert.equal(s2, 200);
  assert.match(ex, /k-means/);
  assert.match(h.get('content-security-policy'), /sandbox/);
  assert.equal((await req('GET', '/gallery/nope.html'))[0], 404);
  assert.equal((await req('GET', '/gallery/..%2Fpackage.json'))[0], 404);
  // The welcome screen can preview examples. The Artifacts library only searches uploads.
  const [, uploads] = await req('GET', '/?q=kmeans&fragment=1');
  assert.match(uploads, /data-count="0 matches"/);
  assert.doesNotMatch(uploads, /kmeans-step-through/);
  assert.equal((await put('gallery', '<p>x</p>'))[0], 400); // reserved
});

test('card previews load the page without counting a view or drawing extras', async () => {
  const long = '<title>Long</title><h2>A</h2><h2>B</h2><h2>C</h2>';
  const [, original] = await put('long.html', long);
  await put('long.html', long + '<p>v2</p>');
  const [, listing] = await req('GET', '/');
  assert.ok(listing.includes(`<iframe src="/pages/long.html?preview=1&amp;v=2&amp;created=${original.created_at}" loading="lazy"`));
  const [, prev, h] = await req('GET', '/pages/long.html?preview=1&v=1');
  assert.doesNotMatch(prev, /data-artifact-toc-script|data-artifact-version-badge/);
  assert.equal(h.get('content-security-policy'), 'sandbox allow-scripts');
  // Scripts alone, whatever the server allows pages: a page in a list can't move the list's tab, open windows or alert.
  const open = makeServer(store, { sandboxAllow: ['allow-top-navigation'] });
  await new Promise((r) => open.listen(0, '127.0.0.1', r));
  const at = `http://127.0.0.1:${open.address().port}/pages/long.html`;
  assert.match((await fetch(`${at}?raw=1`)).headers.get('content-security-policy'), /allow-top-navigation/);
  assert.equal((await fetch(`${at}?preview=1`)).headers.get('content-security-policy'), 'sandbox allow-scripts');
  await new Promise((r) => open.close(r));
  assert.equal((await req('GET', '/api/artifacts/long.html/views', { token: admin }))[1].views, 0);
  assert.doesNotMatch((await req('GET', '/gallery/kmeans-step-through.html?preview=1'))[1], /data-artifact-toc-script/);
});

test('an old version carries a badge linking to the current version and history', async () => {
  const [, a] = await put('memo.html', '<p>one</p>');
  await put('memo.html', '<p>two</p>');
  const [, old] = await req('GET', '/pages/memo?v=1');
  assert.match(old, /data-artifact-version-badge data-n="1" data-latest="2" data-current="\/pages\/memo.html" data-history="\/history\/memo.html"/);
  assert.doesNotMatch((await req('GET', '/pages/memo'))[1], /data-artifact-version-badge/); // current: no badge
  assert.doesNotMatch((await req('GET', '/pages/memo?v=2'))[1], /data-artifact-version-badge/);
  const [, shared] = await req('GET', `${a.share_url}?v=1`);
  assert.match(shared, /data-artifact-version-badge data-n="1" data-latest="2" data-current="\/v\/[\w-]+"/);
  assert.doesNotMatch(shared, /data-history/); // share links may be private: no history link
});

test('footer and docs link to the GitHub release that is running, not the repository; uploaded pages get neither', async () => {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  const release = `https://github.com/lawwu/html-server/releases/tag/v${pkg.version}`;
  for (const path of ['/', '/gallery', '/api', '/review/x']) {
    const [, page] = await req('GET', path);
    assert.match(page, new RegExp(`<footer class="site-foot"><a href="${release}">HTML Server v${pkg.version.replace(/\./g, '\\.')}</a>`), path);
    assert.doesNotMatch(page, /Source on GitHub/, path);
    assert.match(page, /· <a href="\/docs">Docs<\/a><\/footer>/, path);
  }
  const [, docs] = await req('GET', '/docs');
  assert.match(docs, new RegExp(`<a href="${release}">HTML Server v`));
  assert.match(docs, /npm install -g http:\/\/[^/\s]+\/api\/cli\/html-server\.tgz/); // from this server, the version it runs
  await put('mine.html', '<p>my page</p>');
  assert.doesNotMatch((await req('GET', '/pages/mine'))[1], /site-foot|github\.com/);
  assert.doesNotMatch((await req('GET', '/gallery/kmeans-step-through.html'))[1], /site-foot/);
});

test('cards put the category chip beside the title', async () => {
  await put('c.html', '<title>Chart</title><meta name="category" content="data-viz">');
  assert.match((await req('GET', '/'))[1],
    /<div class="head"><h2><a href="\/pages\/c.html\?bar=1">Chart<\/a><\/h2>\s*<span class="tags"><a class="tag" data-category="data-viz" href="\/\?category=data-viz">Data visualization<\/a><\/span><\/div>/);
});

test('graph: pages and the links between them, visibility-aware, local or global', async () => {
  await put('a.html', '<title>A</title><a href="/pages/b.html">b</a> <a href="c">c</a> <a href="missing.html">x</a>');
  await put('b.html', '<title>B</title><a href="a.html">back to a</a>');
  await put('c.html', '<title>C</title><a href="/d">d</a>');
  await put('d.html', '<title>D</title>');
  await put('secret.html', '<title>S</title>', admin, '?visibility=private');
  await put('e.html', '<title>E</title><a href="/pages/secret">s</a>');

  const [, g] = await req('GET', '/api/graph');
  const name = (id) => g.nodes.find((n) => n.id === id).slug;
  const edges = g.edges.map((e) => `${name(e.source)}>${name(e.target)}`).sort();
  assert.deepEqual(edges, ['a.html>b.html', 'a.html>c.html', 'b.html>a.html', 'c.html>d.html']); // missing + private left out
  assert.ok(!g.nodes.some((n) => n.slug === 'secret.html'));
  const a = g.nodes.find((n) => n.slug === 'a.html');
  assert.deepEqual([a.links_in, a.links_out, a.url], [1, 2, '/pages/a.html']);
  assert.equal((await req('GET', '/api/graph', { token: admin }))[1].edges.length, 5); // the owner sees the private link

  const [, local] = await req('GET', '/api/graph?page=c');
  assert.deepEqual(local.nodes.map((n) => n.slug).sort(), ['a.html', 'c.html', 'd.html']); // one hop, either direction
  const [, wider] = await req('GET', '/api/graph?page=c&depth=2');
  assert.ok(wider.nodes.some((n) => n.slug === 'b.html'));
  assert.equal((await req('GET', '/api/graph?page=c&depth=9'))[0], 400);

  // Links follow the latest version.
  await put('c.html', '<title>C</title><p>no links now</p>');
  assert.equal((await req('GET', '/api/graph?page=c'))[1].nodes.length, 2); // only a links to c

  // The graph page is gone (0.28.0); the data, and the small graph beside a page, stay.
  assert.equal((await req('GET', '/graph?page=a'))[0], 404);
  assert.doesNotMatch((await req('GET', '/history/a'))[1], /href="\/graph/);
  assert.equal((await put('graph', '<p>x</p>'))[0], 400); // reserved
});

test('links are backfilled once for databases from before the links table', async () => {
  await put('x.html', '<a href="y.html">y</a>');
  await put('y.html', '<p>y</p>');
  await put('Z.md', '# Z\n\n[[y]]'); // a note: read as Markdown, by its name
  store.db.exec("DELETE FROM links; DELETE FROM link_targets; DELETE FROM meta WHERE key LIKE 'links_%'");
  store.close();
  store = db.open();
  server.close();
  server = makeServer(store);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
  assert.deepEqual(await graphEdges(), ['Z.md>y.html', 'x.html>y.html']);
});

test('search highlights matched words in titles and snippets, typos included', async () => {
  await put('fam.html', '<title>[Draft] Family budget</title><p>monthly budget review</p>');
  const [, hits] = await req('GET', '/api/artifacts?q=budgt');
  assert.equal(hits[0].title_highlight, '[Draft] Family [budget]'); // the API: [brackets]
  assert.match(hits[0].snippet, /monthly \[budget\] review/);
  const [, frag] = await req('GET', '/?q=budgt&fragment=1');
  assert.match(frag, /<h2><a href="\/pages\/fam.html\?bar=1">\[Draft\] Family <mark>budget<\/mark><\/a><\/h2>/); // literal [Draft] stays text
  assert.match(frag, /monthly <mark>budget<\/mark> review/);
  assert.equal((await req('GET', '/api/artifacts'))[1][0].title_highlight, undefined); // not searching: no highlight fields
});

test('featured pages: only admins can pin and unpin, including pages owned by others', async () => {
  const bob = (await req('POST', '/api/users', { body: '{"name":"bob"}', token: admin }))[1].token;
  await put('one.html', '<title>One</title>');
  await put('two.html', '<title>Two</title>');
  await put('bobs.html', '<title>Bob page</title>', bob);
  await put('three.html', '<title>Three</title>');

  const pin = '/api/artifacts/bobs.html/pin';
  for (const [token, canFeature, canMove] of [[undefined, false, false], [bob, false, true], [admin, true, false]]) {
    const [, page] = await req('GET', '/api/artifacts/bobs.html?summary=1', { token });
    assert.deepEqual([page.can_feature, page.can_move], [canFeature, canMove]);
  }
  assert.equal((await req('POST', pin))[0], 401);
  assert.equal((await req('POST', pin, { token: bob }))[0], 403); // even the owner
  assert.equal((await req('POST', '/api/artifacts/one.html/pin', { token: bob }))[0], 403);
  assert.equal((await req('GET', '/api/artifacts/bobs.html'))[1].pinned, false);
  assert.equal((await req('POST', pin, { token: admin }))[1].pinned, true);
  await req('POST', '/api/artifacts/one.html/pin', { token: admin }); // pinned second
  assert.equal((await req('DELETE', pin))[0], 401);
  assert.equal((await req('DELETE', pin, { token: bob }))[0], 403);
  const list = (await req('GET', '/api/artifacts'))[1];
  assert.deepEqual(slugs(list).slice(0, 2), ['bobs.html', 'one.html']); // pinned first, in pin order
  assert.deepEqual(list.slice(0, 3).map((a) => a.pinned), [true, true, false]);

  const [, page] = await req('GET', '/');
  // One grid, its section titles inside it, so live search can reorder cards without moving them.
  assert.match(page, /<div class="cards"[^>]*><h2 class="section-title" data-section="featured">.*Featured<\/h2>.*bobs\.html.*one\.html.*<h2 class="section-title" data-section="all">All artifacts<\/h2>.*three\.html/s);
  assert.match(page, /<article class="card pinned" data-slug="one.html">/);
  assert.doesNotMatch((await req('GET', '/?q=three&fragment=1'))[1], /Featured/); // searching: one ranked list

  assert.equal((await req('DELETE', pin, { token: admin }))[1].pinned, false);
  const after = (await req('GET', '/api/artifacts'))[1];
  assert.deepEqual(slugs(after.filter((a) => a.pinned)), ['one.html']);
  assert.deepEqual(after.find((a) => a.slug === 'bobs.html'), { ...list[0], pinned: false });

  await put('private.html', '<title>Private</title>', bob, '?visibility=private');
  for (const method of ['POST', 'DELETE']) {
    assert.equal((await req(method, '/api/artifacts/private.html/pin', { token: admin }))[0], 404);
  }
});

test('tags: categories become tags; tag many pages at once; filter by tag', async () => {
  const bob = (await req('POST', '/api/users', { body: '{"name":"bob"}', token: admin }))[1].token;
  await put('a.html', '<title>A</title><meta name="category" content="data-viz">');
  await put('b.html', '<title>B</title>');
  await put('c.html', '<title>C</title>', bob);
  assert.deepEqual((await req('GET', '/api/artifacts/a.html'))[1].tags, ['data-viz']); // from the meta tag

  const [s, r] = await req('POST', '/api/tags', { token: admin,
    body: JSON.stringify({ pages: ['a.html', 'b.html', 'c.html', 'nope', 'b'], add: ['Trip Plans', 'q4'] }) });
  assert.equal(normalizeTag('plugin/Emitter'), 'plugin-emitter'); // Quartz nested tags
  assert.equal(s, 200);
  assert.deepEqual(r.results, [
    { slug: 'a.html', tags: ['data-viz', 'q4', 'trip-plans'] }, // normalized: "Trip Plans" → trip-plans
    { slug: 'b.html', tags: ['q4', 'trip-plans'] },
    { slug: 'c.html', error: "'c.html' belongs to bob" }, // checked page by page
    { slug: 'nope', error: 'no such artifact' },
    { slug: 'b', error: "no page is named 'b'; did you mean 'b.html'?" }, // a write: by exact name
  ]);
  assert.deepEqual(slugs((await req('GET', '/api/artifacts?category=trip-plans'))[1]).sort(), ['a.html', 'b.html']);
  assert.deepEqual((await req('GET', '/api/tags'))[1].find((t) => t.tag === 'q4'), { tag: 'q4', count: 2 });

  await req('POST', '/api/tags', { token: admin, body: JSON.stringify({ pages: ['a.html'], remove: ['q4', 'data-viz'] }) });
  assert.deepEqual((await req('GET', '/api/artifacts/a.html'))[1].tags, ['trip-plans']);
  await put('a.html', '<title>A</title><meta name="category" content="data-viz"><p>v2</p>'); // same category: not re-added
  assert.deepEqual((await req('GET', '/api/artifacts/a.html'))[1].tags, ['trip-plans']);

  assert.equal((await req('POST', '/api/tags', { token: admin, body: '{"pages":["a.html"],"add":["!!"]}' }))[0], 400);
  assert.equal((await req('POST', '/api/tags', { body: '{"pages":["a.html"],"add":["x"]}' }))[0], 401);
  store.setEditing('open');
  assert.equal((await req('POST', '/api/tags', { token: bob, body: '{"pages":["b.html"],"add":["seen"]}' }))[1].results[0].tags.includes('seen'), true);

  const [, home] = await req('GET', '/');
  assert.match(home, /<button type="button" id="select"/);
  assert.match(home, /<button type="button" id="upload" class="select-btn"[^>]*><svg[^]*?<\/svg>Upload<\/button>/); // public/upload.js
  assert.match(home, /<div class="user-menu" data-user-menu>[\s\S]*data-sign-out>Sign out<\/button><\/li>\s*<\/ul><\/div><\/div><\/div><\/header>/); // the top bar's last: the menu, opened by the page's script
  assert.match(home, /<input type="checkbox" value="b.html"/);
  assert.match(home, /data-category="trip-plans"/); // tag chips in the filter bar
});

test('existing categories become tags once, on startup', async () => {
  await put('old.html', '<title>Old</title><meta name="category" content="architecture">');
  store.db.exec("DELETE FROM tags; DELETE FROM meta WHERE key = 'tags_index'");
  store.close();
  store = db.open();
  server.close();
  server = makeServer(store);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
  assert.deepEqual((await req('GET', '/api/artifacts/old.html'))[1].tags, ['architecture']);
});

test('stats: totals and series over the pages you can see', async () => {
  const bob = (await req('POST', '/api/users', { body: '{"name":"bob"}', token: admin }))[1].token;
  await put('a.html', '<title>Alpha</title><meta name="category" content="data-viz">');
  await put('a.html', '<title>Alpha</title><meta name="category" content="data-viz"><p>v2</p>', admin);
  await put('b.html', '<title>Beta</title>', bob);
  await put('hidden.html', '<title>Hidden</title>', admin, '?visibility=private');
  await req('GET', '/pages/a.html');
  await req('GET', '/pages/a.html', { ua: 'Mozilla/5.0 other' });
  await req('GET', '/pages/b.html');

  const [, s] = await req('GET', '/api/stats');
  assert.deepEqual(
    [s.totals.pages, s.totals.versions, s.totals.views, s.totals.views_recent, s.totals.tags, s.totals.authors],
    [2, 3, 3, 3, 1, 2]); // the private page is left out
  assert.equal(s.views_by_day.length, 30);
  assert.equal(s.views_by_day.at(-1).views, 3); // today, filled series
  assert.equal(s.uploads_by_week.length, 12);
  assert.equal(s.uploads_by_week.at(-1).versions, 3);
  assert.deepEqual(s.most_viewed.map((p) => [p.slug, p.views]), [['a.html', 2], ['b.html', 1]]); // all time, as before
  assert.equal(s.popular.weeks, 2);
  assert.deepEqual(s.popular.pages.map((p) => [p.slug, p.visits, p.views]), [['a.html', 2, 2], ['b.html', 1, 1]]);
  assert.deepEqual(s.most_edited.map((p) => [p.slug, p.versions]), [['a.html', 2]]);
  assert.deepEqual(s.recent[0].slug, 'b.html');
  assert.equal((await req('GET', '/api/stats', { token: admin }))[1].totals.pages, 3); // the owner counts it

  const [code, page] = await req('GET', '/stats');
  assert.equal(code, 200);
  assert.match(page, /<title>Stats · HTML Server<\/title>/);
  assert.match(page, /<span class="ht-label">Pages<\/span><b>2<\/b>/); // public pages only for an anonymous visitor
  assert.match(page, /<svg class="spark"[^>]*aria-label="Views per day, last 30 days">/); // the headline's trend line
  assert.match(page, /<figcaption><span>Views per day<\/span><b>3 in 30 days<\/b><\/figcaption>/);
  assert.match(page, /<section id="usage"[^]*Admins<\/span>/); // the usage section, filled in for admins by stats.js
  assert.doesNotMatch(page, /API calls per day/); // never drawn into the public page
  assert.match(page, /<figure class="chart" id="popular"><figcaption><span>Popular<\/span><form class="period-picker" action="\/stats#popular" method="get">/);
  assert.match(page, /<option value="2" selected>Last 2 weeks<\/option>/);
  assert.match(page, /data-tip="Alpha: 2 visits, 2 views"/);
  assert.match(page, /<details class="tview"><summary>Show as table<\/summary>/); // every chart has a table view
  assert.equal((await put('stats', '<p>x</p>'))[0], 400); // reserved
});

test('API usage: each /api call recorded by kind of client, shown to admins only', async () => {
  const call = (path, headers = {}, method = 'GET') => fetch(`${base}${path}`, { method, headers });
  const usage = async () => (await req('GET', '/api/stats/usage', { token: admin }))[1];
  const before = (await usage()).totals;
  await call('/api/artifacts?q=secret-words', { 'x-html-server-client': 'mcp/search_pages' });
  await call('/api/artifacts/nope.html', { 'x-html-server-client': 'mcp/get_page' }); // 404, still counted
  await call('/api/artifacts', { 'x-html-server-client': 'cli/ls', authorization: `Bearer ${admin}` });
  await call('/api/search?q=x', { 'sec-fetch-site': 'same-origin' }); // a browser (the ⌘K box)
  await call('/api/tags'); // curl, a script
  await call('/api/tags', { 'x-html-server-client': 'mcp/<script>' }); // a label that isn't one: plain HTTP
  await call('/pages/nothing-here'); // not /api: not counted
  const u = await usage();
  const d = (k) => u.totals[k] - before[k];
  // http: the two plain calls, plus the first usage() reading itself (recorded once it has answered).
  assert.deepEqual([d('mcp'), d('cli'), d('browser'), d('http')], [2, 1, 1, 3]);
  assert.ok(u.mcp_tools.some((r) => r.name === 'get_page' && r.errors >= 1));
  assert.ok(u.cli_commands.some((r) => r.name === 'ls'));
  assert.ok(u.routes.some((r) => r.route === '/api/artifacts/<slug>' && r.method === 'GET')); // the pattern, not the page name
  assert.equal(u.series.length, 30);
  assert.equal(u.unit, 'day');
  assert.equal(u.retention_days, 90);
  const rows = store.all('SELECT * FROM api_calls');
  assert.ok(!JSON.stringify(rows).includes('secret-words')); // never the query string
  assert.ok(!JSON.stringify(rows).includes(admin)); // never the token
  assert.ok(rows.some((r) => r.client === 'cli' && r.user_id != null)); // who, when signed in

  assert.equal((await req('GET', '/api/stats/usage'))[0], 401); // admins only
  const bob = store.createUser('usage-bob');
  assert.equal((await req('GET', '/api/stats/usage', { token: bob }))[0], 403);
  assert.equal((await req('GET', '/api/stats/usage?days=0', { token: admin }))[0], 400);
  assert.equal((await req('GET', '/api/stats/usage?days=soon', { token: admin }))[0], 400);
  const year = (await req('GET', '/api/stats/usage?days=365', { token: admin }))[1];
  assert.equal(year.unit, 'week'); // longer periods group the bars
  assert.ok(year.series.length >= 52 && year.series.length <= 54);
  const frag = await (await call('/stats/usage', { authorization: `Bearer ${admin}` })).text();
  assert.match(frag, /API calls per day, by client/);
  assert.match(frag, /data-days="90" class="on"/); // the page opens on 90 days, the API on 30
  assert.equal((await req('GET', '/api/stats/usage', { token: admin }))[1].days, 30);
  assert.match(frag, /<nav class="range-picker"[^]*data-days="all">All time<\/a>/);
  assert.match(frag, /<ul class="legend-row"><li><i class="sw s1"><\/i>MCP<\/li>/); // more than one series: a legend
  assert.match(frag, /<code>GET \/api\/artifacts\/&lt;slug&gt;<\/code>/);
  assert.equal((await call('/stats/usage')).status, 401);

  // Past the retention period a request's details go, but it stays counted in the daily totals, for good.
  const old = noonDaysAgo(200);
  const insert = (at, status) => store.run('INSERT INTO api_calls (at, client, name, method, route, status, user_id) VALUES (?,?,?,?,?,?,?)',
    at, 'mcp', 'get_page', 'GET', '/api/old', status, 1);
  insert(old, 200); insert(old + 60, 404);
  const allBefore = (await req('GET', '/api/stats/usage?days=all', { token: admin }))[1];
  store.lastPrune = 0;
  store.recordApiCall({ client: 'http', method: 'GET', route: '/api/tags', status: 200 }); // triggers the hourly fold
  assert.equal(store.one("SELECT COUNT(*) AS n FROM api_calls WHERE route = '/api/old'").n, 0); // details gone
  assert.deepEqual({ ...store.one("SELECT calls, errors FROM api_calls_daily WHERE route = '/api/old'") }, { calls: 2, errors: 1 });
  insert(old + 120, 200); // another from that day, folded later: added to the same day's totals
  store.rollUpApiCalls(Date.now() / 1000 - 90 * 86400);
  assert.equal(store.one("SELECT calls FROM api_calls_daily WHERE route = '/api/old'").calls, 3);
  const all = (await req('GET', '/api/stats/usage?days=all', { token: admin }))[1];
  assert.equal(all.days, null);
  assert.equal(all.unit, 'week'); // 200 days back: weekly bars
  assert.equal(all.totals.mcp - allBefore.totals.mcp, 1); // the third old call; the first two were already counted
  assert.ok(all.mcp_tools.some((r) => r.name === 'get_page' && r.calls >= 3));
  assert.ok(all.routes.some((r) => r.route === '/api/old' && r.calls === 3 && r.errors === 1));
  assert.equal(all.series.reduce((n, p) => n + p.mcp + p.cli + p.browser + p.http, 0), all.totals.calls); // nothing counted twice
  const recent = (await req('GET', '/api/stats/usage?days=30', { token: admin }))[1];
  assert.ok(!recent.routes.some((r) => r.route === '/api/old')); // outside the last 30 days
});

test('People counts distinct pages uploaded by each author in the selected period', async () => {
  const editor = store.createUser('editor');
  const reader = store.createUser('reader');
  store.setEditing('open');
  await put('shared.md', '# Original');
  await put('shared.md', '# Revision', editor);
  await put('shared.md', '# Another revision', editor);
  await put('secret.md', '# Private title', editor, '?visibility=private');
  assert.equal((await put('secret.md', '# Rejected', reader))[0], 409);
  await put('older.md', '# Older', editor);
  store.run('UPDATE versions SET created_at = ? WHERE artifact_id = ?', noonDaysAgo(45), store.exact('older.md').id);

  const counts = async (days) => {
    const [, usage] = await req('GET', '/api/stats/usage?days=' + days, { token: admin });
    return Object.fromEntries(usage.people.map((p) => [p.name, p.pages_uploaded]));
  };
  assert.deepEqual(await counts(30), { admin: 1, editor: 2, reader: 0 });
  assert.deepEqual(await counts(90), { admin: 1, editor: 3, reader: 0 });
  const [, person] = await req('GET', '/api/stats/usage/people/editor?days=all', { token: admin });
  assert.equal(person.totals.pages_uploaded, 3);
  assert.doesNotMatch(JSON.stringify(person), /secret\.md|Private title/);
  store.createUser('idle');
  assert.equal(store.personActivity('idle').totals.pages_uploaded, 0);
});

test('People: who made API calls and, with track-people on, who viewed which pages; for admins only', async () => {
  const pal = store.createUser('people-pal');
  const palId = store.one("SELECT id FROM users WHERE name = 'people-pal'").id;
  const [, page] = await put('read-me.html', '<title>Read me</title><p>hello</p>');
  await put('pal-private.html', '<title>Pal private</title><p>mine</p>', pal, '?visibility=private');
  // Requests can share a timestamp. Check membership after each step instead of assuming a tie order.
  const viewers = () => store.all('SELECT viewer_id FROM views ORDER BY viewer_id IS NOT NULL, viewer_id').map((r) => r.viewer_id);

  // Off (the default): views stay anonymous, as before.
  assert.equal(store.trackPeople, false);
  await req('GET', '/read-me.html', { token: pal });
  assert.deepEqual(viewers(), [null]);
  assert.equal((await req('GET', '/api/stats/usage', { token: admin }))[1].track_people, false);

  store.setTrackPeople('on');
  await req('GET', '/read-me.html', { token: pal });
  await req('GET', '/pal-private.html', { token: pal });
  assert.deepEqual(viewers(), [null, palId, palId]);
  await req('GET', page.share_url, { token: pal }); // a share link knows who's signed in too
  assert.deepEqual(viewers(), [null, palId, palId, palId]);
  assert.equal((await req('GET', page.share_url, { token: 'ak_not-a-token' }))[0], 200); // and still opens with a bad token
  await req('GET', '/read-me.html'); // not signed in: anonymous, as ever
  await req('GET', '/read-me.html', { token: pal, ua: 'curl/8.7' }); // tools still aren't views
  assert.deepEqual(viewers(), [null, null, null, palId, palId, palId]);
  await fetch(`${base}/api/tags`, { headers: { authorization: `Bearer ${pal}`, 'x-html-server-client': 'cli/tags' } });

  const u = (await req('GET', '/api/stats/usage', { token: admin }))[1];
  assert.equal(u.track_people, true);
  const p = u.people.find((x) => x.name === 'people-pal');
  assert.deepEqual([p.views, p.pages, p.pages_uploaded, p.cli, p.admin], [3, 2, 1, 1, false]);
  assert.ok(p.calls >= 1 && p.last_seen > 0);
  assert.ok(u.people.some((x) => x.name === 'admin' && x.admin)); // the admin's own calls
  assert.ok(u.users_total >= 2);

  const [s, one] = await req('GET', '/api/stats/usage/people/people-pal', { token: admin });
  assert.equal(s, 200);
  assert.deepEqual(one.pages.map((x) => [x.title, x.views]), [['Read me', 2]]);
  assert.deepEqual(one.hidden, { pages: 1, views: 1 }); // their private page: counted, not named to the admin
  assert.ok(one.tools.some((t) => t.client === 'cli' && t.name === 'tags'));
  assert.equal((await req('GET', '/api/stats/usage/people/nobody-here', { token: admin }))[0], 404);
  assert.equal((await req('GET', '/api/stats/usage/people/people-pal'))[0], 401);
  assert.equal((await req('GET', '/api/stats/usage/people/people-pal', { token: pal }))[0], 403);

  const frag = (await req('GET', '/stats/usage', { token: admin }))[1];
  assert.match(frag, /<figure class="chart people" id="people">/);
  assert.match(frag, /data-person="people-pal"/);
  const panel = (await req('GET', '/stats/usage/people/people-pal?days=all', { token: admin }))[1];
  assert.match(panel, /<h3>people-pal<\/h3>/);
  assert.match(panel, /<a href="\/pages\/read-me.html">Read me<\/a>/);
  assert.doesNotMatch(panel, /Pal private/);

  // Past the detailed rows' 90 days, each person's calls are kept as daily totals, while tracking is on.
  const old = noonDaysAgo(200);
  const insert = (at) => store.run('INSERT INTO api_calls (at, client, name, method, route, status, user_id) VALUES (?,?,?,?,?,?,?)',
    at, 'mcp', 'get_page', 'GET', '/api/artifacts/<slug>', 404, palId);
  insert(old);
  store.rollUpApiCalls(Date.now() / 1000 - 90 * 86400);
  assert.deepEqual({ ...store.one('SELECT calls, errors FROM api_calls_user_daily WHERE user_id = ?', palId) }, { calls: 1, errors: 1 });
  const all = (await req('GET', '/api/stats/usage/people/people-pal?days=all', { token: admin }))[1];
  assert.equal(all.totals.mcp, 1);
  assert.ok(all.tools.some((t) => t.client === 'mcp' && t.name === 'get_page'));
  store.setTrackPeople('off');
  insert(old + 60);
  store.rollUpApiCalls(Date.now() / 1000 - 90 * 86400);
  assert.equal(store.one('SELECT SUM(calls) AS n FROM api_calls_user_daily').n, 1); // off: folded without the person, as before
  assert.throws(() => store.setTrackPeople('maybe'), /on or off/);
  const account = (trackPeople) => accountPage({ user: { name: 'pal', is_admin: 0 }, sso: {}, server: base, trackPeople });
  assert.match(account(true), /records which pages you view while signed in/); // users are told
  assert.doesNotMatch(account(false), /records which pages you view/);

  // Deleting a user leaves their views anonymous and drops their daily totals.
  await req('DELETE', '/api/users/people-pal', { token: admin });
  assert.ok(viewers().every((v) => v == null));
  assert.equal(store.one('SELECT COUNT(*) AS n FROM api_calls_user_daily').n, 0);
});

test('usage: unique users count each active account once across calls and recorded views, for admins only', async () => {
  const author = store.userForToken(admin).id;
  const reader = store.createUser('reader');
  const both = store.createUser('both');
  const idle = store.createUser('idle');
  store.putVersion(author, 'story.md', Buffer.from('# Story'));
  await req('GET', '/story.md', { token: idle }); // tracking off
  await req('GET', '/api/tags');
  await req('GET', '/story.md');
  assert.equal(store.usage().totals.unique_users, 0);
  store.setTrackPeople('on');
  await req('GET', '/story.md', { token: reader });
  await req('GET', '/story.md', { token: both });
  await req('GET', '/api/tags', { token: both });
  await req('GET', '/api/tags', { token: both });
  await req('GET', '/api/tags', { token: admin });
  const [, u] = await req('GET', '/api/stats/usage', { token: admin });
  assert.equal(u.totals.users, 2); // existing API-only count
  assert.equal(u.totals.unique_users, 3);
  assert.equal(u.totals.unique_users, u.people.length);
  assert.equal(u.users_total, 4);
  assert.equal(u.retention.period.rate, null);
  assert.ok(u.retention.by_day.every((r) => r.eligible_users === 0 && r.rate === null));
  assert.deepEqual(u.retention.cohorts, { day: [], week: [], month: [] }); // today is still open
  const [, fragment] = await req('GET', '/stats/usage', { token: admin });
  assert.match(fragment, /Unique users<\/span><b>3<\/b>/);
  assert.match(fragment, /Period retention<\/span><b>—<\/b>/);
  assert.match(fragment, /No daily cohorts to show/);
  const [, stats] = await req('GET', '/api/stats');
  assert.ok(!('unique_users' in stats.totals) && !('retention' in stats));
  assert.doesNotMatch((await req('GET', '/stats'))[1], /Unique users|User retention|Retention by cohort/);
  assert.equal((await req('GET', '/stats/usage', { token: reader }))[0], 403);
  await req('DELETE', '/api/users/reader', { token: admin });
  assert.equal(store.usage().totals.unique_users, 2);
});

test('retention: earlier activity survives rollup and keeps an established account out of new cohorts', async (t) => {
  const today = '2026-12-15';
  t.mock.timers.enable({ apis: ['Date'], now: new Date(`${today}T12:00`) });
  const id = store.userForToken(admin).id;
  const call = (ago) => store.run("INSERT INTO api_calls (at, client, method, route, status, user_id) VALUES (?, 'http', 'GET', '/api/tags', 200, ?)",
    at(`${addDays(today, -ago)}T12:00`), id);
  store.setTrackPeople('on');
  call(179); call(178); call(8); call(1);
  store.rollUpApiCalls(at(`${addDays(today, -90)}T12:00`));
  store.setTrackPeople('off'); // previously recorded totals are still available
  const [, u] = await req('GET', '/api/stats/usage?days=90', { token: admin });
  assert.equal(u.retention.period.previous_users, 1);
  assert.equal(u.retention.period.rate, 1);
  assert.ok(u.retention.by_day.every((r) => r.eligible_users === 0)); // eight days ago wasn't the first visit
  const [, all] = await req('GET', '/api/stats/usage?days=all', { token: admin });
  assert.equal(all.totals.unique_users, 1);
  assert.deepEqual(all.retention.by_day.map((r) => r.rate), [1, 0, 0]);
});

test('older databases gain the People columns and table on startup', async () => {
  await put('seen.html', '<p>x</p>');
  await req('GET', '/seen.html');
  store.db.exec('DROP INDEX views_by_viewer');
  store.db.exec('ALTER TABLE views DROP COLUMN viewer_id'); // what a 0.17 database looks like
  store.db.exec('DROP TABLE api_calls_user_daily');
  store.close();
  store = db.open();
  assert.deepEqual(store.all('SELECT viewer_id FROM views').map((r) => r.viewer_id), [null]); // existing views: nobody
  assert.equal(store.one('SELECT COUNT(*) AS n FROM api_calls_user_daily').n, 0);
});

test('home shows the page count; header links to GitHub with the version', async () => {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  await put('p1.html', '<title>One</title>');
  await put('p2.html', '<title>Two</title>');
  await req('POST', '/api/artifacts/p1.html/pin', { token: admin });
  const [, page] = await req('GET', '/');
  assert.match(page, /<p id="count" class="meta">2 artifacts · 1 featured<\/p>/);
  assert.match(page, /<div class="cards" data-count="2 artifacts · 1 featured">/); // what live search shows when the box is cleared
  assert.match((await req('GET', '/?q=one'))[1], /<p id="count"[^>]*>1 match<\/p>/);
  assert.doesNotMatch(page, /class="gh"|github\.com\/lawwu\/html-server"/); // no repository link in the top bar (the footer names the release)
  assert.ok((await req('GET', '/gallery'))[1].includes(`<p id="count" class="meta">${examples().length} example pages</p>`));
  // The featured essay, then the three maps of content, lead the gallery and its filters.
  assert.deepEqual(examples().slice(0, 4).map((e) => e.category), ['featured', 'moc', 'moc', 'moc']);
  assert.match((await req('GET', '/gallery'))[1], /Featured <span>1<\/span>[^]*?Maps of content <span>3<\/span>[^]*?Architecture/);
});

test('about and skills: /about lists effective-html\'s skills with their examples, each of which names its skill', async () => {
  const [aboutStatus, about] = await req('GET', '/about');
  assert.equal(aboutStatus, 200);
  assert.match(about, /<h1 class="article-title">About<\/h1>/);
  assert.match(about, /<a href="https:\/\/claude.dev\/blog\/using-claude-code-the-unreasonable-effectiveness-of-html\/">The unreasonable effectiveness of HTML<\/a>/);
  assert.match(about, /<a href="\/gallery\/featured-unreasonable-effectiveness-of-html.html">a one-page summary<\/a>/);
  assert.match(about, /<a href="\/about" target="_top" class="on" aria-current="page">About<\/a>/); // in the top bar
  assert.match((await req('GET', '/about.md'))[1], /^HTML Server hosts the pages/);
  assert.equal((await put('about', '<p>x</p>'))[0], 400); // a reserved name now, as a page and as a folder
  assert.equal((await put('about/team.md', '# Team'))[0], 400);
  for (const path of ['/', '/gallery', '/stats']) assert.doesNotMatch((await req('GET', path))[1], /class="explorer skills"/, path); // no Skills sidebar
  assert.match((await req('GET', '/gallery'))[1], /made with the <a href="https:\/\/github.com\/plannotator\/effective-html"[^>]*>effective-html<\/a> skills[^<]*<a href="\/about">Why HTML\?<\/a>/);
  const esc = (t) => t.replace(/'/g, '&#39;');
  for (const s of SKILLS) {
    assert.ok(about.includes(`<a href="${SKILLS_REPO}/tree/main/skills/${s.name}">${s.name}</a>`), s.name);
    assert.ok(s.examples.length >= 2, s.name); // at least one on data or ML, one on Claude Code
    for (const [file, label] of s.examples) {
      assert.ok(about.includes(`<a href="/gallery/${file}">${esc(label)}</a>`), file);
      assert.equal(examples().find((e) => e.slug === file)?.category, 'effective-html', file); // shipped, in the gallery's group
    }
  }
  const [, group] = await req('GET', '/gallery?category=effective-html');
  assert.equal(group.match(/<article class="card/g).length, 18);
  assert.match(group, /Effective HTML <span>18<\/span>/);

  // An example in a browser tab gets the frame, its skill's folder open; the frame's iframe gets it sized to fit.
  const get = async (path, dest) => {
    const r = await fetch(`${base}${path}`, { headers: { 'user-agent': BROWSER, 'sec-fetch-dest': dest, 'sec-fetch-site': 'same-origin' } });
    return [r.status, await r.text(), r.headers.get('content-security-policy')];
  };
  const [status, frame, frameCsp] = await get('/gallery/ab-test-readout.html', 'document');
  assert.equal(status, 200);
  assert.equal(frameCsp, null); // the server's own page; the example inside stays sandboxed
  assert.match(frame, /<iframe class="page-frame auto" src="\/gallery\/ab-test-readout.html\?embed=1" title="[^"]+"><\/iframe>/);
  assert.match(frame, /<nav class="breadcrumbs" aria-label="Breadcrumbs"><a href="\/gallery" target="_top">Gallery<\/a>/);
  assert.match(frame, /<aside class="sidebar left" id="left-sidebar">\n<details class="explorer"/); // your pages' explorer, as on every page
  assert.match(frame, /<a class="tag-link" href="\/gallery\?category=effective-html">Effective HTML<\/a>/);
  // Over each example, the skill it shows, linked to the skill itself; other gallery pages have no such line.
  for (const s of SKILLS) for (const [file] of s.examples) {
    const [, page] = await get(`/gallery/${file}`, 'document');
    assert.ok(page.includes(`<p class="skill-line">Made with the <a href="${SKILLS_REPO}/tree/main/skills/${s.name}" target="_blank" rel="noopener">${s.name} ↗</a> skill from <a href="${SKILLS_REPO}" target="_blank" rel="noopener">effective-html</a>: `), file);
  }
  const other = examples().find((e) => e.category !== 'effective-html');
  assert.doesNotMatch((await get(`/gallery/${other.slug}`, 'document'))[1], /skill-line/);
  const [, embedded, embedCsp] = await get('/gallery/ab-test-readout.html?embed=1', 'iframe');
  assert.match(embedCsp, /sandbox/);
  assert.match(embedded, /<script data-html-server-embed>[^]*<script data-html-server-links>[^]*<script data-html-server-in-frame>/);
  for (const [path, dest] of [['/gallery/ab-test-readout.html?raw=1', 'document'], ['/gallery/ab-test-readout.html', 'iframe']]) {
    const [, raw, csp] = await get(path, dest);
    assert.match(csp, /sandbox/, path);
    assert.doesNotMatch(raw, /page-frame|data-html-server-in-frame/, `${path} ${dest}`);
  }
  assert.equal((await get('/gallery/no-such-example.html', 'document'))[0], 404);
});

test('HEAD is answered like GET, without a body, and is not a page view', async () => {
  await put('head-check.html', '<title>Head check</title><p>' + 'x'.repeat(4000) + '</p>');
  const views = async () => (await req('GET', '/api/artifacts/head-check.html'))[1].views;
  const browser = { 'user-agent': 'Mozilla/5.0' };
  for (const path of ['/pages/head-check.html', '/', '/docs', '/api/artifacts/head-check.html', '/_static/style.css']) {
    const [head, get] = await Promise.all(['HEAD', 'GET'].map((method) => fetch(`${base}${path}`, { method, headers: browser })));
    assert.equal(head.status, get.status, path);
    assert.equal(head.headers.get('content-type'), get.headers.get('content-type'), path);
    assert.equal(await head.text(), '', path); // no body
  }
  const plain = { ...browser, 'accept-encoding': 'identity' }; // compare lengths uncompressed
  const page = await fetch(`${base}/pages/head-check.html`, { method: 'HEAD', headers: plain });
  assert.match(page.headers.get('content-security-policy'), /allow-popups-to-escape-sandbox/); // the headers a page really gets
  assert.equal(Number(page.headers.get('content-length')),
    (await (await fetch(`${base}/pages/head-check.html`, { headers: plain })).arrayBuffer()).byteLength);
  const before = await views();
  await fetch(`${base}/pages/head-check.html`, { method: 'HEAD', headers: browser });
  assert.equal(await views(), before); // monitors polling with HEAD don't inflate the count
  assert.equal((await fetch(`${base}/pages/no-such-page`, { method: 'HEAD' })).status, 404);
});

test('sorting pages: by update, creation, views or title, featured pages first; searches too', async () => {
  const view = (slug, n) => Promise.all(Array.from({ length: n }, () =>
    fetch(`${base}/pages/${slug}`, { headers: { 'user-agent': 'Mozilla/5.0' } })));
  await put('sort-b.html', '<title>Banana trip</title>');
  await put('sort-a.html', '<title>Apple trip</title>');
  await put('sort-c.html', '<title>Cherry trip</title>');
  await put('sort-b.html', '<title>Banana trip</title><p>edited</p>'); // most recently updated
  await view('sort-c.html', 3);
  await view('sort-a.html', 1);
  const order = async (qs) => (await req('GET', `/api/artifacts?${qs}`))[1].map((a) => a.slug).filter((s) => s.startsWith('sort-'));
  assert.deepEqual(await order(''), ['sort-b.html', 'sort-c.html', 'sort-a.html']); // default: recently updated
  assert.deepEqual(await order('sort=created'), ['sort-c.html', 'sort-a.html', 'sort-b.html']);
  assert.deepEqual(await order('sort=views'), ['sort-c.html', 'sort-a.html', 'sort-b.html']);
  assert.deepEqual(await order('sort=title'), ['sort-a.html', 'sort-b.html', 'sort-c.html']);

  await req('POST', '/api/artifacts/sort-c.html/pin', { token: admin }); // featured stays on top whatever the sort
  assert.deepEqual(await order('sort=title'), ['sort-c.html', 'sort-a.html', 'sort-b.html']);

  const search = async (qs) => (await req('GET', `/api/search?q=trip&${qs}`))[1].results.map((a) => a.slug);
  assert.deepEqual(await search('sort=title'), ['sort-a.html', 'sort-b.html', 'sort-c.html']);
  assert.deepEqual(await search('sort=views'), ['sort-c.html', 'sort-a.html', 'sort-b.html']);
  assert.equal((await req('GET', '/api/search?q=trip&sort=relevance'))[0], 200);

  const [s, e] = await req('GET', '/api/artifacts?sort=popular');
  assert.equal(s, 400);
  assert.match(e.error, /sort must be one of updated, created, views, hearts, title/);
  assert.equal((await req('GET', '/api/artifacts?sort=relevance'))[0], 400); // best match needs a query

  const [, home] = await req('GET', '/?sort=views');
  assert.match(home, /<select id="sort" name="sort">[^]*<option value="views" selected>Most viewed<\/option>/);
  assert.match(home, /<option value="relevance" hidden disabled>Best match<\/option>/); // only while searching
  assert.match(home, /data-view="list" href="\/\?view=list&amp;sort=views"/); // links keep the sort
  const [, found] = await req('GET', '/?q=trip');
  assert.match(found, /<option value="relevance" selected>Best match<\/option>/);
});

test('markdown notes: rendered pages, wikilinks across kinds, backlinks, tags, search, diff, graph', async () => {
  const review = '---\ntitle: Weekly Review\ntags: [planning, habits]\ndescription: What happened this week\n---\n'
    + '## Wins\n\nShipped the [[Launch Plan]]. See also [[Missing Note]].\n\n> [!tip] Keep going\n> Small steps.\n';
  let [s, a] = await put('Weekly-Review.md', review);
  assert.equal(s, 201);
  assert.deepEqual([a.title, a.description, a.tags, a.url], ['Weekly Review', 'What happened this week', ['habits', 'planning'], '/pages/Weekly-Review.md']);
  await put('launch-plan.html', '<title>Launch plan</title><p>Back to <a href="Weekly-Review.md">the review</a></p>');

  const [, page, h] = await req('GET', '/pages/weekly-review'); // no extension, any case
  assert.match(h.get('content-security-policy'), /sandbox/);
  assert.match(page, /<h1 class="article-title">Weekly Review<\/h1>/);
  assert.match(page, /<a class="wikilink" href="\/pages\/launch-plan.html">Launch Plan<\/a>/); // wikilink to an HTML page
  assert.match(page, /wikilink missing[^>]*>Missing Note</);
  assert.match(page, /class="callout callout-tip"/);
  assert.match(page, /<section class="backlinks"><h2>Backlinks<\/h2><ul><li><a href="\/pages\/launch-plan.html" target="_top">Launch plan<\/a>/);
  assert.match(page, /<a class="tag-link" href="\/\?category=planning" target="_top">planning<\/a>/);
  assert.match(page, /<section class="graph-view">[^]*href="\/pages\/launch-plan.html"/); // the local graph: its linked page
  assert.match(page, /<a class="wikilink" href="\/pages\/launch-plan.html"/);
  assert.match(page, /data-artifact-toc-script|<h2 id="wins">/); // headings get anchors (sidebar needs 3+)
  assert.equal((await req('GET', '/api/artifacts/Weekly-Review.md/versions/1'))[1], review); // raw source is the Markdown

  assert.deepEqual(slugs((await req('GET', '/api/search?q=shipped'))[1].results), ['Weekly-Review.md']);
  assert.deepEqual(slugs((await req('GET', '/api/artifacts?category=habits'))[1]), ['Weekly-Review.md']);

  // Frontmatter tags follow the note; a tag added by hand stays.
  await req('POST', '/api/tags', { token: admin, body: JSON.stringify({ pages: ['Weekly-Review.md'], add: ['starred'] }) });
  [, a] = await put('Weekly-Review.md', review.replace('[planning, habits]', '[planning]').replace('Small steps.', 'Big steps.'));
  assert.deepEqual(a.tags, ['planning', 'starred']);
  const [, diff] = await req('GET', '/api/artifacts/Weekly-Review.md/diff');
  assert.match(diff, /-> Small steps\.\n\+> Big steps\./); // Markdown diffs are the source lines

  const [, g] = await req('GET', '/api/graph');
  const name = (id) => g.nodes.find((n) => n.id === id).slug;
  assert.deepEqual(g.edges.map((e) => `${name(e.source)}>${name(e.target)}`).sort(),
    ['Weekly-Review.md>launch-plan.html', 'launch-plan.html>Weekly-Review.md']);
  assert.deepEqual(g.nodes.find((n) => n.slug === 'Weekly-Review.md').tags, ['planning', 'starred']);

  const [, old] = await req('GET', '/pages/Weekly-Review.md?v=1'); // an old version renders as it was
  assert.match(old, /Small steps\./);
  assert.match(old, /data-artifact-version-badge/);
});

test('notes: rendered hover previews of linked notes, the site graph for the live graph, fonts, gzip', async () => {
  await put('Alpha.md', '# Alpha\n\nSee [[Beta]] and [[framed-2]].');
  await put('Beta.md', '# Beta\n\n> [!tip] Hello\n> from beta\n\nMore text.');
  await put('framed-2.html', '<title>Framed two</title><p>plain html page text</p>');
  const [, note] = await req('GET', '/pages/Alpha');
  const previews = JSON.parse(note.match(/<script id="page-previews" type="application\/json">([^<]*)<\/script>/)[1]);
  assert.match(previews['Beta.md'].html, /class="callout callout-tip"/); // a note's preview is the note, rendered
  assert.equal(previews['framed-2.html'].html, undefined); // an HTML page's preview is its text
  assert.match(previews['framed-2.html'].text, /plain html page text/);
  const graph = JSON.parse(note.match(/<script id="site-graph" type="application\/json">([^<]*)<\/script>/)[1]);
  assert.ok(graph.nodes.some(([, title]) => title === 'Beta'));
  assert.match(note, /url\(data:font\/woff2;base64,/); // the main typefaces travel with the sandboxed note
  const font = await fetch(`${base}/_static/fonts/funnel-sans.woff2`);
  assert.equal(font.headers.get('content-type'), 'font/woff2');
  const gz = await fetch(`${base}/pages/Alpha`, { headers: { 'accept-encoding': 'gzip' } });
  assert.equal(gz.headers.get('content-encoding'), 'gzip');
  assert.match(await gz.text(), /<h1 class="article-title">Alpha<\/h1>/);
});

test('an HTML page opened from the site or with ?frame=1 gets the frame; other tabs, iframes, clients and ?raw=1 get the page', async () => {
  await put('framed.html', '<title>Framed</title><meta name="category" content="trips"><p>inside</p>');
  await put('Points.md', 'See [[framed]]');
  const get = async (path, dest, site = 'same-origin') => {
    const r = await fetch(`${base}${path}`, { headers: { 'user-agent': 'Mozilla/5.0', ...(dest ? { 'sec-fetch-dest': dest } : {}), ...(site ? { 'sec-fetch-site': site } : {}) } });
    return [await r.text(), r.headers];
  };
  const [frame, fh] = await get('/pages/framed', 'document');
  const views = async () => (await req('GET', '/api/artifacts/framed.html'))[1].views;
  assert.equal(await views(), 0); // the frame isn't a view; the iframe loading the page is
  await get('/pages/framed', 'iframe');
  assert.equal(await views(), 1);
  assert.match(frame, /<iframe class="page-frame auto" src="\/pages\/framed.html\?v=1&amp;embed=1" title="Framed"><\/iframe>/);
  assert.match(frame, /<aside class="sidebar left" id="left-sidebar">/);
  assert.match(frame, /<a class="tag-link" href="\/\?category=trips">trips<\/a>/);
  assert.match(frame, /data-src="\/api\/artifacts\/framed.html\/versions\/1">.*<span>Copy HTML<\/span>/);
  assert.match(frame, /<section class="backlinks"><h2>Backlinks<\/h2><ul><li><a href="\/pages\/Points.md"/);
  assert.match(frame, /"Points.md":\{"title":"Points"/); // its hover preview
  assert.equal(fh.get('content-security-policy'), null); // the frame is the server's own page; the page inside stays sandboxed
  for (const [path, dest] of [['/pages/framed', 'iframe'], ['/pages/framed', undefined], ['/pages/framed?raw=1', 'document']]) {
    const [raw, h] = await get(path, dest);
    assert.match(raw, /<p>inside<\/p>/, `${path} ${dest}`);
    assert.match(h.get('content-security-policy'), /sandbox/);
    assert.doesNotMatch(raw, /data-html-server-in-frame/, `${path} ${dest}`); // only in the frame
  }
  // Opened from outside the site (typed, shared, or a link inside a sandboxed page): the page on
  // its own under the page bar, which is the server's own page; the page inside stays sandboxed.
  for (const site of ['none', 'cross-site', null]) {
    const [alone, h] = await get('/pages/framed', 'document', site);
    assert.match(alone, /<header class="page-bar">/, String(site));
    assert.match(alone, /<iframe class="page-frame" src="\/pages\/framed.html\?v=1&amp;embed=bar" title="Framed"><\/iframe>/);
    assert.doesNotMatch(alone, /<p>inside<\/p>|id="left-sidebar"/);
    assert.equal(h.get('content-security-policy'), null);
  }
  const [bar] = await get('/pages/framed?bar=1', 'document'); // what a card on the home page opens
  assert.match(bar, /<header class="page-bar">/);
  assert.match(bar, /<a role="menuitem" href="\/api\/artifacts\/framed.html\/versions\/1\?download=1" download>Download<\/a>/);
  assert.match(bar, /<button type="button" role="menuitem" data-act="trash" class="danger" hidden>/); // owner's actions wait for the API to say so
  const [under, uh] = await get('/pages/framed?embed=bar', 'iframe');
  assert.match(under, /<p>inside<\/p>/);
  assert.match(uh.get('content-security-policy'), /sandbox/);
  assert.match(under, /<script data-html-server-in-frame>/); // its links and ⌘K reach the tab through the bar
  assert.doesNotMatch(under, /data-html-server-embed|responsive-embedded-sizing/); // window height: nothing to size
  assert.match(bar, /e.data\?.htmlServer!=='go'\)return;[^<]*navigator.userActivation\?.isActive===true\)location.assign\(u.href\)/);
  assert.match((await get('/pages/framed?frame=1', 'document', 'none'))[0], /<iframe class="page-frame auto"/);
  // In the frame, the page opts in to responsive iframes and reports its height.
  const [embedded] = await get('/pages/framed?embed=1', 'iframe');
  assert.match(embedded, /<meta name="responsive-embedded-sizing" content="allow-origins=\*">/);
  assert.match(embedded, /<script data-html-server-embed>/);
  // ⌘K inside the page opens search, and links it follows open in the tab: the page tells the frame, which checks the viewer clicked.
  assert.match(embedded, /<script data-html-server-in-frame>[^]*tell\('search'\)[^]*tell\('go', \{ href: url.href \}\)/);
  assert.match(frame, /if\(d.htmlServer==='go'\)[^<]*navigator.userActivation\?.isActive===true\)location.assign\(u.href\)/);
  assert.match(frame, /<nav class="site-nav" aria-label="Site" id="site-menu"><ul><li><a href="\/" target="_top" class="on" aria-current="page">Artifacts<\/a><\/li><li><a href="\/gallery"/);
  assert.doesNotMatch(embedded, /data-artifact-toc-script|data-artifact-version-badge/);
  await put('app.html', '<html><head><meta name="html-server-frame" content="window"></head><body>app</body></html>');
  const [app] = await get('/pages/app?embed=1', 'iframe'); // a page can ask to stay at window height
  assert.doesNotMatch(app, /<meta name="responsive-embedded-sizing"/);
  assert.match(app, /data-html-server-embed/);
  const [note] = await get('/pages/Points', 'document'); // notes are already pages of the site
  assert.match(note, /<h1 class="article-title">Points<\/h1>/);
  assert.doesNotMatch(note, /<iframe class="page-frame"/);
  assert.doesNotMatch(note, />Random<\/a>/);
});

test('open comments: what is waiting on your pages, with replies and whether the page moved on', async () => {
  const user = async (name) => (await req('POST', '/api/users', { body: JSON.stringify({ name }), token: admin }))[1].token;
  const [bob, cat] = [await user('bob'), await user('cat')];
  await put('plan.html', '<title>Plan</title><p>one</p>');
  await put('bobs.html', '<title>Bobs</title><p>b</p>', bob);
  await put('gone.html', '<title>Gone</title><p>g</p>');
  const say = async (page, body, token, extra = {}) => (await req('POST', `/api/artifacts/${page}/comments`, { token, body: JSON.stringify({ body, ...extra }) }))[1];
  const first = await say('plan.html', 'Tighten the intro', bob);
  await say('plan.html', 'Agreed', cat, { parent: first.id });
  const done = await say('plan.html', 'Typo in the title', cat);
  await req('POST', `/api/comments/${done.id}/resolve`, { token: admin });
  await say('bobs.html', 'On bob\'s page', admin);
  await say('gone.html', 'On a trashed page', bob);
  await req('DELETE', '/api/artifacts/gone.html', { token: admin });
  await put('plan.html', '<title>Plan</title><p>two</p>');
  const second = await say('plan.html', 'Now add dates', cat);
  const open = async (token, query = '') => (await req('GET', `/api/comments${query}`, { token }))[1];

  // The owner's queue: open ones on their active pages, newest first; not resolved ones, replies as replies, nor other people's pages.
  const mine = await open(admin);
  assert.equal(mine.count, 2);
  assert.deepEqual(mine.comments.map((c) => [c.id, c.page, c.url, c.version, c.latest_version, c.stale, c.author, c.body, c.replies.map((r) => `${r.author}: ${r.body}`)]), [
    [second.id, 'plan.html', '/pages/plan.html', 2, 2, false, 'cat', 'Now add dates', []],
    [first.id, 'plan.html', '/pages/plan.html', 1, 2, true, 'bob', 'Tighten the intro', ['cat: Agreed']],
  ]);
  assert.deepEqual((await open(bob)).comments.map((c) => c.body), ['On bob\'s page']);
  assert.deepEqual(await open(cat), { count: 0, comments: [] });
  assert.equal((await req('GET', '/api/comments'))[0], 401);
  assert.equal((await req('GET', '/api/comments?state=resolved', { token: admin }))[0], 400);
  // One page, which must be one the asker may edit; and only what came after a time.
  assert.deepEqual((await open(admin, '?page=plan.html')).comments.map((c) => c.id), [second.id, first.id]);
  assert.equal((await req('GET', '/api/comments?page=plan.html', { token: bob }))[0], 403);
  assert.deepEqual((await open(admin, `?since=${second.created_at - 0.0001}`)).comments.map((c) => c.id), [second.id]);
  assert.deepEqual((await open(admin, `?since=${encodeURIComponent(new Date(Date.now() + 60000).toISOString())}`)).comments, []);
  assert.equal((await req('GET', '/api/comments?since=yesterday', { token: admin }))[0], 400);
  // Resolving takes it off the queue; reopening puts it back.
  await req('POST', `/api/comments/${first.id}/resolve`, { token: admin });
  assert.deepEqual((await open(admin)).comments.map((c) => c.id), [second.id]);
  await req('POST', `/api/comments/${first.id}/resolve?undo=1`, { token: admin });
  assert.equal((await open(admin)).count, 2);
});

test('editing a note: an Edit link, a preview that stores nothing, and a save that never overwrites', async () => {
  const bob = (await req('POST', '/api/users', { body: JSON.stringify({ name: 'bob' }), token: admin }))[1].token;
  await put('guide.md', '# Guide\n\nFirst [[other]] draft');
  await put('other.md', '# Other');
  await put('nb.ipynb', JSON.stringify({ nbformat: 4, cells: [{ cell_type: 'markdown', source: ['# NB'] }] }));
  await put('page.html', '<title>Page</title><p>html</p>');
  await put('synced.md', '# Synced', admin, '?source=garden&path=synced.md');
  const note = (await req('GET', '/pages/guide.md'))[1];
  assert.match(note, /<a href="\/review\/guide.md\?edit=1" target="_top">Edit<\/a>/);
  await put('guide.md', '# Guide\n\nSecond draft');
  assert.doesNotMatch((await req('GET', '/pages/guide.md?v=1'))[1], /\?edit=1"/); // an old version is restored, not edited
  for (const name of ['nb.ipynb', 'synced.md']) assert.doesNotMatch((await req('GET', `/pages/${name}`))[1], /\?edit=1"/, name);
  assert.equal((await req('GET', '/api/artifacts/synced.md'))[1].synced, true);
  assert.equal((await req('GET', '/api/artifacts/guide.md'))[1].synced, false);
  const [, editor, eh] = await req('GET', '/review/guide.md?edit=1');
  assert.match(editor, /<textarea id="source"[^>]*><\/textarea>[^]*<iframe id="preview" title="Preview" sandbox=""><\/iframe>[^]*\/_static\/edit\.js/);
  assert.equal(eh.get('content-security-policy'), null); // the editor is the site's own page
  assert.match((await req('GET', '/review/guide.md'))[1], /id="comments"/); // without ?edit, the review page as ever

  const preview = (name, body, token) => req('POST', `/api/artifacts/${name}/preview`, { body, token });
  const [s, html, h] = await preview('guide.md', '# Draft title\n\nA *new* line and [[other]]\n\n<script>window.pwned=1</script>', admin);
  assert.equal(s, 200);
  assert.match(html, /<h1 class="article-title">Draft title<\/h1>/);
  assert.match(html, /<em>new<\/em> line and <a [^>]*href="\/pages\/other.md"/); // links resolve as the saved note's would
  assert.doesNotMatch(html, /id="left-sidebar"|class="backlinks"/); // just the note
  assert.equal(h.get('content-security-policy'), 'sandbox'); // and none of its scripts run
  assert.equal(h.get('cache-control'), 'no-store');
  assert.deepEqual([(await req('GET', '/api/artifacts/guide.md'))[1].latest_version, (await req('GET', '/api/artifacts/guide.md'))[1].title], [2, 'Guide']); // nothing stored
  assert.equal((await preview('guide.md', '# x'))[0], 401);
  assert.equal((await preview('guide.md', '# x', bob))[0], 403); // only who may save it
  assert.equal((await preview('page.html', '# x', admin))[0], 400);
  assert.equal((await preview('nb.ipynb', '# x', admin))[0], 400);
  assert.equal((await preview('nope.md', '# x', admin))[0], 404);

  // What the editor's Save sends: the version it started from. Someone else's save in between is never overwritten.
  assert.equal((await put('guide.md', '# Guide\n\nThird, by the editor', admin, '?base=2&note=tighten'))[0], 200);
  const [stale, refused] = await put('guide.md', '# Guide\n\nFrom an older tab', admin, '?base=2');
  assert.equal(stale, 409);
  assert.match(refused.error, /is at v3 now, but you started from v2/);
  assert.match((await req('GET', '/api/artifacts/guide.md/versions/3'))[1], /Third, by the editor/);
});

test('page data: who may read and write what a page keeps, compare-and-set, and limits', async () => {
  const user = async (name) => (await req('POST', '/api/users', { body: JSON.stringify({ name }), token: admin }))[1].token;
  const [bob, cat] = [await user('bob'), await user('cat')];
  const KEEPS = '<title>Poll</title><meta name="html-server-data" content=""><p>poll</p>';
  await put('poll.html', KEEPS);
  await put('plain.html', '<title>Plain</title><p>no data</p>');
  await put('secret.html', KEEPS, admin, '?visibility=private');
  await put('open.html', KEEPS.replace('content=""', 'content="shared-write=anyone"'));
  await put('closed.html', KEEPS.replace('content=""', 'content="shared-write=owner"'));
  const READER = 'r'.repeat(24), OTHER = 's'.repeat(24);
  const call = async (method, path, { token, reader, body } = {}) => {
    const r = await fetch(base + path, { method, body: body && JSON.stringify(body), headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(reader ? { 'X-Reader': reader } : {}) } });
    return [r.status, await r.json()];
  };
  const set = (page, scope, key, value, who = {}, extra = {}) => call('PUT', `/api/artifacts/${page}/data`, { ...who, body: { scope, key, value, ...extra } });
  const get = async (page, scope, who = {}, key) => (await call('GET', `/api/artifacts/${page}/data?scope=${scope}${key ? `&key=${key}` : ''}`, who))[1].items;
  const status = async (...args) => (await set(...args))[0];

  // each: one value per reader, read by everyone, with whose it is. Writing one's own never touches another's.
  assert.deepEqual((await set('poll.html', 'each', 'vote', 'pizza', { token: bob }))[1], { key: 'vote', value: 'pizza', rev: 1, updated_at: (await get('poll.html', 'each'))[0].updated_at, by: 'bob', mine: true });
  await set('poll.html', 'each', 'vote', 'sushi', { token: cat });
  await set('poll.html', 'each', 'vote', 'ramen', { token: bob });
  assert.deepEqual((await get('poll.html', 'each', {}, 'vote')).map((i) => [i.by, i.value, i.rev, i.mine]).sort(), [['bob', 'ramen', 2, false], ['cat', 'sushi', 1, false]]);
  assert.deepEqual((await get('poll.html', 'each', { token: cat })).filter((i) => i.mine).map((i) => i.value), ['sushi']);
  assert.equal(await status('poll.html', 'each', 'vote', 'x'), 401); // a guest signs in to vote, unless the page says anyone may
  assert.equal(await status('open.html', 'each', 'vote', 'x', { reader: READER }), 200);
  assert.deepEqual((await get('open.html', 'each')).map((i) => [i.by, i.value]), [[null, 'x']]);

  // mine: a reader's alone, signed in or not; a guest's browser keeps an id for it.
  assert.equal(await status('poll.html', 'mine', 'step', 3, { token: bob }), 200);
  assert.equal(await status('poll.html', 'mine', 'step', 1, { reader: READER }), 200);
  assert.deepEqual((await get('poll.html', 'mine', { token: bob })).map((i) => i.value), [3]);
  assert.deepEqual((await get('poll.html', 'mine', { reader: READER })).map((i) => i.value), [1]);
  assert.deepEqual(await get('poll.html', 'mine', { reader: OTHER }), []);
  assert.deepEqual(await get('poll.html', 'mine', { token: cat }), []);
  assert.equal((await call('GET', '/api/artifacts/poll.html/data?scope=mine'))[0], 401);
  assert.equal((await call('GET', '/api/artifacts/poll.html/data?scope=mine', { reader: 'short' }))[0], 400);

  // shared: one value everyone reads; signed-in readers write it, and if_rev keeps two writers from losing one's change.
  assert.equal(await status('poll.html', 'shared', 'list', ['a'], { token: bob }, { if_rev: 0 }), 200);
  assert.equal(await status('poll.html', 'shared', 'list', ['b'], { token: cat }, { if_rev: 0 }), 409);
  assert.equal(await status('poll.html', 'shared', 'list', ['a', 'b'], { token: cat }, { if_rev: 1 }), 200);
  assert.deepEqual((await get('poll.html', 'shared')).map((i) => [i.key, i.value, i.rev, i.by]), [['list', ['a', 'b'], 2, 'cat']]);
  assert.equal(await status('poll.html', 'shared', 'list', []), 401);
  assert.equal(await status('open.html', 'shared', 'list', [1], { reader: READER }), 200);
  assert.equal(await status('closed.html', 'shared', 'list', [1], { token: bob }), 403);
  assert.equal(await status('closed.html', 'each', 'vote', 1, { token: bob }), 200);
  assert.equal(await status('closed.html', 'shared', 'list', [1], { token: admin }), 200);

  // A page that doesn't say it keeps data takes only its owner's (an agent feeding a page); a private page is its owner's.
  assert.equal(await status('plain.html', 'mine', 'k', 1, { token: bob }), 403);
  assert.equal(await status('plain.html', 'shared', 'numbers', { signups: 12 }, { token: admin }), 200);
  assert.deepEqual((await get('plain.html', 'shared'))[0].value, { signups: 12 });
  assert.equal(await status('secret.html', 'shared', 'k', 1, { token: bob }), 404);
  assert.equal((await call('GET', '/api/artifacts/secret.html/data'))[0], 404);
  assert.equal(await status('secret.html', 'shared', 'k', 1, { token: admin }), 200);

  // Removing an account releases its per-reader keys, including on other people's pages.
  const departing = await user('departing');
  await set('poll.html', 'mine', 'draft', 'private', { token: departing });
  await set('poll.html', 'each', 'reply', 'answer', { token: departing });
  await req('DELETE', '/api/users/departing', { token: admin });
  assert.deepEqual(await get('poll.html', 'mine', { token: await user('next-reader') }), []);
  assert.deepEqual(await get('poll.html', 'each', {}, 'reply'), []);

  // The JSON quota counts UTF-8 bytes across keys, including replacement of an existing value.
  const owner = store.userForToken(admin).id;
  store.deletePageData('secret.html', owner, 'shared');
  const chunk = '😀'.repeat(16383) + 'ab'; // JSON quotes bring this to exactly 64 KiB
  for (let i = 0; i < 80; i++) store.setPageData('secret.html', owner, 'mine', String(i), chunk);
  store.setPageData('secret.html', owner, 'mine', '0', chunk);
  assert.equal(await status('secret.html', 'mine', 'overflow', 1, { token: admin }), 413);

  // Limits, and what a key and a scope are.
  assert.equal(await status('poll.html', 'shared', 'big', 'x'.repeat(65 * 1024), { token: bob }), 413);
  assert.equal(await status('poll.html', 'shared', 'bad key', 1, { token: bob }), 400);
  assert.equal(await status('poll.html', 'all', 'k', 1, { token: bob }), 400);
  assert.equal((await call('PUT', '/api/artifacts/poll.html/data', { token: bob, body: { scope: 'shared', key: 'k' } }))[0], 400);
  for (let i = 0; i < 100; i++) store.setPageData('poll.html', store.userForToken(cat).id, 'mine', `k${i}`, i);
  assert.equal(await status('poll.html', 'mine', 'one-more', 1, { token: cat }), 413);
  assert.equal(await status('poll.html', 'mine', 'k5', 'changed', { token: cat }), 200); // changing one that's there is fine

  // Deleting: one's own; the owner empties a scope. Data belongs to the page, so a new version keeps it, and a purge takes it.
  const del = (page, q, who) => call('DELETE', `/api/artifacts/${page}/data?${q}`, who);
  assert.deepEqual((await del('poll.html', 'scope=each&key=vote', { token: bob }))[1], { scope: 'each', deleted: 1 });
  assert.deepEqual((await get('poll.html', 'each')).map((i) => i.by), ['cat']);
  assert.equal((await del('poll.html', 'scope=each', { token: bob }))[0], 403);
  await put('poll.html', KEEPS.replace('poll</p>', 'poll, reworded</p>'));
  assert.equal((await get('poll.html', 'shared')).length, 1);
  assert.deepEqual((await del('poll.html', 'scope=each', { token: admin }))[1], { scope: 'each', deleted: 1 });
  await req('DELETE', '/api/artifacts/poll.html', { token: admin });
  assert.equal((await call('GET', '/api/artifacts/poll.html/data'))[0], 404); // in the trash: not served
  await req('DELETE', '/api/artifacts/poll.html?purge=1', { token: admin });
  assert.equal(Number(store.one("SELECT COUNT(*) AS n FROM page_data WHERE key = 'step'").n), 0); // purged with the page
});

test('page data: the page gets its script only when it asks, and its frame the bridge', async () => {
  await put('keeps.html', '<!doctype html><html><head><title>Keeps</title><meta name="html-server-data" content=""></head><body><p>k</p></body></html>');
  await put('plain.html', '<title>Plain</title><p>p</p>');
  const get = async (path, dest) => (await fetch(base + path, { headers: { 'user-agent': 'Mozilla/5.0', 'sec-fetch-dest': dest, 'sec-fetch-site': dest === 'document' ? 'none' : 'same-origin' } })).text();
  for (const [query, bridge] of [['?embed=bar', 1], ['?embed=1', 1], ['?raw=1', 0], ['?embed=external', 0], ['?embed=1&preview=1', 0]]) {
    const page = await get(`/pages/keeps.html${query}`, 'iframe');
    assert.match(page, new RegExp(`<head>(?:<script data-html-server-history>[^]*?<\/script>)?(<meta [^>]*>)?<script data-html-server-data="${bridge}">[^]*window\\.htmlServer = [^]*<title>`), query); // before the page's own scripts
  }
  assert.match(await get('/pages/keeps.html?preview=1', 'iframe'), /<script data-html-server-data="0">/); // a card's preview runs the page's scripts too
  assert.doesNotMatch(await get('/pages/plain.html?embed=bar', 'iframe'), /data-html-server-data/);
  for (const query of ['', '?frame=1']) {
    assert.match(await get(`/pages/keeps.html${query}`, 'document'), /<iframe class="page-frame[^>]* data-keeps-data="keeps.html"><\/iframe>[^]*\/_static\/data-bridge\.js/, query);
    assert.doesNotMatch(await get(`/pages/plain.html${query}`, 'document'), /data-bridge|data-keeps-data/, query);
  }
});

test('slides download as PowerPoint for whoever can read them', async () => {
  const send = (name, type, content, query = '') => req('PUT', `/api/artifacts/${name}/content${query}`, { token: admin, body: JSON.stringify({ type, content }) });
  await send('pp/plan.html', 'slides', { title: 'Plan', slides: [{ title: 'One' }] }, '?visibility=private');
  await send('pp/numbers.html', 'dashboard', { title: 'Numbers' });
  const at = (name, query) => `/api/artifacts/${encodeURIComponent(name)}/content${query}`;
  const [status, body, headers] = await req('GET', at('pp/plan.html', '?format=pptx'), { token: admin });
  assert.deepEqual([status, headers.get('content-type'), body.slice(0, 2)], [200, 'application/vnd.openxmlformats-officedocument.presentationml.presentation', 'PK']);
  assert.match(headers.get('content-disposition'), /^attachment; filename="plan\.pptx"/);
  assert.equal((await req('GET', at('pp/plan.html', '?format=pptx')))[0], 404); // private
  assert.match((await req('GET', at('pp/numbers.html', '?format=pptx'), { token: admin }))[1].error, /only a slides page/);
  assert.equal((await req('GET', at('pp/plan.html', '?format=doc'), { token: admin }))[0], 400);
  // The bar offers a deck, and only a deck, its editor.
  await send('pp/public.html', 'slides', { title: 'Public', slides: [{}] });
  const bar = async (path) => (await fetch(base + path, { headers: { 'user-agent': BROWSER, 'sec-fetch-dest': 'document', 'sec-fetch-site': 'none' } })).text();
  assert.match(await bar('/pages/pp/public.html'), /id="page-edit-btn" data-act="edit" hidden/);
  assert.doesNotMatch(await bar('/pages/pp/numbers.html'), /page-edit-btn|data-act="pptx"/);
  // The editor's own page says nothing of a deck, so it is the same for one that is private or missing.
  assert.equal((await req('GET', '/review/pp/plan.html?edit=deck'))[1].replaceAll('pp/plan', 'x'), (await req('GET', '/review/pp/none.html?edit=deck'))[1].replaceAll('pp/none', 'x'));
});

test('page types: a page made from content alone, changed by sending new content, and read back', async () => {
  const [, list] = await req('GET', '/api/types');
  assert.deepEqual(list.map((t) => t.name), BUILTIN_TYPE_NAMES);
  for (const t of list) assert.deepEqual([typeof t.description, t.version, t.schema.type, typeof t.example.title, t.template], ['string', ['slides', 'trace', 'whiteboard'].includes(t.name) ? 2 : 1, 'object', 'string', undefined]);
  const deck = { title: 'Q3 <review>', subtitle: 'What shipped and what slipped', slides: [{ title: 'Latency fell by a third', bullets: ['p95 down </script><script>window.pwned=1</script>'], notes: 'Pause here' }] };
  const send = (name, body, token = admin, query = '') => req('PUT', `/api/artifacts/${name}/content${query}`, { token, body: JSON.stringify(body) });
  assert.equal((await send('deck.html', { type: 'slides', content: deck }, null))[0], 401);
  const [s, page] = await send('deck.html', { type: 'slides', content: deck }, admin, '?note=first&visibility=private');
  assert.deepEqual([s, page.type, page.latest_version, page.title, page.description, page.visibility, page.tags], [201, 'slides', 1, 'Q3 <review>', 'What shipped and what slipped', 'private', ['slides']]);
  // The page is an ordinary HTML page: its title and description are the content's, escaped, and the content can't end its script.
  const [, html] = await req('GET', '/api/artifacts/deck.html/versions/1', { token: admin });
  assert.match(html, /<title>Q3 &lt;review&gt;<\/title>/);
  assert.match(html, /<meta name="html-server-type" content="slides@2">/);
  assert.doesNotMatch(html, /<script>window\.pwned|\{\{/);
  assert.equal(html.match(/<\/script>/g).length, 2);
  assert.deepEqual((await req('GET', '/api/artifacts/deck.html/content', { token: admin }))[1], { name: 'deck.html', version: 1, latest_version: 1, type: 'slides', type_version: 2, content: deck });
  assert.equal((await req('GET', '/api/artifacts/deck.html/content'))[0], 404); // private
  assert.equal((await req('GET', '/api/search?q=latency', { token: admin }))[1].results[0]?.slug, 'deck.html'); // found by its content

  // New content is the next version; the type and visibility stay, and a stale base is refused.
  const next = { ...deck, slides: [...deck.slides, { stat: '31%', title: 'Fewer timeouts' }] };
  const [s2, v2] = await send('deck.html', { content: next }, admin, '?base=1&note=add+a+slide');
  assert.deepEqual([s2, v2.latest_version, v2.visibility, v2.versions[1].note], [200, 2, 'private', 'add a slide']);
  assert.equal((await send('deck.html', { content: deck }, admin, '?base=1'))[0], 409);
  assert.equal((await send('deck.html', { type: 'dashboard', content: { title: 'x' } }))[0], 409);
  assert.deepEqual((await req('GET', '/api/artifacts/deck.html/content?v=1', { token: admin }))[1].content, deck);
  assert.match((await req('GET', '/api/artifacts/deck.html/diff', { token: admin }))[1], /Fewer timeouts/);

  const create = () => req('POST', '/api/artifacts/race.html/content', { token: admin, body: JSON.stringify({ type: 'slides', content: deck }) });
  const race = await Promise.all([create(), create()]);
  assert.deepEqual(race.map(([status]) => status).sort(), [201, 409]);
  assert.equal(store.find('race.html').latest_version, 1);

  // What a type doesn't draw is refused, naming the place; so are other kinds of page.
  const bad = async (body, name = 'bad.html') => { const [status, r] = await send(name, body); return [status, r.error]; };
  assert.deepEqual(await bad({ type: 'slides', content: { title: 'x', slides: [] } }), [400, 'content.slides needs at least 1']);
  assert.deepEqual(await bad({ type: 'slides', content: { title: 'x', slides: [{ titel: 'typo' }] } }).then(([st, e]) => [st, e.split(';')[0]]), [400, 'content.slides[0].titel is not something this type draws']);
  assert.deepEqual(await bad({ type: 'slides', content: { slides: [{}] } }), [400, 'content.title is required']);
  assert.deepEqual(await bad({ type: 'dashboard', content: { title: 'x', charts: [{ title: 'c', labels: ['a'], series: [{ name: 's', values: ['1'] }] }] } }), [400, 'content.charts[0].series[0].values[0] must be number or null, not string']);
  assert.match((await bad({ type: 'poster', content: {} }))[1], /no page type is named 'poster'; there are dashboard, sheet, slides/);
  assert.match((await bad({ content: { title: 'x' } }))[1], /say which type the new page is/);
  assert.match((await bad({ type: 'slides', content: deck }, 'deck.md'))[1], /name ending in \.html/);
  assert.equal((await req('GET', '/api/artifacts/bad.html'))[0], 404); // nothing was written
  await put('plain.html', '<title>Plain</title><p>hand-written</p>');
  assert.match((await bad({ content: deck }, 'plain.html'))[1], /was not made from a page type/);
  assert.equal((await req('GET', '/api/artifacts/plain.html/content'))[0], 404);

  // Each type's own example is in the gallery, drawn by its template.
  const [, example, h] = await req('GET', '/gallery/type-dashboard.html?raw=1');
  assert.match(example, /<title>Signups, week 47<\/title>/);
  assert.match(h.get('content-security-policy'), /sandbox/);
});

test('the SQL type stores versioned sources and queries as data and preserves the page sandbox', async () => {
  const path = '/api/artifacts/shop.html/content';
  const write = (content, options = '') => req('PUT', path + options, { token: admin, body: JSON.stringify({ type: 'sql', content }) });
  const [, type] = await req('GET', '/api/types/sql');
  assert.equal(type.example.sample, true);
  assert.ok(type.example.queries.some((q) => q.sql.includes('JOIN')));
  const [, gallery, headers] = await req('GET', '/gallery/type-sql.html');
  assert.match(gallery, /Summit Supply/);
  assert.match(headers.get('content-security-policy'), /^sandbox allow-scripts/);
  assert.doesNotMatch(headers.get('content-security-policy'), /allow-same-origin/);
  const content = {
    title: 'My shop', files: [{ name: 'orders', format: 'csv', data: 'sku,total\n</script><script>bad()</script>,5\n' }],
    queries: [{ name: 'Revenue', sql: 'SELECT * FROM orders', chart: { x: 'sku', y: 'total', type: 'bar' } }],
  };
  const [created, page] = await write(content, '?visibility=private');
  assert.deepEqual([created, page.type, page.type_version, page.visibility], [201, 'sql', 1, 'private']);
  assert.equal((await req('GET', path))[0], 404);
  const [, html] = await req('GET', '/api/artifacts/shop.html/versions/1', { token: admin });
  assert.doesNotMatch(html, /<script>bad\(\)/);
  assert.match(html, /\\u003c\/script>/);
  assert.equal((await write({ ...content, queries: [] }))[0], 400);
  assert.equal((await write({ ...content, files: [{ name: 'sales', format: 'url', data: 'https://example.org' }] }))[0], 400);
  assert.equal((await write({ ...content, queries: [{ ...content.queries[0], chart: { type: 'bar', y: 'total' } }] }))[0], 400);
  assert.equal((await write({ ...content, files: [{ name: 'large', format: 'csv', data: 'x'.repeat(1024 * 1024) }] }))[0], 413);
  assert.equal((await write(type.example, '?base=1'))[1].latest_version, 2);
  assert.deepEqual((await req('GET', path + '?v=1', { token: admin }))[1].content, content);
});

test('page types of your own: a type page, pages made from it pinned to its version, and upgraded on request', async () => {
  const bob = (await req('POST', '/api/users', { body: JSON.stringify({ name: 'bob' }), token: admin }))[1].token;
  const publish = (name, template, definition, token = admin, query = '') => req('PUT', `/api/types/${name}${query}`, { token, body: JSON.stringify({ template, definition }) });
  const send = (name, body, token = admin, query = '') => req('PUT', `/api/artifacts/${name}/content${query}`, { token, body: JSON.stringify(body) });
  const T = 'templates/report.html';
  assert.equal((await publish(T, REPORT_TEMPLATE, REPORT_DEFINITION, null))[0], 401);
  let [s, t] = await publish(T, REPORT_TEMPLATE, REPORT_DEFINITION, admin, '?note=first');
  assert.deepEqual([s, t.slug, t.type, t.type_version, t.title, t.tags, t.visibility], [201, T, T, 1, 'Weekly report', ['page-type'], 'public']);
  // The type page is a page: it shows its example, and is listed as a type with its owner.
  assert.match((await req('GET', `/api/artifacts/${T}/versions/1`))[1], /<li>|Search is fuzzy now/);
  let [, list] = await req('GET', '/api/types');
  assert.deepEqual(list.map((x) => [x.name, x.builtin]), [...BUILTIN_TYPE_NAMES.map((name) => [name, true]), [T, false]]);
  const report = list.find((type) => type.name === T);
  assert.deepEqual([report.title, report.version, report.owner, report.template], ['Weekly report', 1, 'admin', undefined]);
  assert.equal((await req('GET', `/api/types/${T}`))[1].template, undefined);
  assert.equal((await req('GET', `/api/types/${T}?template=1`))[1].template, REPORT_TEMPLATE);
  assert.equal((await req('GET', '/api/types/slides'))[1].builtin, true);
  assert.match((await req('GET', '/api/types/nothing.html'))[1].error, /no page type is named 'nothing\.html'/);
  // A page that isn't a type page isn't one, and a type isn't published over it.
  await put('plain.html', '<title>Plain</title><p>p</p>');
  assert.equal((await req('GET', '/api/types/plain.html'))[0], 404);
  assert.match((await publish('plain.html', REPORT_TEMPLATE, REPORT_DEFINITION))[1].error, /is a page already/);
  assert.match((await publish('report.md', REPORT_TEMPLATE, REPORT_DEFINITION))[1].error, /ending in \.html/);

  // Bob makes a page from it; it records the type page's path and version.
  const week = { title: 'Week 49', items: ['Types of your own'] };
  [s, t] = await send('bob/w49.html', { type: T, content: week }, bob);
  assert.deepEqual([s, t.type, t.type_version, t.title, t.tags], [201, T, 1, 'Week 49', ['weekly-report']]);
  assert.deepEqual((await req('GET', '/api/artifacts/bob/w49.html/content', { token: bob }))[1], { name: 'bob/w49.html', version: 1, latest_version: 1, type: T, type_version: 1, content: week });
  assert.match((await send('bob/bad.html', { type: T, content: { title: 'x' } }, bob))[1].error, /content\.items is required/);

  // A new version of the type doesn't move the page: it stays on v1, and v1 content still fits.
  [s, t] = await publish(T, REPORT_TEMPLATE_V2, REPORT_DEFINITION_V2, admin, '?base=1');
  assert.deepEqual([s, t.type_version], [200, 2]);
  assert.equal((await publish(T, REPORT_TEMPLATE_V2, REPORT_DEFINITION_V2, admin, '?base=1'))[0], 409);
  assert.match((await req('GET', `/api/artifacts/${T}/diff`))[1], /"what"/); // what changed is the definition and template
  [s, t] = await send('bob/w49.html', { content: { ...week, items: ['Types of your own', 'Pinning'] } }, bob);
  assert.deepEqual([s, t.latest_version, t.type_version], [200, 2, 1]);
  // Upgrading draws it with v2, whose schema the content must then follow.
  assert.match((await send('bob/w49.html', { content: week, type_version: 'latest' }, bob))[1].error, /content\.items\[0\] must be object/);
  assert.match((await send('bob/w49.html', { content: week, type_version: 3 }, bob))[1].error, /type_version can only be "latest"/);
  [s, t] = await send('bob/w49.html', { content: { title: 'Week 49', items: [{ what: 'Pinning', who: 'bob' }] }, type_version: 'latest' }, bob);
  assert.deepEqual([s, t.latest_version, t.type_version], [200, 3, 2]);
  assert.match((await req('GET', '/api/artifacts/bob/w49.html/versions/3', { token: bob }))[1], /content="templates\/report\.html@2"/);
  // New pages get the newest version. Checking that pin needs no history or content.
  const bundledReport = { type: T, content: REPORT_DEFINITION_V2.example, files: [{ path: 'data.csv', text: 'A' }] };
  const [, receipt] = await send('bob/w50.html', bundledReport, bob, '?summary=1');
  assert.deepEqual([receipt.type_version, receipt.bundled, receipt.versions], [2, true, undefined]);
  const [, meta] = await req('GET', '/api/artifacts/bob/w50.html/content?summary=1', { token: bob });
  assert.deepEqual([meta.type, meta.type_version, meta.files, meta.content], [T, 2, undefined, undefined]);

  // A private type is its owner's alone: not listed for others, and they can't make pages from it.
  await publish('mine/secret.html', REPORT_TEMPLATE, REPORT_DEFINITION, admin, '?visibility=private');
  assert.deepEqual((await req('GET', '/api/types', { token: bob }))[1].map((x) => x.name), [...BUILTIN_TYPE_NAMES, T]);
  assert.deepEqual((await req('GET', '/api/types', { token: admin }))[1].map((x) => x.name), [...BUILTIN_TYPE_NAMES, 'mine/secret.html', T]);
  assert.equal((await req('GET', '/api/types/mine/secret.html', { token: bob }))[0], 404);
  assert.match((await send('bob/s.html', { type: 'mine/secret.html', content: week }, bob))[1].error, /no page type is named 'mine\/secret\.html'/);

  // A trashed type page is no longer offered, but pages already made from it keep drawing with the version they hold.
  await req('DELETE', `/api/artifacts/${T}`, { token: admin });
  assert.deepEqual((await req('GET', '/api/types', { token: bob }))[1].map((x) => x.name), BUILTIN_TYPE_NAMES);
  assert.match((await send('bob/w51.html', { type: T, content: week }, bob))[1].error, /no page type is named/);
  // With the type in trash the next content update works only if the file edit kept the pin.
  const edit = (path) => req('PATCH', '/api/bundles/bob/w50.html', { token: bob,
    body: JSON.stringify({ base_version: 1, changes: [{ op: 'replace', path, text: 'B' }] }) });
  assert.equal((await edit('index.html'))[1].details.code, 'generated_entry');
  assert.equal((await edit('data.csv'))[0], 200);
  [s, t] = await send('bob/w50.html', { content: { title: 'Week 50', items: [] } }, bob);
  assert.deepEqual([s, t.type_version], [200, 2]);
  assert.equal((await req('GET', '/api/bundles/bob/w50.html?path=data.csv', { token: bob }))[1].text, 'B');
  // Server-made copies and restores keep the verified pin. A plain upload has no grant.
  const editor = store.userForToken(bob).id;
  store.duplicate(editor, 'bob/w50.html', 'bob/copy.html');
  const copy = store.find('bob/copy.html');
  assert.deepEqual({ ...store.readVersion(copy, 1).typePin }, { ...store.readVersion(store.find('bob/w50.html'), 1).typePin });
  const original = store.readVersion(copy, 1).source;
  store.putVersion(editor, copy.slug, original);
  assert.equal(store.readVersion(store.find(copy.slug), 2).typePin, null);
  assert.equal((await send(copy.slug, { content: { title: 'copy', items: [] } }, bob))[0], 404);
  store.restoreVersion(editor, copy.slug, 1);
  assert.equal((await send(copy.slug, { content: { title: 'restored', items: [] } }, bob))[0], 200);
  // Gone for good, a pinned page says how to go on.
  await req('DELETE', `/api/artifacts/${T}?purge=1`, { token: admin });
  assert.match((await send('bob/w50.html', { content: { title: 'Week 50', items: [] } }, bob))[1].error, /v2 of the 'templates\/report\.html' type, which is gone: upload the page's HTML/);
});

test('duplicate: a private copy of a page you can read, at v1, with its files; download saves the source', async () => {
  const bob = (await req('POST', '/api/users', { body: JSON.stringify({ name: 'bob' }), token: admin }))[1].token;
  await put('plan.html', '<title>Plan</title><p>one</p>');
  await put('plan.html', '<title>Plan</title><p>two</p>');
  await req('POST', '/api/tags', { token: admin, body: JSON.stringify({ pages: ['plan.html'], add: ['by-hand'] }) });
  const dup = (from, to, token = bob) => req('POST', `/api/artifacts/${from}/duplicate`, { token, body: JSON.stringify({ to }) });
  assert.equal((await dup('plan.html', 'mine/plan.html', null))[0], 401);
  const [s, copy] = await dup('plan.html', 'mine/plan.html');
  assert.deepEqual([s, copy.slug, copy.owner, copy.visibility, copy.latest_version, copy.title], [201, 'mine/plan.html', 'bob', 'private', 1, 'Plan']);
  assert.equal(copy.versions[0].note, 'copied from plan.html v2');
  assert.deepEqual(copy.tags, []); // tags added by hand, comments and views stay with the original
  assert.match((await req('GET', '/api/artifacts/mine%2Fplan.html/versions/1', { token: bob }))[1], /<p>two<\/p>/);
  assert.equal((await req('GET', '/api/artifacts/plan.html'))[1].latest_version, 2); // the original is untouched
  // Never a new version of a page that's there, the copier's own included; and the kind of page stays.
  assert.equal((await dup('plan.html', 'mine/plan.html'))[0], 409);
  assert.equal((await dup('plan.html', 'plan.html', admin))[0], 409);
  assert.equal((await dup('plan.html', 'mine/plan.md'))[0], 400);
  assert.equal((await dup('plan.html', ''))[0], 400);
  // Only what the copier can read.
  await put('secret.html', '<p>secret</p>', admin, '?visibility=private');
  assert.equal((await dup('secret.html', 'mine/secret.html'))[0], 404);
  assert.equal((await dup('secret.html', 'secret-2.html', admin))[0], 201);
  // A published folder is copied whole.
  const files = Object.entries({ 'index.html': '<title>Site</title><script src="js/main.js"></script>', 'js/main.js': 'hello' })
    .map(([path, data]) => ({ path, base64: Buffer.from(data).toString('base64') }));
  await req('PUT', '/api/bundles/site.html', { token: admin, body: JSON.stringify({ files }) });
  assert.equal((await dup('site.html', 'mine/site.html'))[0], 201);
  const shared = (await req('GET', '/api/artifacts/mine%2Fsite.html', { token: bob }))[1].share_url;
  const dirOf = (await req('GET', shared))[1].match(/<base href="([^"]+\/)index\.html">/)[1];
  assert.equal((await req('GET', dirOf + 'js/main.js'))[1], 'hello');

  const [, source, h] = await req('GET', '/api/artifacts/plan.html/versions/1?download=1');
  assert.match(source, /<p>one<\/p>/);
  assert.equal(h.get('content-disposition'), `attachment; filename="plan.html"; filename*=UTF-8''plan.html`);
  assert.match(h.get('content-type'), /^text\/plain/); // never run as a page of this origin
  assert.equal((await req('GET', '/api/artifacts/plan.html/versions/1'))[2].get('content-disposition'), null);
});

test('random: a page you can see, never the one you are on unless it is the only one', async () => {
  const go = async (query = '', token) => {
    const r = await fetch(`${base}/random${query}`, { redirect: 'manual', headers: token ? { Authorization: `Bearer ${token}` } : {} });
    assert.equal(r.status, 302, query);
    assert.equal(r.headers.get('cache-control'), 'no-store');
    return r.headers.get('location');
  };
  const many = async (query, token) => {
    const seen = new Set();
    for (let i = 0; i < 60; i++) seen.add(await go(query, token));
    return [...seen].sort();
  };
  assert.equal(await go(), '/'); // nothing to pick yet: the home page says so
  await put('a.html', '<title>A</title><meta name="category" content="trips">');
  await put('b.md', '# B');
  await put('guide/c.md', '# C');
  await put('Über.md', '# Über');
  await put('hidden.html', '<p>x</p>', admin, '?visibility=private');
  await put('gone.html', '<p>x</p>');
  await req('DELETE', '/api/artifacts/gone.html', { token: admin });
  assert.deepEqual(await many(''), ['/guide/c.md', '/pages/%C3%9Cber.md', '/pages/a.html', '/pages/b.md']); // never private or trashed
  assert.ok((await many('', admin)).includes('/pages/hidden.html')); // your own private pages, with your token
  assert.ok(!(await many('?not=a.html')).includes('/pages/a.html'));
  assert.ok(!(await many('?not=A.HTML')).includes('/pages/a.html')); // names match as reads match them
  assert.equal(await go('?category=trips&not=a.html'), '/pages/a.html'); // the only page with that tag: it, even so
  assert.deepEqual(await many('?folder=guide'), ['/guide/c.md']);
  assert.equal(await go('?folder=empty'), '/empty/'); // a folder with nothing in it: its page says so
  assert.equal((await fetch(`${base}/random?folder=..`, { redirect: 'manual' })).status, 400);
  assert.equal((await put('random', '<p>x</p>'))[0], 400); // reserved, as a name and as a folder
  assert.equal((await put('random/x.md', '# x'))[0], 400);
  assert.equal((await put('random.html', '<p>a page about chance</p>'))[0], 201); // a file name is fine, at its own address
  assert.match((await req('GET', '/random.html'))[1], /a page about chance/);
});

test('notes are pages of the site: sidebars, footer and stylesheet; previews without them; HTML pages never wrapped', async () => {
  await put('Note.md', '# Note\n\nHello');
  await put('raw.html', '<p>my own html</p>');
  const [, note] = await req('GET', '/pages/Note');
  assert.match(note, /<style>[^<]*\.sidebar \{[^<]*\.article-title/s); // the site's styles and the note's, inlined
  assert.match(note, /<header class="topbar">[^]*<a class="brand" href="\/\?home=1" target="_top">HTML Server<\/a>[^]*<\/header><aside class="sidebar left" id="left-sidebar">/);
  assert.match(note, /<details class="explorer" open>[^]*<a href="\/pages\/Note.md" target="_top" class="on" aria-current="page"><svg[^]*?<\/svg>Note<\/a>/);
  assert.match(note, /<aside class="sidebar right" aria-label="On this page">/);
  assert.match(note, /<footer class="site-foot">/);
  assert.match(note, /<a href="\/history\/Note.md" target="_top">history<\/a>/);
  assert.match(note, /<span>Copy markdown<\/span>/);
  assert.equal(JSON.parse(note.match(/<script id="page-source" type="application\/json">([^<]*)<\/script>/)[1]), '# Note\n\nHello'); // what it copies
  const dark = await (await fetch(`${base}/pages/Note`, { headers: { cookie: 'theme=dark' } })).text();
  assert.match(dark, /<html lang="en" data-theme="dark">/); // the switch's choice reaches sandboxed notes by cookie
  // So does a hidden sidebar; the button that hides it is in the top bar, so it stays put.
  const hidden = async (cookie) => (await (await fetch(`${base}/pages/Note`, { headers: { cookie } })).text()).match(/<html[^>]*>/)[0];
  assert.equal(await hidden('theme=dark; sidebar=hidden'), '<html lang="en" data-theme="dark" data-sidebar="hidden">');
  assert.equal(await hidden('sidebar=shown'), '<html lang="en">');
  assert.equal(await hidden('sidebar=hiddenx'), '<html lang="en">');
  assert.match(note, /<header class="topbar"><a class="skip-link" href="#main-content">Skip to content<\/a><button type="button" class="icon-btn sidebar-toggle" data-sidebar-toggle aria-controls="left-sidebar" aria-expanded="true"\s+aria-label="Hide the sidebar" title="Hide the sidebar"><svg[^]*?<\/button><a class="brand"/);
  assert.match(note, /localStorage.getItem\('sidebar'\)==='hidden'\)r.dataset.sidebar='hidden'/); // pages that can read storage: read in <head>
  const [, preview] = await req('GET', '/pages/Note?preview=1');
  assert.doesNotMatch(preview, /class="sidebar|<footer class="site-foot"/);
  assert.match(preview, /<h1 class="article-title">Note<\/h1>/);
  const [, raw] = await req('GET', '/pages/raw.html');
  assert.doesNotMatch(raw, /class="site"|style\.css/);
});

// --- From the deep review (0.8.0): one resolver, links worked out on writes, exact names
// for writes, private assets, and the smaller fixes. Each test names what it guards.


test('links: a trashed page or one the viewer can\'t see never shadows the page a link means', async () => {
  const bob = (await req('POST', '/api/users', { body: '{"name":"bob"}', token: admin }))[1].token;
  await put('x.html', '<title>Old x</title>');
  await put('x.md', '# New x');
  await put('y.html', '<title>Bob\'s private y</title>', bob, '?visibility=private');
  await put('y.md', '# Public y');
  await put('Hub.md', '# Hub\n\nSee [[x]] and [[y]].');
  await req('DELETE', '/api/artifacts/x.html', { token: admin }); // x.html would win [[x]], but it's trashed

  const [, hub] = await req('GET', '/pages/Hub.md');
  assert.match(hub, /<a class="wikilink" href="\/pages\/x.md">x<\/a>/); // not "not written yet"
  assert.match(hub, /<a class="wikilink" href="\/pages\/y.md">y<\/a>/); // bob's private y.html isn't anyone else's
  assert.deepEqual(await graphEdges(), ['Hub.md>x.md', 'Hub.md>y.md']);
  assert.deepEqual(backlinksOf('x.md'), ['Hub.md']);
  assert.match((await req('GET', '/pages/x'))[1], /New x/); // the URL too

  await req('POST', '/api/artifacts/x.html/restore', { token: admin }); // back: x.html is what [[x]] means again
  assert.deepEqual(await graphEdges(), ['Hub.md>x.html', 'Hub.md>y.md']);
  assert.deepEqual(backlinksOf('x.md'), []);
  assert.deepEqual(await graphEdges(bob), ['Hub.md>x.html', 'Hub.md>y.html']); // bob sees his own y.html, which [[y]] means first
});

test('links: aliases count for backlinks and the graph; a folder link means only its page', async () => {
  await put('Weekly-Review.md', '---\naliases: [WR]\n---\n# Weekly Review');
  await put('Monday.md', '# Monday\n\nFiled under [[WR]].');
  assert.deepEqual(backlinksOf('Weekly-Review.md'), ['Monday.md']);
  assert.deepEqual(await graphEdges(), ['Monday.md>Weekly-Review.md']);

  // [[plugins/Backlinks]] means plugins-Backlinks.md, and only it: not every page named Backlinks.
  await put('plugins-Backlinks.md', '# Backlinks (plugin)', admin, '?name=backlinks&path=plugins/Backlinks.md');
  await put('features-Backlinks.md', '# Backlinks (feature)', admin, '?name=backlinks&path=features/Backlinks.md');
  await put('Index.md', '# Index\n\nSee [[plugins/Backlinks]].');
  assert.deepEqual(backlinksOf('plugins-Backlinks.md'), ['Index.md']);
  assert.deepEqual(backlinksOf('features-Backlinks.md'), []);
  // Its bare name is the fallback, as when rendering: with plugins-Backlinks.md gone, the shortest other one.
  await req('DELETE', '/api/artifacts/plugins-Backlinks.md', { token: admin });
  assert.deepEqual(backlinksOf('features-Backlinks.md'), ['Index.md']);
  // A tag link is a tag, not a page called "emitter".
  await put('emitter.md', '# Emitter');
  await put('Tags.md', '# Tags\n\n[[tags/plugin/emitter]]');
  assert.deepEqual(backlinksOf('emitter.md'), []);
});

test('links are worked out on writes: a page made, renamed or aliased later is found without re-saving the linker', async () => {
  await put('Plan.md', '# Plan\n\nNext: [[Later]], [[Nick]] and [[sub/Thing]].');
  assert.deepEqual(await graphEdges(), []);
  await put('Later.md', '# Later'); // made after the link to it
  await put('Somebody.md', '---\naliases: [Nick]\n---\n# Somebody'); // answers to an alias
  await put('notes-Thing.md', '# Thing', admin, '?name=thing&path=notes/Thing.md'); // by bare name, from a folder
  assert.deepEqual(await graphEdges(), ['Plan.md>Later.md', 'Plan.md>Somebody.md', 'Plan.md>notes-Thing.md']);
  await put('Somebody.md', '# Somebody'); // drops the alias
  assert.deepEqual(await graphEdges(), ['Plan.md>Later.md', 'Plan.md>notes-Thing.md']);
  await put('sub-Thing.md', '# The sub thing', admin, '?name=thing&path=sub/Thing.md'); // the exact folder path wins
  assert.deepEqual(await graphEdges(), ['Plan.md>Later.md', 'Plan.md>sub-Thing.md']);
  await req('DELETE', '/api/artifacts/Later.md', { token: admin });
  await req('DELETE', '/api/artifacts/Later.md?purge=1', { token: admin });
  assert.deepEqual(await graphEdges(), ['Plan.md>sub-Thing.md']);
  assert.match((await req('GET', '/pages/Plan.md'))[1], /wikilink missing[^>]*>Later</);
});

test('graph, explorer and previews are worked out once per change: every write bumps the site revision', async () => {
  await put('a.md', '# A\n\n[[b]]');
  await put('b.md', '# B');
  const r0 = store.revision;
  const g = store.graph(null, { views: false });
  assert.equal(store.graph(null, { views: false }).nodes, g.nodes); // the same nodes: kept, not worked out again
  assert.equal(store.explorer(null), store.explorer(null));
  await req('POST', '/api/artifacts/b.md/visibility?to=private', { token: admin });
  assert.ok(store.revision > r0);
  assert.notEqual(store.graph(null, { views: false }).nodes, g.nodes);
  assert.deepEqual(await graphEdges(), []); // b.md is private now: no edge for anonymous viewers
  for (const write of [
    () => req('POST', '/api/tags', { token: admin, body: '{"pages":["a.md"],"add":["x"]}' }),
    () => req('POST', '/api/artifacts/a.md/pin', { token: admin }),
    () => req('PUT', '/api/assets/pic.png', { body: PNG, token: admin }),
    () => req('DELETE', '/api/artifacts/a.md', { token: admin }),
  ]) {
    const before = store.revision;
    await write();
    assert.ok(store.revision > before, String(write));
  }
});

test('writes use exact names: a near miss is refused, naming the page it may mean', async () => {
  const bob = (await req('POST', '/api/users', { body: '{"name":"bob"}', token: admin }))[1].token;
  await put('plugins-Backlinks.md', '# Backlinks', admin, '?name=backlinks&path=plugins/Backlinks.md');
  await put('report.html', '<title>Report</title>');
  let [s, e] = await req('DELETE', '/api/artifacts/backlinks', { token: admin });
  assert.deepEqual([s, e.error], [404, "no page is named 'backlinks'; did you mean 'plugins-Backlinks.md'?"]);
  assert.equal(store.find('plugins-Backlinks.md').state, 'active'); // untouched
  for (const [method, path] of [['POST', '/api/artifacts/report/visibility?to=private'], ['POST', '/api/artifacts/report/pin'],
    ['POST', '/api/artifacts/report/versions/1/restore'], ['POST', '/api/artifacts/report/restore'], ['DELETE', '/api/artifacts/Report.html']]) {
    [s, e] = await req(method, path, { token: admin });
    assert.deepEqual([s, e.error], [404, "no page is named 'report'; did you mean 'report.html'?".replace("'report'", `'${path.split('/')[3]}'`)], path);
  }
  assert.match((await req('POST', '/api/tags', { token: admin, body: '{"pages":["report"],"add":["x"]}' }))[1].results[0].error, /did you mean 'report.html'/);
  // A new name that another page answers to: refused, so "report" can't become a second, public page.
  [s, e] = await put('report', '<p>meant to update report.html</p>');
  assert.equal(s, 409);
  assert.match(e.error, /no page is named 'report', but 'report.html' answers to that name: did you mean 'report.html'\?/);
  assert.equal((await put('REPORT.HTML', '<p>x</p>'))[0], 409); // case alone
  assert.equal((await put('backlinks', '<p>x</p>'))[0], 409); // a note's file name
  assert.equal(store.find('report').slug, 'report.html'); // nothing new was made
  assert.equal((await put('report.html', '<p>v2</p>'))[0], 200); // the exact name works
  // Someone else's private page: taken, but not whose.
  await put('diary.html', '<p>private</p>', bob, '?visibility=private');
  [s, e] = await put('diary.html', '<p>x</p>');
  assert.deepEqual([s, e.error], [409, "'diary.html' is taken; pick another file name"]);
  await put('open.html', '<p>public</p>', bob);
  assert.match((await put('open.html', '<p>x</p>'))[1].error, /taken by bob/); // a page you can see: its owner is no secret
});

test('a version from `put` or a restore keeps the bare name sync gave the page, so [[ShortName]] still finds it', async () => {
  await put('plugins-Backlinks.md', '# Backlinks v1', admin, '?name=backlinks&path=plugins/Backlinks.md');
  await put('plugins-Backlinks.md', '# Backlinks v2'); // a plain upload: no ?name=
  await req('POST', '/api/artifacts/plugins-Backlinks.md/versions/1/restore', { token: admin });
  assert.equal(store.find('plugins-Backlinks.md').name_key, 'backlinks');
  await put('Uses.md', '# Uses\n\n[[Backlinks]]');
  assert.match((await req('GET', '/pages/Uses.md'))[1], /<a class="wikilink" href="\/pages\/plugins-Backlinks.md">Backlinks<\/a>/);
});

test('Markdown links to other files of a synced folder go to their pages, #sections kept', async () => {
  await put('finance-profile.md', '# Profile\n\n## Savings', admin, '?name=profile&path=finance/profile.md');
  await put('finance.md', '# Finance', admin, '?name=finance&path=finance/index.md');
  await put('health-README.md', '# Health\n\nSee [the profile](../finance/profile.md#savings), [finance](../finance/index.md),'
    + ' [from the top](/finance/profile.md), [a sibling](other.md) and [100%](100%.md).', admin, '?name=readme&path=health/README.md');
  const [s, page] = await req('GET', '/pages/health-README.md');
  assert.equal(s, 200); // a stray % is no error
  assert.match(page, /<a href="\/pages\/finance-profile.md#savings">the profile<\/a>/);
  assert.match(page, /<a href="\/pages\/finance.md">finance<\/a>/); // a folder's index.md is the folder's page
  assert.match(page, /<a href="\/pages\/finance-profile.md">from the top<\/a>/);
  assert.match(page, /<a href="\/health\/other.md">a sibling<\/a>/); // not written yet: where it would be
  assert.deepEqual(backlinksOf('finance-profile.md'), ['health-README.md']);
  assert.deepEqual(await graphEdges(), ['health-README.md>finance-profile.md', 'health-README.md>finance.md']);
});

test('notes and pages in any script: Unicode names upload, link and serve', async () => {
  let [s, a] = await put(encodeURIComponent('Über-uns.md'), '# Über uns');
  assert.deepEqual([s, a.slug], [201, 'Über-uns.md']);
  [s, a] = await put(encodeURIComponent('日本語-メモ.md'), '# メモ\n\n[[Über uns]]');
  assert.equal(s, 201);
  const [, page] = await req('GET', `/pages/${encodeURIComponent('日本語-メモ.md')}`);
  assert.match(page, /<a class="wikilink" href="\/pages\/Über-uns.md">Über uns<\/a>/);
  assert.deepEqual(backlinksOf('Über-uns.md'), ['日本語-メモ.md']);
  assert.equal((await req('GET', `/pages/${encodeURIComponent('über-uns')}`))[0], 200); // any case, no extension
});

test('assets are served only to those who may see them', async () => {
  const bob = (await req('POST', '/api/users', { body: '{"name":"bob"}', token: admin }))[1].token;
  await req('PUT', '/api/assets/secret.png', { body: PNG, token: admin });
  await req('PUT', '/api/assets/shared.pdf', { body: Buffer.from('%PDF-1.4 shared'), token: admin });
  const [, priv] = await put('Private.md', '# Private\n\n![[secret.png]] and [[shared.pdf]]', admin, '?visibility=private');
  const get = (name, opts) => req('GET', `/assets/${name}`, { raw: true, ...opts });

  assert.equal((await get('secret.png'))[0], 404); // only a private page shows it
  assert.equal((await get('secret.png', { token: bob }))[0], 404);
  assert.equal((await get('secret.png', { token: admin }))[0], 200); // its uploader
  const share = priv.share_url.slice(3);
  assert.equal((await get(`secret.png?from=${share}`))[0], 200); // through the private page's share link
  assert.match((await req('GET', priv.share_url))[1], /href="\/assets\/shared.pdf\?from=[\w-]+"/); // which its links carry
  assert.equal((await get(`secret.png?from=nope`))[0], 404);

  // An HTML page's files load the same way: its links to them carry the page's share id, a public page's don't.
  await req('PUT', '/api/assets/chart.png', { body: PNG, token: admin });
  const [, html] = await put('private-board.html', '<title>Board</title><img src="/assets/chart.png">', admin, '?visibility=private');
  const htmlShare = html.share_url.slice(3);
  assert.ok((await req('GET', `${html.share_url}?raw=1`))[1].includes(`<img src="/assets/chart.png?from=${htmlShare}">`));
  assert.equal((await get(`chart.png?from=${htmlShare}`))[0], 200);
  assert.equal((await get('chart.png'))[0], 404);
  assert.equal((await get(`secret.png?from=${htmlShare}`))[0], 404); // only the files that page shows
  await put('open-board.html', '<title>Open</title><img src="/assets/shared.pdf">', bob);
  assert.ok((await req('GET', '/open-board.html?raw=1'))[1].includes('<img src="/assets/shared.pdf">'));

  // Naming someone else's file in your own public page doesn't publish it, or show it there.
  const [, bobs] = await put('Bobs.md', '# Bob\n\n![[secret.png]]', bob);
  assert.equal((await get('secret.png'))[0], 404);
  assert.match((await req('GET', bobs.url))[1], /<span class="embed missing" title="Not uploaded">secret.png<\/span>/);
  // A public page of the uploader's that shows it does.
  await put('Public.md', '# Public\n\n[[shared.pdf]]');
  assert.equal((await get('shared.pdf'))[0], 200);
  assert.equal((await get('secret.png'))[0], 404);

  // The list: your own assets; an admin sees all; nobody anonymously.
  await req('PUT', '/api/assets/bobs.png', { body: PNG, token: bob });
  assert.deepEqual((await req('GET', '/api/assets', { token: bob }))[1].map((x) => x.name), ['bobs.png']);
  assert.deepEqual((await req('GET', '/api/assets', { token: admin }))[1].map((x) => x.name), ['bobs.png', 'chart.png', 'secret.png', 'shared.pdf']);
  assert.equal((await req('GET', '/api/assets'))[0], 401);
});

test('rendering an untrusted note never lends it the viewer\'s private data, even with a bearer token', async () => {
  const owner = store.userForToken(store.createUser('note-author')).id;
  const viewer = store.userForToken(admin).id;
  store.putVersion(viewer, 'secret.md', Buffer.from('# Private title canary\n\nPrivate preview canary\n\n[[untrusted]]'), { visibility: 'private' });
  const secret = Buffer.from('<svg>Private asset canary</svg>');
  const allowed = Buffer.from('<svg>Authorized page asset</svg>');
  store.putAsset(viewer, 'secret.svg', secret);
  store.putAsset(owner, 'allowed.svg', allowed);
  const source = Buffer.from('# Untrusted\n\n[[secret]] ![[secret.svg]] ![[allowed.svg]]');
  store.putVersion(owner, 'untrusted.md', source, { visibility: 'private' });
  const shared = store.describe('untrusted.md', owner);
  store.putVersion(owner, 'untrusted.md', Buffer.concat([source, Buffer.from('\n\nVersion two')]));
  const leaked = /Private title canary|Private preview canary/;
  for (const token of [undefined, admin]) {
    for (const path of [shared.share_url, shared.share_url + '?v=1', shared.share_url + '?preview=1']) {
      const [status, body] = await req('GET', path, { token });
      assert.equal(status, 200);
      assert.doesNotMatch(body, leaked);
      assert.ok(!body.includes(secret.toString('base64')), 'no viewer-owned asset is inlined');
      assert.ok(body.includes(allowed.toString('base64')), 'the page keeps its authorized private asset');
    }
  }
  // Trusted site navigation still shows the viewer their own private pages.
  assert.match((await req('GET', '/', { token: admin }))[1], /Private title canary/);
});

test('responses: nosniff on text, Vary always, the site icon at favicon.ico, robots.txt answered without a lookup', async () => {
  await put('page.html', '<p>tiny</p>');
  for (const path of ['/api/tags', '/pages/page.html', '/docs.md', '/_static/style.css']) {
    const [, , h] = await req('GET', path);
    assert.equal(h.get('x-content-type-options'), 'nosniff', path);
    // Also when this response wasn't gzipped; a page also comes as Markdown when asked (Accept).
    assert.equal(h.get('vary'), path === '/pages/page.html' ? 'Accept-Encoding, Accept' : 'Accept-Encoding', path);
  }
  const [s, body, h] = await req('GET', '/robots.txt');
  assert.deepEqual([s, body, h.get('cache-control')], [404, { error: 'not found' }, 'public, max-age=86400']);
  const icon = await fetch(`${base}/favicon.ico`);
  assert.deepEqual([icon.status, icon.headers.get('content-type'), icon.headers.get('cache-control')], [200, 'image/svg+xml', 'public, max-age=86400']);
  assert.match(await icon.text(), /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg"/);
  assert.equal((await req('GET', '/assets/x.png', { raw: true }))[2].get('vary'), 'Accept-Encoding'); // not text, still Vary
});

test('a framed page with no <head> keeps its doctype first (no quirks mode)', async () => {
  await put('bare.html', '<!doctype html><p>no head here</p>');
  const r = await fetch(`${base}/pages/bare.html?embed=1`, { headers: { 'user-agent': BROWSER } });
  assert.match(await r.text(), /^<!doctype html>(?:<script data-html-server-history>[^]*?<\/script>)?<meta name="responsive-embedded-sizing" content="allow-origins=\*"><p>no head here/);
});

test('tagging checks the 20-tag limit before writing anything', async () => {
  const many = Array.from({ length: 19 }, (_, i) => `t${i}`);
  await put('full.html', '<p>x</p>');
  await req('POST', '/api/tags', { token: admin, body: JSON.stringify({ pages: ['full.html'], add: many }) });
  const [, r] = await req('POST', '/api/tags', { token: admin, body: JSON.stringify({ pages: ['full.html'], add: ['a1', 'a2'] }) });
  assert.match(r.results[0].error, /at most 20 tags per page/);
  assert.equal((await req('GET', '/api/artifacts/full.html'))[1].tags.length, 19); // nothing was added
});

// Stats, usage and visits count the server's local days, which start hours before or after
// UTC's and can be 23 or 25 hours long; CI's runners are in UTC. So the tests of them run
// once in each of these zones, with its clock changes in 2026: `back`, the Sunday the clocks
// go back (25 hours long), and `forward`, the Sunday they go forward (23 hours). UTC has
// none; its dates are plain days.
const ZONES = [
  { tz: 'UTC', back: '2026-11-01', forward: '2026-03-08' },
  { tz: 'America/Los_Angeles', back: '2026-11-01', forward: '2026-03-08' }, // behind UTC
  { tz: 'Pacific/Auckland', back: '2026-04-05', forward: '2026-09-27' }, // ahead (+13 in its summer), southern hemisphere
];
/** A test run once per zone in ZONES, with process.env.TZ set to it (Node's dates and SQLite's 'localtime' follow). */
function zoneTest(name, fn) {
  for (const zone of ZONES) {
    test(`${name} [TZ=${zone.tz}]`, async (t) => {
      const before = process.env.TZ;
      process.env.TZ = zone.tz;
      t.after(() => { if (before === undefined) delete process.env.TZ; else process.env.TZ = before; });
      await fn(t, zone);
    });
  }
}
/** The day `n` days after a YYYY-MM-DD day (before it, when n < 0). */
const addDays = (day, n) => { const d = new Date(`${day}T00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
/** Seconds since 1970 for a local time ("2026-11-01T23:30"), read in the current zone. */
const at = (local) => new Date(local).getTime() / 1000;

zoneTest('stats: each of the last 30 days once across a DST change, counted from local midnight', async (t, { back, forward }) => {
  await put('seen.html', '<p>x</p>');
  const id = store.find('seen.html').id;
  const view = (local, visitor) => store.run("INSERT INTO views (artifact_id, n, at, visitor, via) VALUES (?, 1, ?, ?, 'url')", id, at(local), visitor);
  const first = addDays(back, -29);
  view(`${addDays(first, -1)}T23:45`, 'a'); // a 31st day back
  view(`${first}T00:15`, 'b'); // still the day before in UTC, east of it
  view(`${back}T23:15`, 'c'); // already tomorrow in UTC, west of it
  t.mock.timers.enable({ apis: ['Date'], now: new Date(`${back}T23:30`) }); // the day the clocks go back: 25 hours long
  const s = store.stats(null);
  const days = s.views_by_day.map((d) => d.day);
  assert.equal(new Set(days).size, 30);
  assert.deepEqual([days[0], days.at(-1)], [first, back]);
  assert.equal(s.totals.views_recent, 2); // from midnight on the first day, not 30 × 24 hours before now
  assert.deepEqual([s.views_by_day[0].views, s.views_by_day.at(-1).views], [1, 1]); // each on its local day
  t.mock.timers.setTime(new Date(`${addDays(forward, 1)}T00:30`).getTime()); // just after midnight following a 23-hour day
  assert.deepEqual(store.stats(null, { days: 3 }).views_by_day.map((d) => d.day), [addDays(forward, -1), forward, addDays(forward, 1)]);
});

zoneTest('stats: uploads count in the local week they were made, from Monday midnight', async (t, { back }) => {
  const monday = addDays(back, 1); // `back` is a Sunday: the 25-hour day ends the week before this one
  for (let i = 1; i <= 4; i++) await put('weekly.md', `# Weekly\n\nversion ${i}`);
  const made = [`${addDays(back, -7)}T23:55`, `${addDays(back, -6)}T00:05`, `${back}T23:55`, `${monday}T00:05`];
  made.forEach((local, i) => store.run('UPDATE versions SET created_at = ? WHERE n = ?', at(local), i + 1));
  t.mock.timers.enable({ apis: ['Date'], now: new Date(`${monday}T09:00`) });
  assert.deepEqual(store.stats(null).uploads_by_week.slice(-3), [
    { week: addDays(back, -13), versions: 1 }, { week: addDays(back, -6), versions: 2 }, { week: monday, versions: 1 }]);
});

zoneTest('stats: Popular counts visits (each visitor once a day per page) over the weeks picked', async (t, { back }) => {
  const today = addDays(back, 2), ago = (n) => addDays(today, -n); // the 2 weeks back cross the DST change
  for (const name of ['reloaded.html', 'shared.html', 'older.html', 'edge.html']) await put(name, `<title>${name}</title>`);
  await put('mine.html', '<title>mine.html</title>', admin, '?visibility=private');
  const view = (slug, local, visitor) => store.run("INSERT INTO views (artifact_id, n, at, visitor, via) VALUES (?, 1, ?, ?, 'url')",
    store.find(slug).id, at(local), visitor); // visitor: the day's hash, so a new one each day
  for (let i = 0; i < 5; i++) view('reloaded.html', `${today}T09:00`, 'me'); // one visitor, reloading: one visit
  view('shared.html', `${ago(1)}T09:00`, 'a');
  view('shared.html', `${today}T09:00`, 'b');
  for (const v of ['c', 'd', 'e']) view('older.html', `${ago(19)}T12:00`, v); // 3 weeks back
  view('edge.html', `${ago(13)}T00:00`, 'f'); // the first moment of the last 2 weeks (14 days, today the last)
  view('edge.html', `${ago(14)}T23:59`, 'g'); // the minute before
  for (const v of ['h', 'i', 'j', 'k']) view('mine.html', `${today}T09:00`, v); // private: in the owner's list only
  t.mock.timers.enable({ apis: ['Date'], now: new Date(`${today}T10:00`) });
  const popular = (weeks, viewer = null) => store.stats(viewer, { popular: weeks }).popular.pages.map((p) => `${p.slug} ${p.visits}/${p.views}`);
  assert.deepEqual(popular(2), ['shared.html 2/2', 'reloaded.html 1/5', 'edge.html 1/1']); // visits first, then views
  assert.deepEqual(store.stats(null).popular.pages.length, 3); // 2 weeks unless asked
  assert.deepEqual(popular(1), ['shared.html 2/2', 'reloaded.html 1/5']);
  assert.deepEqual(popular(4), ['older.html 3/3', 'edge.html 2/2', 'shared.html 2/2', 'reloaded.html 1/5']);
  assert.deepEqual(popular(null), popular(4)); // all time
  assert.equal(popular(2, store.userForToken(admin).id)[0], 'mine.html 4/4');
});

test('stats: ?weeks= picks the Popular period on the page and in the API', async () => {
  await put('a.html', '<title>Alpha</title>');
  await req('GET', '/pages/a.html');
  for (const bad of ['0', '521', 'soon', '-1', '1.5']) {
    assert.equal((await req('GET', `/api/stats?weeks=${bad}`))[0], 400, bad);
    assert.equal((await req('GET', `/stats?weeks=${bad}`))[0], 400, bad);
  }
  assert.equal((await req('GET', '/api/stats?weeks=all'))[1].popular.weeks, null);
  const [, s] = await req('GET', '/api/stats?weeks=3');
  assert.deepEqual([s.popular.weeks, s.popular.pages.map((p) => p.slug)], [3, ['a.html']]);
  const [, three] = await req('GET', '/stats?weeks=3'); // any number of weeks, shown among the choices
  assert.match(three, /<option value="2">Last 2 weeks<\/option><option value="3" selected>Last 3 weeks<\/option><option value="4">/);
  assert.match(three, /<option value="1">Last week<\/option>/);
  assert.match(three, /<option value="all">All time<\/option><\/select><noscript><button>Show<\/button><\/noscript><\/form>/);
  assert.match((await req('GET', '/stats?weeks=all'))[1], /<option value="all" selected>All time<\/option>/);
  store.run('DELETE FROM views');
  assert.match((await req('GET', '/stats'))[1], /<p class="empty">No views in the last 2 weeks.<\/p>/);
  assert.match((await req('GET', '/stats?weeks=1'))[1], /<p class="empty">No views in the last week.<\/p>/);
  assert.match((await req('GET', '/stats?weeks=all'))[1], /<p class="empty">No views yet.<\/p>/);
});

zoneTest('usage: calls count on their local day, kept in detail or folded into daily totals, and today shows in the morning too', async (t, { back }) => {
  const today = addDays(back, 1), old = addDays(today, -100); // the morning after the 25-hour day; a day past the 90 kept in detail
  const call = (client, local) => store.run('INSERT INTO api_calls (at, client, method, route, status) VALUES (?, ?, ?, ?, ?)',
    at(local), client, 'GET', '/api/tags', 200);
  t.mock.timers.enable({ apis: ['Date'], now: new Date(`${today}T09:00`) });
  store.recordApiCall({ client: 'cli', name: 'ls', method: 'GET', route: '/api/artifacts', status: 200 });
  call('mcp', `${today}T00:05`);
  call('browser', `${back}T23:55`);
  call('http', `${old}T00:05`);
  call('http', `${old}T23:55`);
  store.rollUpApiCalls(Date.now() / 1000 - 90 * 86400);
  assert.deepEqual(store.all('SELECT day, client, calls FROM api_calls_daily').map((r) => ({ ...r })), [{ day: old, client: 'http', calls: 2 }]);
  const u = store.usage({ days: 30 });
  assert.equal(u.series.length, 30); // its days were compared as times, so before noon today was left off
  assert.deepEqual(u.series.slice(-2), [
    { period: back, mcp: 0, cli: 0, browser: 1, http: 0 },
    { period: today, mcp: 1, cli: 1, browser: 0, http: 0 }]);
  assert.deepEqual(store.usage({ days: 120 }).series.find((p) => p.period === old), { period: old, mcp: 0, cli: 0, browser: 0, http: 2 });
});

zoneTest('retention: compare adjacent periods and exact return days across calls and views', async (t, { back }) => {
  const today = addDays(back, 1);
  t.mock.timers.enable({ apis: ['Date'], now: new Date(`${today}T09:00`) });
  store.setTrackPeople('on');
  const [a, b, c, d] = ['ann', 'bob', 'cal', 'dee'].map((name) => store.userForToken(store.createUser(name)).id);
  store.putVersion(a, 'seen.md', Buffer.from('# Seen'));
  const page = store.find('seen.md').id;
  const call = (id, ago) => store.run("INSERT INTO api_calls (at, client, method, route, status, user_id) VALUES (?, 'cli', 'GET', '/api/tags', 200, ?)",
    at(`${addDays(today, -ago)}T00:05`), id);
  const view = (id, ago) => store.run("INSERT INTO views (artifact_id, n, at, visitor, via, viewer_id) VALUES (?, 1, ?, 'same', 'url', ?)",
    page, at(`${addDays(today, -ago)}T23:55`), id);

  call(a, 31); view(a, 30); view(a, 24); call(a, 1); view(a, 1); // all three, twice on day 30
  view(b, 60); call(b, 30); // day 30 just inside the last 30 complete days, no activity this period
  view(c, 8); call(c, 7); view(c, 2); // returned on day 1 and day 6, not day 7
  call(d, 7); call(d, 0); // day 7 is still in progress
  call(null, 40); view(null, 1);

  const u = store.usage({ days: 30 });
  assert.equal(u.totals.unique_users, 3);
  assert.deepEqual(u.retention.period, {
    previous_start: addDays(today, -59), previous_end: addDays(today, -30),
    current_start: addDays(today, -29), current_end: today,
    previous_users: 2, retained_users: 1, rate: 0.5,
  });
  assert.deepEqual(u.retention.by_day.map((r) => [r.day, r.first_seen_start, r.first_seen_end, r.eligible_users, r.retained_users, r.rate]), [
    [1, addDays(today, -31), addDays(today, -2), 3, 2, 2 / 3],
    [7, addDays(today, -37), addDays(today, -8), 2, 1, 0.5],
    [30, addDays(today, -60), addDays(today, -31), 2, 2, 1],
  ]);
  const one = store.usage({ days: 1 });
  assert.equal(one.retention.period.rate, 0); // yesterday's user didn't come back today
  assert.equal(one.retention.by_day[0].rate, null); // no day 1 fell yesterday
  assert.equal(one.retention.by_day[1].rate, 0);
  const all = store.usage({ days: null });
  assert.equal(all.retention.period, null);
  assert.equal(all.retention.by_day[0].first_seen_start, null);
  assert.equal(all.retention.by_day[0].eligible_users, 4);
  assert.equal(all.totals.unique_users, 4);
  // Folding away API calls must not change anyone's first day or double-count their activity.
  store.rollUpApiCalls(at(`${today}T00:00`));
  assert.deepEqual(store.usage().retention, u.retention);
  assert.equal(store.usage().totals.unique_users, 3);
});

zoneTest('retention grid: first activity sets the cohort, returns count once per complete local period', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-03-16T09:00') }); // Monday
  store.setTrackPeople('on');
  const [a, b, c, d, old] = ['ann', 'bob', 'cal', 'dee', 'earlier'].map((name) => store.userForToken(store.createUser(name)).id);
  store.putVersion(a, 'grid.md', Buffer.from('# Grid'));
  const page = store.find('grid.md').id;
  const call = (id, day) => store.run("INSERT INTO api_calls (at, client, method, route, status, user_id) VALUES (?, 'cli', 'GET', '/api/tags', 200, ?)",
    at(`2026-${day}T00:05`), id);
  const view = (id, day) => store.run("INSERT INTO views (artifact_id, n, at, visitor, via, viewer_id) VALUES (?, 1, ?, 'same', 'url', ?)",
    page, at(`2026-${day}T23:55`), id);
  call(a, '02-16'); call(a, '02-17'); view(a, '02-23'); call(a, '02-23'); view(a, '02-28');
  view(b, '02-16'); call(b, '03-15'); // returns after two weeks away
  view(c, '02-23'); view(c, '03-08'); call(c, '03-09'); // consecutive weeks across DST
  call(d, '03-09'); call(d, '03-16'); // current week must not become a 0% or 100% return
  call(old, '01-01'); call(old, '02-17'); view(null, '02-16'); call(null, '03-01');
  const { cohorts } = store.usage().retention;
  assert.deepEqual(cohorts.week, [
    { start: '2026-02-16', end: '2026-02-22', users: 2, retained: [2, 1, 0, 1] },
    { start: '2026-02-23', end: '2026-03-01', users: 1, retained: [1, 1, 1] },
    { start: '2026-03-02', end: '2026-03-08', users: 0, retained: [] },
    { start: '2026-03-09', end: '2026-03-15', users: 1, retained: [1] },
  ]);
  assert.deepEqual(cohorts.day[0].retained.slice(0, 8), [2, 1, 0, 0, 0, 0, 0, 1]);
  assert.equal(cohorts.day[0].retained.length, 28);
  assert.deepEqual(cohorts.month, []); // February started before the 30-day window
  const all = store.usage({ days: null }).retention.cohorts;
  assert.deepEqual(all.month, [
    { start: '2026-01-01', end: '2026-01-31', users: 1, retained: [1, 1] },
    { start: '2026-02-01', end: '2026-02-28', users: 3, retained: [3] },
  ]);
  store.rollUpApiCalls(at('2026-03-01T00:00'));
  assert.deepEqual(store.usage().retention.cohorts, cohorts);
});

test('retention grid uses full calendar months and keeps day 30 without admitting earlier accounts', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2024-04-01T00:01') });
  const [early, leap, march] = ['early', 'leap', 'march'].map((name) => store.userForToken(store.createUser(name)).id);
  const call = (id, day) => store.run("INSERT INTO api_calls (at, client, method, route, status, user_id) VALUES (?, 'http', 'GET', '/api/tags', 200, ?)",
    at(`${day}T23:59`), id);
  call(early, '2023-12-31'); call(early, '2024-02-29');
  call(leap, '2024-02-29'); call(leap, '2024-03-01');
  call(march, '2024-03-01'); call(march, '2024-03-31');
  const [, { retention: { cohorts } }] = await req('GET', '/api/stats/usage?days=all', { token: admin });
  assert.deepEqual(cohorts.month.map((r) => [r.end, r.users, r.retained]), [
    ['2023-12-31', 1, [1, 0, 1, 0]], ['2024-01-31', 0, []], ['2024-02-29', 1, [1, 1]], ['2024-03-31', 1, [1]],
  ]);
  assert.equal(cohorts.day.length, 31);
  assert.equal(cohorts.day[0].start, '2024-03-01');
  assert.equal(cohorts.day[0].users, 1); // leap's return on March 1 is not a new user
  assert.equal(cohorts.day[0].retained[30], 1);
  assert.deepEqual(store.usage({ days: 30 }).retention.cohorts.day, []); // only the return is in range
});

zoneTest("visits: a visitor counts once a local day, in the visitor hash, the stats and the page's report", async (t, { back }) => {
  await put('daily.html', '<p>x</p>');
  const a = store.find('daily.html');
  const [day, next] = [addDays(back, -1), back];
  t.mock.timers.enable({ apis: ['Date'] });
  for (const local of [`${day}T00:05`, `${day}T23:55`, `${next}T00:05`, `${next}T23:55`]) {
    t.mock.timers.setTime(new Date(local).getTime());
    store.countView(a, null, ['203.0.113.7', BROWSER], 'url');
  }
  const [h1, h2, h3, h4] = store.all('SELECT visitor FROM views ORDER BY at').map((r) => r.visitor);
  assert.deepEqual([h1 === h2, h2 === h3, h3 === h4], [true, false, true]); // a new hash at local midnight, not before
  const s = store.stats(null);
  assert.equal(s.totals.visitor_days_recent, 2);
  assert.deepEqual(s.popular.pages.map((p) => [p.slug, p.visits, p.views]), [['daily.html', 2, 4]]);
  const report = store.views(store.userForToken(admin).id, 'daily.html');
  assert.equal(report.visitor_days, 2);
  assert.deepEqual(report.last_30_days, [{ day: next, views: 2, visitors: 1 }, { day, views: 2, visitors: 1 }]);
});

zoneTest("views: a page's report has the last 30 local days, from midnight on the first", async (t, { back }) => {
  await put('report.html', '<p>x</p>');
  const id = store.find('report.html').id;
  const view = (local) => store.run("INSERT INTO views (artifact_id, n, at, visitor, via) VALUES (?, 1, ?, 'v', 'url')", id, at(local));
  const first = addDays(back, -29);
  view(`${addDays(first, -1)}T23:45`); // a 31st day back
  view(`${first}T00:15`);
  t.mock.timers.enable({ apis: ['Date'], now: new Date(`${back}T23:30`) }); // the day the clocks go back: 25 hours long
  const report = store.views(store.userForToken(admin).id, 'report.html');
  assert.deepEqual(report.last_30_days, [{ day: first, views: 1, visitors: 1 }]); // not 30 × 24 hours before now
  assert.equal(report.views, 2); // all time
});

test('search puts pages with the words in their title first, in whatever order is chosen', async () => {
  await put('ticket.html', '<title>ACC-18: login times out</title><p>The session expires after 5 minutes.</p>');
  await put('ticket-2.html', '<title>ACC 18 follow-up</title><p>Shorter sessions.</p>'); // the words, not the whole query
  for (let i = 0; i < 8; i++) { // newer, busier pages that mention the ticket in their text
    await put(`board-${i}.html`, `<title>Sprint board ${i}</title><p>ACC-17, ACC-18 and ACC-19. ACC-18 is blocked; ACC-180 next.</p>`);
    await req('GET', `/pages/board-${i}.html`);
  }
  const top = async (qs) => (await req('GET', `/api/search?q=ACC-18&${qs}`))[1].results.slice(0, 3).map((a) => a.slug);
  assert.deepEqual(await top(''), ['ticket.html', 'ticket-2.html', 'board-0.html']); // best match
  for (const sort of ['updated', 'created', 'views', 'title']) {
    assert.deepEqual((await top(`sort=${sort}`)).slice(0, 2), ['ticket.html', 'ticket-2.html'], sort); // titles first in any order
  }
  assert.deepEqual(await top('sort=updated'), ['ticket.html', 'ticket-2.html', 'board-7.html']); // then the order chosen
  const [, cards] = await req('GET', '/?q=ACC-18&sort=updated&fragment=1'); // the home page, with a sort it remembered
  assert.match(cards, /^[^]*?href="\/pages\/ticket\.html\?bar=1"/);
  assert.equal(cards.indexOf('href="/pages/ticket.html?bar=1"') < cards.indexOf('href="/pages/board-7.html?bar=1"'), true);
});

test('diffs: big versions with a few changes are quick; versions too far apart say so instead of using GBs', async () => {
  const lines = (prefix, n) => Array.from({ length: n }, (_, i) => `<p>${prefix} ${i}</p>`).join('\n');
  await put('long.html', lines('line', 40000));
  await put('long.html', lines('line', 40000).replace('<p>line 100</p>', '<p>changed</p>').replace('<p>line 39900</p>', '<p>also changed</p>'));
  let t0 = performance.now();
  const [s, diff] = await req('GET', '/api/artifacts/long.html/diff');
  assert.equal(s, 200);
  assert.match(diff, /-line 100\n\+changed/);
  assert.match(diff, /-line 39900\n\+also changed/);
  assert.ok(performance.now() - t0 < 2000);
  await put('long.html', lines('other', 40000)); // every line differs
  t0 = performance.now();
  const [s2, e] = await req('GET', '/api/artifacts/long.html/diff');
  assert.deepEqual([s2, e.error], [422, 'too many changes to show: these versions differ almost everywhere; compare their sources instead']);
  assert.ok(performance.now() - t0 < 5000);
  const [s3, page] = await req('GET', '/review/long.html/changes');
  assert.equal(s3, 200);
  assert.match(page, /<p class="same">Too many changes to show/);
});

const move = (moves, token = admin) => req('POST', '/api/moves', { token, body: JSON.stringify({ moves }) });

test('sync moves validate ownership, source, snapshot and trash atomically, including previews', async () => {
  const source = '/vault', owner = store.userForToken(admin).id;
  const other = store.createUser('other');
  const moves = ['one.md', 'two.md'].map((from) => {
    store.syncVersion(owner, from, '# ' + from, { source, path: from }, { visibility: 'private' });
    const page = store.describe(from, owner);
    return { from, to: 'new/' + from, path: 'new/' + from, previous_path: from, sha256: page.versions.at(-1).sha256 };
  });
  const request = (data, token) => req('POST', '/api/sync/moves', { body: JSON.stringify({ source, moves, ...data }), token });
  const original = store.find('one.md');
  assert.equal((await request({}))[0], 401);
  assert.equal((await request({}, other))[0], 409);
  assert.equal((await request({ source: '/other' }, admin))[0], 409);
  assert.equal((await request({ dry_run: 'false' }, admin))[0], 400);
  assert.deepEqual((await request({ dry_run: true }, admin))[1], { count: 2, dry_run: true });
  assert.equal((await request({ moves: [moves[0], { ...moves[1], previous_path: 'wrong.md' }] }, admin))[0], 409);
  store.putVersion(owner, 'two.md', '# concurrent edit');
  assert.equal((await request({}, admin))[0], 409);
  store.apply(owner, 'one.md', 'trash');
  assert.equal((await request({ moves: moves.slice(0, 1) }, admin))[0], 409);
  store.apply(owner, 'one.md', 'restore');
  assert.equal(store.find('one.md').path, 'one.md');
  assert.equal(store.find('one.md').slug, 'one.md');
  assert.equal(store.one('SELECT COUNT(*) AS n FROM moves').n, 0);
  assert.equal(store.one('SELECT COUNT(*) AS n FROM page_addresses').n, 0);
  assert.deepEqual((await request({ moves: moves.slice(0, 1) }, admin))[1], { count: 1, dry_run: false });
  const page = store.find('new/one.md');
  assert.equal(page.id, original.id);
  assert.equal(page.share_id, original.share_id);
  assert.equal(page.path, 'new/one.md');
  assert.equal(page.latest_version, 1);
  assert.equal(page.visibility, 'private');
  assert.equal((await req('GET', '/pages/one.md'))[0], 404);
});

test('sync lookups return only readable addresses, in order, with case and latest hash intact', async () => {
  const owner = store.userForToken(admin).id;
  const other = store.createUser('reader');
  const path = 'other/File.md';
  store.syncVersion(owner, 'File.md', 'v1', { path, source: '/private/checkout' });
  store.putVersion(owner, 'File.md', '---\naliases: [alias.md]\n---\nv2');
  const page = store.describe('File.md', owner);
  store.putVersion(owner, 'hidden.md', 'secret', { visibility: 'private' });
  store.putVersion(owner, 'shared.md', 'shared', { visibility: 'private' });
  store.setCollaborator(owner, 'shared.md', 'reader', 'editor');
  store.putVersion(owner, 'gone.md', 'removed');
  store.apply(owner, 'gone.md', 'trash');
  const lookup = (names, token) => req('POST', '/api/sync/lookup', { body: JSON.stringify({ names }), token });
  assert.equal((await lookup(['File.md']))[0], 401);
  for (const invalid of [[], [42], Array(501).fill('File.md')]) assert.equal((await lookup(invalid, admin))[0], 400);
  const names = ['file.md', 'gone.md', 'alias.md', 'hidden.md', 'missing.md', 'shared.md'];
  const [status, results, headers] = await lookup(names, other);
  assert.equal(status, 200);
  assert.match(headers.get('cache-control'), /no-store/);
  assert.deepEqual(results[0], { slug: 'File.md', state: 'active', okf: '', source_path: path, can_edit: false,
    latest_sha256: page.versions.at(-1).sha256 });
  assert.deepEqual(results.slice(1, 5), [null, null, null, null]);
  assert.equal(results[5].can_edit, true);
  const [, mine] = await lookup([...Array(494).fill('missing.md'), ...names], admin);
  assert.equal(mine.length, 500);
  assert.equal(mine[494].can_edit, true);
  assert.equal(mine[495].state, 'trashed');
  assert.equal(mine[495].can_edit, false);
  assert.equal(mine[497].slug, 'hidden.md');
});

test('sync inventory lists only the owner’s files from that source, with the latest hash and no history', async () => {
  const owner = store.userForToken(admin).id, other = store.createUser('other');
  const source = '/my notes', path = 'Draft.md';
  store.syncVersion(owner, 'draft.md', Buffer.from('v1'), { source, path }, { visibility: 'private' });
  store.putVersion(owner, 'draft.md', Buffer.from('v2'));
  const page = store.describe('draft.md', owner);
  store.syncVersion(owner, 'unrelated.md', Buffer.from('other folder'), { source: '/other', path });
  store.syncVersion(store.userForToken(other).id, 'public.md', Buffer.from('other owner'), { source, path });
  const url = '/api/artifacts?inventory=1&source=' + encodeURIComponent(source);
  const inventory = async (query = '') => (await req('GET', url + query, { token: admin }))[1];
  assert.equal((await req('GET', url))[0], 401);
  assert.equal((await req('GET', '/api/artifacts?inventory=1', { token: admin }))[0], 400);
  assert.deepEqual(await inventory(), [
    { slug: 'draft.md', source_path: path, state: 'active', okf: '', latest_sha256: page.versions.at(-1).sha256 },
  ]);
  assert.deepEqual(await inventory('&offset=1'), []);
  store.apply(owner, 'draft.md', 'trash');
  assert.deepEqual(await inventory(), []);
  assert.deepEqual(slugs(await inventory('&state=trashed')), ['draft.md']);
});

test('folders: nested addresses, direct contents, descendants, scoped search and privacy', async () => {
  await put('research/report.html', '<title>Research report</title>');
  await put('research/deep/experiment.md', '# Unique experiment');
  await put('researcher/other.md', '# Outside');
  await put('research/hidden/secret.md', '# Hidden title', admin, '?visibility=private');
  assert.equal((await req('GET', '/research/report.html'))[0], 200);
  assert.equal((await req('GET', '/pages/research/report.html'))[0], 200);
  let [status, html] = await req('GET', '/research/');
  assert.equal(status, 200);
  assert.match(html, /href="\/research\/deep\/"/);
  assert.match(html, /<button type="button" id="upload" class="select-btn"[^>]* data-folder="research">/); // uploads land here
  const cards = html.slice(html.indexOf('<section id="results"'));
  assert.match(cards, /Research report/);
  assert.doesNotMatch(cards, /Unique experiment|Hidden title|Outside/);
  assert.doesNotMatch(html, /research\/hidden|Hidden title/);
  assert.match((await req('GET', '/research/?recursive=1&fragment=1'))[1], /Unique experiment/);
  assert.match((await req('GET', '/research/?q=Unique&fragment=1'))[1], /Unique experiment/);
  assert.deepEqual(slugs((await req('GET', '/api/artifacts?folder=research&recursive=0'))[1]), ['research/report.html']);
  assert.equal((await req('GET', '/research/hidden/'))[0], 404);
  assert.equal((await req('GET', '/research/hidden/', { token: admin }))[0], 200);
  const redirect = await fetch(base + '/research?q=report', { redirect: 'manual' });
  assert.equal(redirect.headers.get('location'), '/research/?q=report');
  assert.deepEqual((await req('GET', '/api/folders'))[1], ['research', 'research/deep', 'researcher']);
});

test('moves preserve identity, content history, comments, views, tags, shares and old addresses', async () => {
  const [, before] = await put('old.html', '<title>Old</title><a href="sibling.html">Sibling</a>');
  await put('old.html', '<title>New</title>');
  await req('POST', '/api/artifacts/old.html/comments', { token: admin, body: '{"body":"Keep this comment"}' });
  await req('POST', '/api/tags', { token: admin, body: '{"pages":["old.html"],"add":["kept"]}' });
  await req('GET', '/old.html');
  const id = store.find('old.html').id;
  const [status, { results: [after] }] = await move([{ from: 'old.html', to: 'research/report.html' }]);
  assert.equal(status, 200);
  assert.equal(store.find('research/report.html').id, id);
  assert.equal(after.latest_version, 2);
  assert.equal(after.share_url, before.share_url);
  assert.equal(after.views, 1);
  assert.deepEqual(after.tags, ['kept']);
  assert.equal(after.moves.length, 1);
  assert.equal((await req('GET', '/api/artifacts/research/report.html/comments'))[1][0].body, 'Keep this comment');
  for (const path of ['/old.html', '/pages/old.html', '/old']) {
    const r = await fetch(base + path + '?v=1&raw=1', { redirect: 'manual' });
    assert.equal(r.status, 302);
    assert.equal(r.headers.get('location'), '/research/report.html?v=1&raw=1');
  }
  assert.match((await req('GET', '/research/report.html?v=1'))[1], /base href="\/pages\/old.html\?v=1"/);
  assert.match((await req('GET', before.share_url + '?v=1'))[1], /<title>Old/);
  assert.equal((await put('old.html', '<p>stale publisher</p>'))[0], 409);
  assert.equal((await move([{ from: 'research/report.html', to: 'archive/report.html' }]))[0], 200);
  assert.equal((await fetch(base + '/old.html', { redirect: 'manual' })).headers.get('location'), '/archive/report.html');
  assert.equal((await move([{ from: 'archive/report.html', to: 'old.html' }]))[0], 200);
  assert.equal((await fetch(base + '/old.html', { redirect: 'manual' })).status, 200);
});

test('bulk moves are atomic, owner-only, validate paths and refuse collisions and stale sources', async () => {
  const other = store.createUser('other');
  await put('a.html', '<p>A</p>'); await put('b.html', '<p>B</p>');
  await put('taken/a.html', '<p>Taken</p>', other);
  assert.equal((await move([{ from: 'b.html', to: 'new/b.html' }, { from: 'a.html', to: 'taken/a.html' }]))[0], 409);
  assert.ok(!store.find('new/b.html', { exact: true }));
  assert.equal(store.find('b.html').slug, 'b.html');
  store.setEditing('open');
  assert.equal((await move([{ from: 'a.html', to: 'stolen/a.html' }], other))[0], 403);
  for (const to of ['api/a.html', 'foo/../a.html', 'foo//a.html', '/foo/a.html', 'foo/a.md', 'foo/\\a.html']) {
    assert.equal((await move([{ from: 'a.html', to }]))[0], 400, to);
  }
  assert.equal((await move([{ from: 'a.html', to: 'new/a.html' }, { from: 'b.html', to: 'new/a.html' }]))[0], 409);
  assert.equal((await move([{ from: 'a.html', to: 'new/a.html' }, { from: 'b.html', to: 'new/b.html' }]))[0], 200);
  assert.equal((await move([{ from: 'a.html', to: 'other/a.html' }]))[0], 409);
  assert.equal((await put('NEW/A.html', '<p>collision</p>'))[0], 409);
  assert.equal((await put('api%2Fnested.html', 'bad'))[0], 400);
  assert.equal((await put('nested%2F..%2Fbad.html', 'bad'))[0], 400);
  assert.equal((await move([null]))[0], 400);
});

test('private moved pages do not disclose their new address or sibling pages', async () => {
  const [, a] = await put('secret.md', '# Secret', admin, '?visibility=private');
  await move([{ from: 'secret.md', to: 'hidden/secret.md' }]);
  const r = await fetch(base + '/secret.md', { redirect: 'manual' });
  assert.equal(r.status, 404); assert.equal(r.headers.get('location'), null);
  assert.equal((await req('GET', '/hidden/'))[0], 404);
  assert.doesNotMatch((await req('GET', a.share_url))[1], /href="\/hidden\/"/);
});

test('relative Markdown links, HTML links, backlinks and graphs survive moves and version restores', async () => {
  await put('work/target.md', '# Target');
  await put('work/note.md', '# Source\n\n[read](./target.md#section) and [[target]]');
  await put('work/html.html', '<a href="./target.md">Read</a>');
  const source = store.find('work/note.md').id, target = store.find('work/target.md').id;
  await move([{ from: 'work/note.md', to: 'archive/note.md' }, { from: 'work/target.md', to: 'elsewhere/target.md' }]);
  assert.match((await req('GET', '/archive/note.md'))[1], /href="\/elsewhere\/target.md#section"/);
  const graph = (await req('GET', '/api/graph'))[1];
  assert.ok(graph.edges.some((e) => e.source === source && e.target === target));
  assert.ok(store.backlinks(store.find('elsewhere/target.md'), null).some((p) => p.slug === 'archive/note.md'));
  await put('archive/note.md', '# Changed');
  assert.equal((await req('POST', '/api/artifacts/archive/note.md/versions/1/restore', { token: admin }))[0], 200);
  assert.match((await req('GET', '/archive/note.md'))[1], /href="\/elsewhere\/target.md#section"/);
});

test('move aliases and version link bases survive reopening the database', async () => {
  await put('persist/note.md', '# Persistent\n[relative](target.md)');
  await move([{ from: 'persist/note.md', to: 'else/note.md' }]);
  const second = db.open();
  try {
    const page = second.find('persist/note.md');
    assert.equal(page.slug, 'else/note.md');
    assert.equal(second.readVersion(page).basePath, 'persist/note.md');
    assert.equal(second.describe('else/note.md', null).moves.length, 1);
  } finally { second.close(); }
});

test('wikilink graph resolution matches rendered local, global, and qualified links', async () => {
  await put('other/Global.md', '# Global');
  await put('local/Local.md', '# Local');
  await put('other/Local.md', '# Other local');
  await put('local/source.md', '# Source\n[[Global]] [[Local]] [[other/Local]]');
  const graph = store.graph(null), source = store.find('local/source.md').id;
  const targets = graph.edges.filter((e) => e.source === source).map((e) => graph.nodes.find((n) => n.id === e.target).slug).sort();
  assert.deepEqual(targets, ['local/Local.md', 'other/Global.md', 'other/Local.md']);
  const html = (await req('GET', '/local/source.md'))[1];
  for (const path of targets) assert.ok(html.includes(`href="/${path}"`));
});

test('a page gets a <base> only away from where it was written, and its #section links stay on the page', async () => {
  const toc = '<!doctype html><html><head><title>Contents</title></head><body><a href="#b">B</a> <a href="sibling.html">Sibling</a><h2 id="b">B</h2></body></html>';
  const [, shared] = await put('anchors/toc.html', toc, admin, '?visibility=private');
  await put('flat-toc.html', toc);
  const page = async (path, token = admin) => (await req('GET', path, { token }))[1];
  const count = (html, s) => html.split(s).length - 1;
  // Where it was written, by any form of its address: the browser reads its links right.
  for (const path of ['/anchors/toc.html', '/pages/anchors/toc.html?raw=1', '/Anchors/toc.html', '/flat-toc.html', '/pages/flat-toc.html']) {
    const html = await page(path);
    assert.doesNotMatch(html, /<base\b/, path);
    assert.doesNotMatch(html, /data-html-server-links/, path);
  }
  // The frame is as tall as the page, so its #section links scroll the window around it.
  let html = await page('/pages/anchors/toc.html?embed=1');
  assert.doesNotMatch(html, /<base\b/);
  assert.equal(count(html, 'data-html-server-links'), 1);
  // A share link isn't where the page was written: relative links get a <base>, and #b stays on the page.
  html = await page(shared.share_url, null);
  assert.match(html, /<head>(?:<script data-html-server-history>[^]*?<\/script>)?<base href="\/pages\/anchors\/toc.html"><title>/);
  assert.equal(count(html, 'data-html-server-links'), 1);
  // Moved: the same, at the new address, in the frame (once) and on its own.
  await move([{ from: 'anchors/toc.html', to: 'elsewhere/toc.html' }]);
  for (const path of ['/elsewhere/toc.html', '/pages/elsewhere/toc.html?embed=1']) {
    html = await page(path);
    assert.equal(count(html, '<base href="/pages/anchors/toc.html">'), 1, path);
    assert.equal(count(html, 'data-html-server-links'), 1, path);
  }
  // A page with a <base> of its own keeps it, and its links mean what it says.
  await put('own/base.html', '<head><base href="https://example.com/docs/"></head><a href="#b">B</a>');
  await move([{ from: 'own/base.html', to: 'moved-own/base.html' }]);
  html = await page('/moved-own/base.html');
  assert.equal(count(html, '<base'), 1);
  assert.doesNotMatch(html, /data-html-server-links/);
});

test('an old address redirects to a name in any script with an ASCII Location', async () => {
  await put('ascii/note.html', '<p>note</p>');
  await move([{ from: 'ascii/note.html', to: '笔记.html' }]);
  const r = await fetch(base + '/ascii/note.html?raw=1', { redirect: 'manual' });
  assert.equal(r.status, 302);
  assert.equal(r.headers.get('location'), `/pages/${encodeURIComponent('笔记.html')}?raw=1`);
  assert.equal((await fetch(base + r.headers.get('location'))).status, 200);
});

test('a /pages/ link to a name no page could have is no link: publishing, and links read again on startup, go on', async () => {
  for (const [name, md] of [['odd.md', '# Odd\n\n[x](/pages/[y) and [[Real]]'], ['odd2.md', '[x](/pages/%5By)'], ['odd3.md', '[x](/pages/[1,2])']]) {
    assert.equal((await put(name, md))[0], 201, name);
  }
  await put('Real.md', '# Real');
  assert.deepEqual(store.all("SELECT to_slug FROM links l JOIN artifacts a ON a.id = l.from_id WHERE a.slug LIKE 'odd%'").map((r) => r.to_slug), ['Real']);
  assert.deepEqual(backlinksOf('Real.md'), ['odd.md']);
  assert.equal((await req('GET', '/pages/odd.md'))[0], 200);
  // As after an upgrade: every page's links are read again when the database opens.
  store.setSetting('links_resolved', '2');
  store.close();
  store = db.open();
  assert.deepEqual(backlinksOf('Real.md'), ['odd.md']);
  assert.deepEqual(store.candidates('[y'), []); // a name, not a list of them
});

test("a folder's name links to its index note: synced, uploaded or moved there", async () => {
  await put('home.md', '# Home\n\nSee [[features]], [[guide/topics]], [[topics]], [[howto]], [[roadmap]] and [[plans]].');
  await put('features/index.md', '# Features', admin, '?name=index&path=features/index.md'); // as sync named it before 0.12
  await put('guide/topics/index.md', '# Topics'); // [[topics]] too: an index note answers to its folder's own name
  await put('guide/howto/index.md', '# How-to', admin, '?name=howto&path=guide/howto/index.md'); // as sync names it now
  await put('roadmap.md', '# Roadmap'); // as sync named a folder's index before folders
  await move([{ from: 'roadmap.md', to: 'roadmap/index.md' }]);
  await put('drafts/index.md', '# Plans');
  await move([{ from: 'drafts/index.md', to: 'plans/index.md' }]);
  const [, home] = await req('GET', '/pages/home.md');
  for (const to of ['features/index.md', 'guide/topics/index.md', 'guide/howto/index.md', 'roadmap/index.md', 'plans/index.md']) {
    assert.match(home, new RegExp(`<a class="wikilink" href="/${to}">`), to);
  }
  assert.equal(home.match(/<a class="wikilink" href="\/guide\/topics\/index.md">/g).length, 2); // [[guide/topics]] and [[topics]]
  assert.deepEqual(await graphEdges(), ['home.md>features/index.md', 'home.md>guide/howto/index.md', 'home.md>guide/topics/index.md', 'home.md>plans/index.md', 'home.md>roadmap/index.md']);
  assert.deepEqual(backlinksOf('features/index.md'), ['home.md']);
  // The folder itself still browses, and a page called features.md still comes first.
  assert.match((await fetch(base + '/features', { redirect: 'manual' })).headers.get('location'), /^\/features\/$/);
  assert.equal((await req('GET', '/features/'))[0], 200);
  await put('features.md', '# Features, flat');
  assert.match((await req('GET', '/pages/home.md'))[1], /<a class="wikilink" href="\/pages\/features.md">/);
});

test('a page in a folder needs its extension, so its name never reads as one of its routes', async () => {
  await put('plan', '<p>plan</p>'); // at the top, a name may leave it off
  await req('POST', '/api/artifacts/plan/comments', { token: admin, body: '{"body":"On the plan"}' });
  for (const name of ['plan/comments', 'plan/pin', 'plan/restore', 'research/report']) {
    const [s, e] = await put(name, '<p>x</p>');
    assert.equal(s, 400, name);
    assert.match(e.error, /a page in a folder needs its file extension/, name);
  }
  assert.ok(!store.find('plan/comments', { exact: true }));
  assert.equal((await put('plan/comments.html', '<p>comments page</p>'))[0], 201);
  assert.equal((await req('GET', '/api/artifacts/plan/comments'))[1][0].body, 'On the plan'); // plan's comments
  assert.equal((await req('GET', '/api/artifacts/plan/comments.html'))[1].slug, 'plan/comments.html');
  assert.match((await req('GET', '/plan/comments?raw=1'))[1], /comments page/); // reading, the extension stays optional
  assert.equal((await req('GET', '/plan/'))[0], 200); // and a folder is a folder
  // Into a folder, a page without an extension takes .html; any other change of extension is refused.
  assert.equal((await move([{ from: 'plan', to: 'trips/plan' }]))[0], 400);
  assert.equal((await move([{ from: 'plan/comments.html', to: 'plan/comments.md' }]))[0], 400);
  const [s, { results: [moved] }] = await move([{ from: 'plan', to: 'trips/plan.html' }]);
  assert.deepEqual([s, moved.slug], [200, 'trips/plan.html']);
  assert.equal((await fetch(base + '/plan?raw=1', { redirect: 'manual' })).headers.get('location'), '/trips/plan.html?raw=1');
  // A page that has such a name already (0.10.0 allowed it) can move to one with its extension.
  await put('legacy/notes.html', '<p>notes</p>');
  store.run("UPDATE artifacts SET slug = 'legacy/notes' WHERE slug = 'legacy/notes.html'");
  assert.equal((await move([{ from: 'legacy/notes', to: 'legacy/notes.html' }]))[0], 200);
});

test('the home page and folders show 24 cards at a time, with Previous and Next that keep the search and order', async () => {
  const id = store.userForToken(admin).id;
  for (let i = 1; i <= 502; i++) store.putVersion(id, `reports/r${String(i).padStart(3, '0')}.html`, Buffer.from(`<title>Report ${i}</title><p>quarterly figures</p>`));
  await put('reports/private.html', '<title>Private report</title><p>quarterly figures</p>', admin, '?visibility=private');
  await put('other.html', '<title>Other</title><p>quarterly figures</p>');
  const line = (html) => html.match(/<p id="count" class="meta">([^<]*)<\/p>/)[1];
  const cards = (html) => (html.match(/<article class="card/g) || []).length;
  const slugsOn = (html) => [...html.matchAll(/<article class="card[^"]*" data-slug="([^"]+)"/g)].map((m) => m[1]);
  const pager = (html) => html.match(/<nav class="pager"[^]*?<\/nav>/)?.[0] ?? '';

  let [, html] = await req('GET', '/reports/');
  assert.deepEqual([line(html), cards(html)], ['502 artifacts · page 1 of 21', 24]);
  assert.match(pager(html), /<span class="off" aria-hidden="true">← Previous<\/span><span class="where" aria-current="page">Page 1 of 21<\/span><a href="\/reports\/\?page=2" rel="next">Next →<\/a>/);
  const first = slugsOn(html);
  [, html] = await req('GET', '/reports/?page=2');
  assert.equal(line(html), '502 artifacts · page 2 of 21');
  assert.match(pager(html), /<a href="\/reports\/" rel="prev">← Previous<\/a>[^]*href="\/reports\/\?page=3"/); // page 1 has no ?page=
  assert.equal(slugsOn(html).filter((x) => first.includes(x)).length, 0); // the next 24, none repeated
  [, html] = await req('GET', '/reports/?page=21');
  assert.deepEqual([cards(html), /<span class="off" aria-hidden="true">Next →<\/span>/.test(pager(html))], [502 - 480, true]);
  [, html] = await req('GET', '/reports/?page=22');
  assert.match(html, /<p class="empty"[^>]*>Nothing on this page.<\/p><nav class="pager"/); // past the end: the way back
  assert.equal((await req('GET', '/reports/?page=0'))[0], 400);
  assert.equal((await req('GET', '/?page=two'))[0], 400);

  // Searching and sorting page too, and the links keep both.
  [, html] = await req('GET', '/reports/?q=quarterly&sort=title&page=2');
  assert.equal(line(html), '502 matches · page 2 of 21');
  assert.match(pager(html), /href="\/reports\/\?q=quarterly&amp;sort=title" rel="prev"[^]*href="\/reports\/\?q=quarterly&amp;sort=title&amp;page=3" rel="next"/);
  assert.equal(line((await req('GET', '/?q=quarterly'))[1]), '503 matches · page 1 of 21');
  assert.equal(line((await req('GET', '/'))[1]), '503 artifacts · page 1 of 21');
  html = (await req('GET', '/?q=Other'))[1];
  assert.deepEqual([line(html), pager(html)], ['1 match', '']); // one page: no pager
  // Live search swaps in the cards with their line and pager, from the folder it was typed in.
  html = (await req('GET', '/reports/?q=quarterly&fragment=1'))[1];
  assert.match(html, /^<div class="cards" data-count="502 matches · page 1 of 21">/);
  assert.match(pager(html), /href="\/reports\/\?q=quarterly&amp;page=2"/); // never ?fragment=
  assert.match((await req('GET', '/reports/?q=Report+7&fragment=1'))[1], /data-count="\d+ match(es)?/);
  assert.match((await req('GET', '/?q=zebra&fragment=1'))[1], /^<p class="empty" data-count="0 matches">No matches.<\/p>$/);
  assert.equal(line((await req('GET', '/reports/', { token: admin }))[1]), '503 artifacts · page 1 of 21'); // your private page too
});

test('the review page shows history in place, and fetches changes with the saved token, to show them sandboxed', async () => {
  await put('secret.html', '<p>one</p>', admin, '?visibility=private');
  await put('secret.html', '<p>two</p>');
  const [, page] = await req('GET', '/review/secret.html');
  assert.match(page, /<button id="hist" aria-expanded="false" aria-controls="history">History<\/button>/);
  assert.match(page, /<section id="history" hidden><\/section>/);
  assert.doesNotMatch(page, /href="\/history\//);
  // What review.js fetches: a private page's changes need its token, and come sandboxed.
  assert.equal((await req('GET', '/review/secret.html/changes?from=1&to=2'))[0], 404);
  const [s, diff, h] = await req('GET', '/review/secret.html/changes?from=1&to=2', { token: admin });
  assert.equal(s, 200);
  assert.match(diff, /two/);
  assert.match(h.get('content-security-policy'), /sandbox/);
  const script = readFileSync(new URL('../public/review.js', import.meta.url), 'utf8');
  assert.match(script, /f\.setAttribute\('sandbox', ''\);\s*f\.srcdoc = html;/); // shown with no scripts and an origin of its own
});

test('/healthz: anyone may ask, GET or HEAD; it is never counted as API use, and its name is reserved', async () => {
  const calls = () => store.one('SELECT COUNT(*) AS n FROM api_calls').n;
  const before = calls();
  const [s, body, h] = await req('GET', '/healthz');
  assert.deepEqual([s, body, h.get('cache-control')], [200, { status: 'ok' }, 'no-store']);
  const head = await fetch(`${base}/healthz`, { method: 'HEAD' });
  assert.deepEqual([head.status, await head.text()], [200, '']);
  assert.equal(calls(), before);
  for (const name of ['healthz', 'HealthZ', 'healthz/status.html']) assert.equal((await put(encodeURIComponent(name).replace(/%2F/g, '/'), '<p>x</p>'))[0], 400, name);
  await put('up.html', '<p>up</p>');
  assert.equal((await move([{ from: 'up.html', to: 'healthz/up.html' }]))[0], 400);
  assert.equal((await put('healthz.html', '<p>a page may still be called this</p>'))[0], 201);

  // When the database doesn't answer: a 503 that says nothing more.
  const broken = db.open();
  const other = makeServer(broken);
  await new Promise((r) => other.listen(0, '127.0.0.1', r));
  try {
    await broken.close();
    const r = await fetch(`http://127.0.0.1:${other.address().port}/healthz`);
    assert.deepEqual([r.status, await r.json()], [503, { status: 'unavailable' }]);
  } finally {
    await new Promise((r) => other.close(r));
  }
});

test('names compare as the database compares them: links, moves and old addresses agree', async () => {
  // A link written before its page exists, in another case: found once the page comes, and followed when it moves.
  await put('home.md', '# Home\n\nSee [[Ölçü]].');
  await put(encodeURIComponent('ölçü.md'), '# Ölçü');
  assert.deepEqual(backlinksOf('ölçü.md'), ['home.md']);
  assert.equal((await move([{ from: 'ölçü.md', to: 'units/ölçü.md' }]))[0], 200);
  assert.deepEqual(backlinksOf('units/ölçü.md'), ['home.md']);
  const links = (await req('GET', '/pages/home.md'))[1].match(/<a class="wikilink"[^>]*>/g);
  assert.deepEqual(links, [`<a class="wikilink" href="/units/${encodeURIComponent('ölçü.md')}">`]);

  // The same name composed and decomposed, in another case: SQLite's NOCASE folds ASCII
  // letters only, so these are two names there; PostgreSQL's ICU collation counts them one.
  const composed = 'Caf\u00e9.html', decomposed = 'CAFE\u0301.html';
  await put('a.html', '<p>a</p>');
  await put('b.html', '<p>b</p>');
  // In one batch the second move takes the name the first just took: checked again as each lands.
  const [s] = await move([{ from: 'a.html', to: composed }, { from: 'b.html', to: decomposed }]);
  if (onPostgres) {
    assert.equal(s, 409);
    assert.ok(store.find('a.html', { exact: true }) && store.find('b.html', { exact: true })); // nothing moved
    await move([{ from: 'a.html', to: composed }]);
  } else {
    assert.equal(s, 200);
  }
  // Its old address, once it moves on, answers to the same rule.
  assert.equal((await move([{ from: composed, to: `menu/${composed}` }]))[0], 200);
  const [again, e] = await put(encodeURIComponent(onPostgres ? decomposed : composed), '<p>new</p>');
  assert.equal(again, 409);
  assert.match(e.error, /this address has moved/);
});

test('share capabilities are owner-only, revoked on privatization, and explicitly rotatable', async () => {
  const other = store.createUser('reader');
  const [, first] = await put('capability.html', '<p>public</p>');
  for (const token of [undefined, other]) {
    assert.ok(!Object.hasOwn((await req('GET', '/api/artifacts/capability.html', { token }))[1], 'share_url'));
    assert.ok(!Object.hasOwn((await req('GET', '/api/artifacts', { token }))[1][0], 'share_url'));
  }
  const [, priv] = await req('POST', '/api/artifacts/capability.html/visibility?to=private', { token: admin });
  await put('capability.html', '<p>new private secret</p>');
  assert.equal((await req('GET', first.share_url))[0], 404);
  assert.equal((await req('GET', first.share_url + '?v=1'))[0], 404);
  assert.match((await req('GET', priv.share_url))[1], /new private secret/);
  assert.equal((await req('GET', priv.url))[0], 404);
  const [, same] = await req('POST', '/api/artifacts/capability.html/visibility?to=private', { token: admin });
  assert.equal(same.share_url, priv.share_url);
  assert.equal((await req('POST', '/api/artifacts/capability.html/share', { token: other }))[0], 404);
  const [, rotated] = await req('POST', '/api/artifacts/capability.html/share', { token: admin });
  assert.equal((await req('GET', priv.share_url))[0], 404);
  assert.equal((await req('GET', rotated.share_url))[0], 200);
  await req('POST', '/api/artifacts/capability.html/visibility?to=public', { token: admin });
  await put('capability.html', '<p>private through PUT</p>', admin, '?visibility=private');
  assert.equal((await req('GET', rotated.share_url))[0], 404);
});

test('open editors cannot grant access to private or future owner assets', async () => {
  const editor = store.createUser('editor');
  store.setEditing('open');
  await req('PUT', '/api/assets/private.svg', { token: admin, body: '<svg>private marker</svg>' });
  await put('private-note.md', '# Secret\n![[private.svg]]', admin, '?visibility=private');
  await put('wiki.md', '# Wiki');
  assert.equal((await put('wiki.md', '# Wiki\n![[private.svg]]', editor))[0], 403);
  assert.equal(store.describe('wiki.md', store.userForToken(admin).id).latest_version, 1);
  assert.equal((await req('GET', '/assets/private.svg'))[0], 404);
  assert.equal((await put('wiki.md', '# Wiki\n![[later.svg]]', editor))[0], 200);
  await req('PUT', '/api/assets/later.svg', { token: admin, body: '<svg>future private marker</svg>' });
  assert.equal((await req('GET', '/assets/later.svg'))[0], 404);
  assert.doesNotMatch((await req('GET', '/pages/wiki.md'))[1], /data:image\/svg/);
  // An owner can authorize publication; editors may preserve those references.
  await put('wiki.md', '# Wiki\n![[private.svg]]');
  assert.equal((await put('wiki.md', '# Updated\n![[private.svg]]', editor))[0], 200);
  assert.equal((await req('GET', '/assets/private.svg'))[0], 200);
  // Readable historical versions still authorize their owner's explicitly shared images.
  await put('wiki.md', '# No current image');
  assert.equal((await req('GET', '/assets/private.svg'))[0], 200);
});

// SQLite only: the store watches SQLite's data_version; on PostgreSQL one server process per database is assumed.
test('another database connection invalidates cached visibility, titles, and vocabulary', { skip: sqliteOnly }, () => {
  const owner = store.userForToken(admin).id;
  store.putVersion(owner, 'cached.md', Buffer.from('# Confidential'));
  store.graph(null); store.explorer(null); store.vocabulary();
  const writer = db.open();
  try {
    writer.setVisibility(owner, 'cached.md', 'private');
    assert.equal(store.list(null).length, 0);
    assert.equal(store.graph(null).nodes.length, 0);
    assert.equal(store.explorer(null).length, 0);

    const reader = store.userForToken(store.createUser('reader')).id;
    const page = store.find('cached.md');
    assert.equal(store.access(reader).page(page).read, false);
    writer.setCollaborator(owner, page.slug, 'reader', 'editor');
    assert.equal(store.access(reader).page(page).edit, true);
    assert.equal(store.graph(reader).nodes.length, 1);
    assert.equal(store.explorer(reader).length, 1);
    writer.setCollaborator(owner, page.slug, 'reader', 'viewer');
    assert.equal(store.access(reader).page(page).edit, false);
    assert.equal(store.access(reader).page(page).read, true);
    writer.revokeCollaborator(owner, page.slug, 'reader');
    assert.equal(store.access(reader).page(page).read, false);
    assert.equal(store.graph(reader).nodes.length, 0);
    assert.equal(store.explorer(reader).length, 0);

    writer.putVersion(owner, 'new.md', Buffer.from('# Axolotl'));
    assert.deepEqual(store.list(null, { q: 'axolotl' }).map((p) => p.slug), ['new.md']);
  } finally { writer.close(); }
});

test('claim links: the token is shown once, in the browser, never to whatever asked for the link', async () => {
  const bob = store.createUser('bob');
  assert.equal((await req('POST', '/api/users/octo-cat/claim'))[0], 401);
  assert.equal((await req('POST', '/api/users/octo-cat/claim', { token: bob }))[0], 403); // admins only
  const [status, link] = await req('POST', '/api/users/Octo-Cat/claim', { token: admin }); // a GitHub login, any case
  assert.equal(status, 201);
  assert.deepEqual(Object.keys(link).sort(), ['claim_path', 'claim_url', 'created', 'expires_at', 'name']);
  assert.equal(link.name, 'octo-cat');
  assert.equal(link.created, true);
  assert.match(link.claim_path, /^\/api\/claim\/[\w-]{43}$/);
  assert.equal(link.claim_url, base + link.claim_path);
  assert.doesNotMatch(JSON.stringify(link), /ak_/); // nothing in the response is a token
  assert.ok(Math.abs(link.expires_at - (Date.now() / 1000 + 15 * 60)) < 5);
  assert.deepEqual(store.listUsers().map((u) => u.name), ['admin', 'bob', 'octo-cat']); // made, with a token nobody knows yet

  // The page shows a button, not the token, so a link preview can't use it up; opening it twice is fine.
  for (let i = 0; i < 2; i++) {
    const [s, page, headers] = await req('GET', link.claim_path);
    assert.equal(s, 200);
    assert.match(page, /makes a new token for <strong>octo-cat<\/strong>[^]*<form method="post"><button type="submit" class="primary">Show my token<\/button><\/form>/);
    assert.doesNotMatch(page, /ak_/);
    assert.deepEqual([headers.get('cache-control'), headers.get('referrer-policy'), headers.get('x-robots-tag')], ['no-store', 'no-referrer', 'noindex']);
  }
  // The button: the token, once.
  const lines = [];
  const log = console.info;
  console.info = (...a) => lines.push(a.join(' '));
  let shown;
  try { shown = await req('POST', link.claim_path); } finally { console.info = log; }
  assert.equal(shown[0], 200);
  assert.equal(shown[2].get('cache-control'), 'no-store');
  const token = shown[1].match(/id="claim-token" readonly value="(ak_[\w-]+)"/)[1];
  assert.match(shown[1], /<code>html-server login<\/code>, give it <code>http:\/\/127\.0\.0\.1:\d+<\/code>/);
  assert.deepEqual(await (await fetch(`${base}/api/me`, { headers: { Authorization: `Bearer ${token}` } })).json(), { name: 'octo-cat', is_admin: false });
  assert.ok(lines.some((l) => /^POST \/api\/claim\/… 200 \d+ms$/.test(l)), lines.join('\n')); // the code stays out of the server's log
  assert.ok(!lines.some((l) => l.includes(link.claim_path.split('/').pop())));
  for (const method of ['POST', 'GET']) { // used: gone
    const [s, page] = await req(method, link.claim_path);
    assert.equal(s, 410, method);
    assert.match(page, /This link has been used or has expired/);
  }

  // Running the workflow again: the same user, a new link; the old token works until the link is used.
  const [, again] = await req('POST', '/api/users/octo-cat/claim', { token: admin });
  assert.equal(again.created, false);
  const [, third] = await req('POST', '/api/users/octo-cat/claim', { token: admin });
  assert.equal((await req('GET', again.claim_path))[0], 410); // a new link replaces the unused one
  assert.equal((await req('GET', '/api/me', { token }))[0], 200);
  const next = (await req('POST', third.claim_path))[1].match(/value="(ak_[\w-]+)"/)[1];
  assert.equal((await req('GET', '/api/me', { token }))[0], 401); // replaced
  assert.equal((await req('GET', '/api/me', { token: next }))[0], 200);

  // Expired, unknown, behind a TLS proxy, and a name this server can't take.
  const old = store.claimLink('octo-cat', { minutes: -1 });
  assert.equal((await req('GET', `/api/claim/${old.code}`))[0], 410);
  assert.equal((await req('POST', `/api/claim/${old.code}`))[0], 410);
  assert.equal((await req('GET', '/api/claim/nope'))[0], 410);
  const r = await fetch(`${base}/api/users/someone/claim`, { method: 'POST', headers: { Authorization: `Bearer ${admin}`, 'X-Forwarded-Proto': 'https' } });
  assert.match((await r.json()).claim_url, /^https:\/\/127\.0\.0\.1:\d+\/api\/claim\//);
  assert.equal((await req('POST', '/api/users/not%20a%20name/claim', { token: admin }))[0], 400);
  store.setUsernames('email');
  assert.equal((await req('POST', '/api/users/octo-cat/claim', { token: admin }))[0], 400); // email usernames: not a GitHub login
  store.setUsernames('name');

  // Deleting the user takes their links with them.
  const gone = store.claimLink('octo-cat');
  assert.equal((await req('DELETE', '/api/users/octo-cat', { token: admin }))[0], 200);
  assert.equal(store.claimFor(gone.code), null);
});

test('claims-only users: a token that can make claim links and nothing else', async () => {
  // Made by an admin (API) or from the server's shell (create-user --claims-only).
  assert.equal((await req('POST', '/api/users', { token: admin, body: '{"name":"x","admin":true,"claims_only":true}' }))[0], 400);
  const [made, ci] = await req('POST', '/api/users', { token: admin, body: '{"name":"ci-bot","claims_only":true}' });
  assert.equal(made, 201);
  const bot = ci.token;
  assert.deepEqual((await req('GET', '/api/users', { token: admin }))[1].find((u) => u.name === 'ci-bot'),
    { name: 'ci-bot', is_admin: false, claims_only: true, created_at: store.listUsers().find((u) => u.name === 'ci-bot').created_at });
  assert.deepEqual((await req('GET', '/api/me', { token: bot }))[1], { name: 'ci-bot', is_admin: false, claims_only: true });

  // What it's for: claim links for new and ordinary users.
  const [s, link] = await req('POST', '/api/users/octo-cat/claim', { token: bot });
  assert.equal(s, 201);
  assert.equal(link.created, true);
  assert.equal((await req('POST', link.claim_path))[0], 200);
  store.createUser('dana');
  assert.equal((await req('POST', '/api/users/dana/claim', { token: bot }))[0], 201);
  // Not for admins or accounts like itself: whoever holds the link gets the account.
  for (const name of ['admin', 'ci-bot']) {
    const [st, err] = await req('POST', `/api/users/${name}/claim`, { token: bot });
    assert.equal(st, 403, name);
    assert.match(err.error, /a claims-only token can't make links/);
  }
  assert.equal((await req('POST', '/api/users/admin/claim', { token: admin }))[0], 201); // an admin still can

  // Nothing else: no uploads, no reading as itself, no user management, no other tokens.
  for (const [method, path, body] of [
    ['PUT', '/api/artifacts/note.html', '<p>x</p>'], ['GET', '/api/artifacts'], ['GET', '/'], ['GET', '/api/search?q=x'],
    ['POST', '/api/users', '{"name":"eve"}'], ['GET', '/api/users'], ['POST', '/api/users/dana/token'], ['DELETE', '/api/users/dana'],
    ['POST', '/api/tags', '{"pages":[],"add":["x"]}'], ['GET', '/api/assets'],
  ]) {
    const [st, err] = await req(method, path, { token: bot, body });
    assert.equal(st, 403, `${method} ${path}`);
    if (typeof err === 'object') assert.match(err.error, /only make claim links|admin only/, `${method} ${path}`);
  }
  // It can replace its own token, e.g. if the CI secret leaked; an admin can too.
  const [, rotated] = await req('POST', '/api/me/token', { token: bot });
  assert.equal((await req('GET', '/api/me', { token: bot }))[0], 401);
  assert.equal((await req('POST', '/api/users/someone/claim', { token: rotated.token }))[0], 201);
  // An ordinary user can't make links.
  const plain = store.createUser('plain');
  assert.equal((await req('POST', '/api/users/someone/claim', { token: plain }))[0], 403);
});

test('views behind a reverse proxy: each client counted by its address in X-Forwarded-For', async () => {
  await put('busy.html', '<title>Busy</title><p>busy</p>');
  // Everyone comes from the proxy (127.0.0.1 here), with the same browser.
  for (const ip of ['203.0.113.1', '203.0.113.2', '203.0.113.2']) {
    await fetch(`${base}/pages/busy.html`, { headers: { 'User-Agent': BROWSER, 'X-Forwarded-For': `${ip}, 10.0.0.1` } });
  }
  await fetch(`${base}/pages/busy.html`, { headers: { 'User-Agent': BROWSER } }); // no proxy: the socket's address
  const [, v] = await req('GET', '/api/artifacts/busy.html/views', { token: admin });
  assert.deepEqual([v.views, v.visitor_days], [4, 3]); // was [4, 1]: one visitor a day for everyone
});

test("the server's log never shows a share link's id", async () => {
  const [, a] = await put('secret.html', '<title>Secret</title><p>shh</p>', admin, '?visibility=private');
  const id = a.share_url.split('/').pop();
  const lines = [];
  const log = console.info;
  console.info = (...x) => lines.push(x.join(' '));
  try { assert.equal((await req('GET', a.share_url))[0], 200); } finally { console.info = log; }
  assert.ok(lines.some((l) => /^GET \/v\/… 200 \d+ms$/.test(l)), lines.join('\n'));
  assert.ok(!lines.some((l) => l.includes(id)), lines.join('\n'));
});

test('published folders version all files, honor access changes and restore the selected snapshot', async () => {
  const entry = '<title>Report</title><script src="js/main.js"></script>';
  const files = (js) => Object.entries({ 'index.html': entry, 'js/main.js': js, 'chapter/index.html': '<p>Chapter</p>' })
    .map(([path, data]) => ({ path, base64: Buffer.from(data).toString('base64') }));
  const publish = (members, query = '') => req('PUT', '/api/bundles/report.html' + query, { token: admin, body: JSON.stringify({ files: members }) });
  const directory = (body) => body.match(/<base href="([^"]+\/)index\.html">/)[1];
  const [created, page] = await publish(files('first'));
  assert.equal(created, 201);
  const first = directory((await req('GET', page.url))[1]);
  const [, js, headers] = await req('GET', first + 'js/main.js');
  assert.equal(js, 'first');
  assert.match(headers.get('content-type'), /javascript/);
  assert.match(headers.get('content-security-policy'), /sandbox/);
  assert.equal(headers.get('access-control-allow-origin'), '*');
  assert.equal((await req('GET', first + 'chapter/'))[1], '<p>Chapter</p>');
  assert.equal((await publish(files('broken').slice(1)))[0], 400);
  assert.equal((await publish([...files('x'), files('x')[0]]))[0], 400);
  assert.equal((await publish(files('second'), '?base=1'))[0], 200);
  assert.equal((await publish(files('stale'), '?base=1'))[0], 409);
  const latest = directory((await req('GET', page.url + '?embed=external'))[1]);
  assert.equal((await req('GET', latest + 'js/main.js'))[1], 'second');
  assert.equal((await req('GET', first + 'js/main.js'))[1], 'first');
  assert.match((await req('GET', '/api/artifacts/report.html/diff'))[1], /js\/main\.js/);
  assert.equal((await req('GET', first.replace('/1/', '/2/') + 'js/main.js'))[0], 404);
  await put('report.html', '<title>Edited entry</title>');
  assert.equal((await req('GET', directory((await req('GET', page.url))[1]) + 'js/main.js'))[1], 'second');
  await req('POST', '/api/artifacts/report.html/versions/1/restore', { token: admin });
  assert.equal((await req('GET', directory((await req('GET', page.url))[1]) + 'js/main.js'))[1], 'first');
  const [, priv] = await req('POST', '/api/artifacts/report.html/visibility?to=private', { token: admin });
  assert.equal((await req('GET', first + 'js/main.js'))[0], 404);
  const shared = directory((await req('GET', priv.share_url + '?v=2'))[1]);
  assert.equal((await req('GET', shared + 'js/main.js'))[1], 'second');
  await req('POST', '/api/artifacts/report.html/share', { token: admin });
  assert.equal((await req('GET', shared + 'js/main.js'))[0], 404);
});

const bundleBody = (contents) => JSON.stringify({ files: Object.entries(contents)
  .map(([path, value]) => ({ path, base64: Buffer.from(value).toString('base64') })) });

test('bundle reads are versioned, byte-bounded and subject to page access', async () => {
  const route = '/api/bundles/reports/forecast.html';
  const outsider = store.createUser('reader'), binary = Buffer.from([0, 255, 252, 12, 216, 255]);
  const entry = '<title>First</title>';
  const body = bundleBody({ 'index.html': entry, 'bin/raw.png': binary, 'empty.txt': '', 'invalid.js': binary, 'large.txt': 'z'.repeat(17000) });
  const [, first] = await req('PUT', route + '?visibility=private', { token: admin, body });
  await put(first.slug, '<title>Second</title>');
  const read = (suffix = '') => req('GET', route + suffix, { token: admin });
  for (const token of [undefined, outsider]) {
    for (const path of [route, route + '?path=bin/raw.png', '/api/feedback/reports/forecast.html']) {
      assert.equal((await req('GET', path, { token }))[0], 404);
    }
  }
  const [, manifest] = await read('?v=1');
  assert.deepEqual([manifest.version, manifest.latest_version, manifest.file_count, manifest.can_edit], [1, 2, 5, true]);
  assert.doesNotMatch(JSON.stringify(manifest), /First|share_url|_bundle|base64|zzzz/);
  const [, old] = await read('?path=index.html&v=1');
  assert.deepEqual([old.text, old.size, old.truncated], [entry, entry.length, false]);
  assert.equal(old.sha256, manifest.files.find((f) => f.path === 'index.html').sha256);
  assert.equal((await read('?path=index.html'))[1].text, '<title>Second</title>');
  const [, large] = await read('?path=large.txt');
  assert.deepEqual([large.text.length, large.size, large.next_offset, large.truncated], [16384, 17000, 16384, true]);
  const [, firstPart] = await read('?path=bin/raw.png&limit=4');
  const [, rest] = await read(`?path=bin/raw.png&offset=${firstPart.next_offset}`);
  assert.equal(firstPart.mime, 'image/png');
  assert.deepEqual(Buffer.concat([firstPart, rest].map((p) => Buffer.from(p.base64, 'base64'))), binary);
  assert.equal(rest.next_offset, null);
  assert.equal((await read('?path=empty.txt'))[1].text, '');
  assert.equal((await read('?path=invalid.js'))[1].base64, binary.toString('base64'));
  assert.equal((await read('?path=invalid.js&encoding=utf8'))[0], 400);
  for (const suffix of ['?v=3', '?path=missing.js', '?path=index.html&v=0']) assert.equal((await read(suffix))[0], 404);
  for (const suffix of ['?limit=0', '?limit=101', '?offset=-1', '?path=', '?path=..%2Fx', '?path=index.html&limit=65537',
    '?path=empty.txt&offset=1', '?path=index.html&encoding=url']) assert.equal((await read(suffix))[0], 400, suffix);
  await req('POST', '/api/artifacts/reports/forecast.html/visibility?to=public', { token: admin });
  assert.equal((await req('GET', route))[1].can_edit, false);
  assert.equal((await req('GET', route + '?path=index.html&v=1'))[1].text, entry);
});

test('bundle listings, comparison summaries and edit previews avoid reading unrelated bytes', (t) => {
  const owner = store.userForToken(admin).id, slug = 'bounded.html';
  const entry = Buffer.from('<title>Site</title>' + 'x'.repeat(65536));
  const bundle = new Map([['index.html', entry], ['image.png', Buffer.alloc(65536)], ['main.css', Buffer.from('red')]]);
  store.putVersion(owner, slug, entry, { bundle });
  store.putVersion(owner, slug, entry, { bundle: new Map(bundle).set('main.css', Buffer.from('blue')) });
  const reads = [t.mock.method(store, 'one'), t.mock.method(store, 'all')];
  // Count byte arrays returned by either database, independent of the SQL used.
  const bytes = () => reads.flatMap((read) => read.mock.calls.flatMap(({ result }) => [result].flat()))
    .flatMap((row) => Object.values(row ?? {})).filter(ArrayBuffer.isView).map((v) => v.byteLength);
  assert.equal(store.listBundleFiles(slug, owner).file_count, 3);
  assert.deepEqual(store.diff(slug, owner, 1, 2, 'files').files.map((f) => f.path), ['main.css']);
  const changes = [{ op: 'replace', path: 'main.css', text: 'green' }];
  assert.ok(store.patchBundle(owner, slug, { base: 2, changes, dryRun: true }).dry_run);
  assert.deepEqual(bytes(), []);
  assert.equal(store.readBundleFile(slug, owner, { path: 'index.html', limit: 8 }).text, '<title>S');
  assert.equal(store.readBundleFile(slug, owner, { path: 'image.png', limit: 8 }).size, 65536);
  assert.ok(bytes().every((n) => n <= 9), 'a slice needs at most one extra byte for a UTF-8 boundary');
});

test('a multi-file edit and its metadata commit together or roll back together', async () => {
  const route = '/api/bundles/overview.html', entry = '<title>Original</title>';
  const body = bundleBody({ 'index.html': entry, 'before.js': 'x', 'remove.csv': 'x,y', 'keep.txt': 'old' });
  const [, first] = await req('PUT', route + '?visibility=private', { token: admin, body });
  const patch = (options) => req('PATCH', route, { token: admin, body: JSON.stringify(options) });
  const read = async (path) => (await req('GET', `${route}?path=${path}`, { token: admin }))[1];
  const changes = [
    { path: 'index.html', op: 'edit', old_text: 'Original', new_text: 'Changed $&' },
    { path: 'before.js', op: 'replace', text: 'const x = 3;\r\n' },
    { path: 'remove.csv', op: 'delete' }, { path: 'icons/mark.png', op: 'add', base64: 'AP8=' },
    { path: 'empty.txt', op: 'add', text: '' },
  ];
  const options = { base_version: 1, changes, note: 'Revise', category: 'finance', made: { tool: 'Test agent' } };
  const before = store.revision;
  // These validations run after the version and its files have been written.
  for (const invalid of [{ category: '??' }, { made: { other: 'unknown' } }]) {
    assert.equal((await patch({ ...options, ...invalid }))[0], 400);
    assert.equal(store.find(first.slug).latest_version, 1);
    assert.equal(store.one('SELECT COUNT(*) AS n FROM bundle_files WHERE n = 2').n, 0);
  }
  assert.equal(store.revision, before);
  const [status, changed] = await patch(options);
  assert.deepEqual([status, changed.file_count, changed.version, changed.visibility], [200, 5, 2, 'private']);
  assert.equal(changed.versions, undefined);
  assert.equal((await read('index.html')).text, '<title>Changed $&</title>');
  assert.equal((await read('before.js')).text, 'const x = 3;\r\n');
  assert.equal((await read('icons/mark.png')).base64, 'AP8=');
  assert.equal((await read('keep.txt')).text, 'old');
  assert.equal((await read('empty.txt')).text, '');
  assert.equal((await read('remove.csv')).details.code, 'file_not_found');
  const [, page] = await req('GET', '/api/artifacts/overview.html', { token: admin });
  assert.deepEqual([page.title, page.category, page.versions[1].note, page.made.tool, page.share_url], ['Changed $&', 'finance', 'Revise', 'Test agent', first.share_url]);
  assert.deepEqual(slugs((await req('GET', '/api/artifacts?q=Changed', { token: admin }))[1]), [first.slug]);
});

test('a bundle patch requires one current base, exact name, edit permission and an active bundle', async () => {
  const reader = store.createUser('reader'), route = '/api/bundles/live.html';
  const change = { op: 'replace', path: 'app.js', text: 'a' };
  const body = JSON.stringify({ base_version: 1, changes: [change] });
  await put('plain.html', 'plain');
  assert.equal((await req('PATCH', '/api/bundles/plain.html', { token: admin, body }))[1].details.code, 'not_a_bundle');
  assert.equal((await req('PATCH', route, { token: admin, body }))[0], 404);
  assert.equal(store.find('live.html'), undefined);
  await req('PUT', route, { token: admin, body: bundleBody({ 'index.html': 'A', 'app.js': 'base' }) });
  assert.equal((await req('PATCH', route, { body }))[0], 401);
  assert.equal((await req('PATCH', route, { token: reader, body }))[0], 403);
  assert.equal((await req('PATCH', '/api/bundles/live', { token: admin, body }))[0], 404);
  for (const base_version of [undefined, 0, 1.5, '1']) {
    assert.equal((await req('PATCH', route, { token: admin, body: JSON.stringify({ base_version, changes: [change] }) }))[0], 400);
  }
  const answers = await Promise.all(['one', 'two'].map((text) => req('PATCH', route, {
    token: admin, body: JSON.stringify({ base_version: 1, changes: [{ ...change, text }, { op: 'add', path: text + '.js', text }] }),
  })));
  assert.deepEqual(answers.map(([s]) => s).sort(), [200, 409]);
  assert.equal(answers.find(([s]) => s === 409)[1].details.code, 'version_conflict');
  const winner = answers[0][0] === 200 ? 'one' : 'two';
  assert.equal((await req('GET', route + '?path=app.js'))[1].text, winner);
  assert.deepEqual((await req('GET', route))[1].files.map((f) => f.path), ['app.js', 'index.html', winner + '.js']);
  assert.equal(store.find('live.html').latest_version, 2);
  await req('DELETE', '/api/artifacts/live.html', { token: admin });
  assert.equal((await req('PATCH', route, { token: admin, body: JSON.stringify({ base_version: 2, changes: [change] }) }))[0], 409);
  assert.equal((await req('GET', route, { token: reader }))[0], 404);
});

test('the manifest check detects replacement pages and changes in sharing at the same version', async () => {
  const route = '/api/bundles/shared.html', page = '/api/artifacts/shared.html';
  const create = () => req('PUT', route, { token: admin, body: bundleBody({ 'index.html': 'entry', 'a.js': 'old' }) });
  const manifest = async () => (await req('GET', route, { token: admin }))[1];
  const patch = (base_check) => req('PATCH', route, { token: admin, body: JSON.stringify({
    base_version: 1, base_check, changes: [{ op: 'replace', path: 'a.js', text: 'new' }],
  }) });
  await create();
  const original = await manifest();
  await req('POST', page + '/visibility?to=private', { token: admin });
  assert.equal((await patch(original.base_check))[1].details.code, 'snapshot_conflict');
  await req('POST', page + '/visibility?to=public', { token: admin });
  const fresh = await manifest();
  await req('DELETE', page, { token: admin });
  await req('DELETE', page + '?purge=1', { token: admin });
  assert.equal((await create())[0], 201);
  const recreated = await manifest();
  assert.deepEqual(recreated.files, original.files);
  assert.equal(recreated.version, 1);
  assert.equal((await patch(fresh.base_check))[0], 409);
  assert.equal((await patch(recreated.base_check))[0], 200);
});

test('invalid bundle changes fail closed, including accumulated byte and file limits', async (t) => {
  const route = '/api/bundles/checks.html', entry = 'index.html', path = 'data.js';
  const seed = { [entry]: 'A'.repeat(256), [path]: 'aaaa', 'raw.png': Buffer.from([0xff, 2]) };
  await req('PUT', route, { token: admin, body: bundleBody(seed) });
  const patch = (changes, extra = {}) => req('PATCH', route, { token: admin, body: JSON.stringify({ base_version: 1, changes, ...extra }) });
  const good = { op: 'add', path: 'new.js', text: 'ok' }, replace = { op: 'replace', path, text: 'new' };
  // A bad second operation must never commit the first.
  for (const bad of [null, good, { op: 'remove', path }, { op: 'delete', path, text: '' }, { op: 'delete', path: entry },
    { ...replace, path: entry, text: '' }, { ...replace, text: '\ud800' }, { ...replace, base64: '' },
    { op: 'replace', path, base64: 'AA' }, { ...replace, text: 'aaaa' }, { ...replace, if_sha256: 'bad' },
    { op: 'edit', path, old_text: '', new_text: 'x' }, { op: 'edit', path: 'raw.png', old_text: 'a', new_text: 'b' },
    ...['../a', 'a/.b', 'a//b', 'node_modules/a', 'a\\b', 'a\0b', '/absolute', 'a'.repeat(1025)].map((path) => ({ ...good, path }))]) {
    assert.equal((await patch([good, bad]))[0], 400, JSON.stringify(bad));
  }
  for (const [change, code] of [
    [{ ...good, path }, 'file_exists'], [{ op: 'delete', path: 'missing' }, 'file_not_found'],
    [{ op: 'edit', path, old_text: 'aaa', new_text: 'a' }, 'ambiguous_match'],
    [{ op: 'edit', path, old_text: 'z', new_text: 'a' }, 'no_match'],
  ]) assert.equal((await patch([good, change]))[1].details.code, code);
  // Separate the operation limit from the final file count. Every path is unique.
  const additions = Array.from({ length: 510 }, (_, i) => ({ ...good, path: i + '.js' }));
  const remove = { op: 'delete', path: 'raw.png' };
  assert.equal((await patch([]))[0], 400);
  assert.equal((await patch(additions))[0], 400); // 510 operations, 513 files
  assert.equal((await patch([remove, replace, ...additions], { dry_run: true }))[1].file_count, 512);
  assert.equal((await patch([remove, { op: 'delete', path }, good, ...additions]))[0], 400); // 513 operations, 512 files
  for (const extra of [{ visibility: 'public' }, { dry_run: 'false' }, { base_check: null }, { note: 1 }, { note: 'é'.repeat(513) }]) {
    assert.equal((await patch([good], extra))[0], 400);
  }
  assert.equal((await patch([good], { note: 'é'.repeat(512), dry_run: true }))[0], 200);
  const original = MAX_BODY_BYTES;
  t.after(() => setUploadLimits({ body: original }));
  setUploadLimits({ body: 300 });
  const [status, error] = await patch([{ ...good, text: 'y'.repeat(50) }]);
  assert.equal(status, 413);
  assert.match(error.error, /resulting bundle/);
  const [, current] = await req('GET', route);
  assert.deepEqual([current.version, current.file_count], [1, 3]);
  assert.equal((await req('GET', route + '?path=data.js'))[1].text, seed[path]);
});

test('open feedback follows reader permissions, anchor context and new activity on old threads', async (t) => {
  const name = 'reviewed.html', route = '/api/feedback/' + name;
  const author = store.userForToken(store.createUser('reviewer')).id;
  await put(name, '<title>Sales</title>');
  await put('reviewed/feedback.html', '<title>Comments</title>');
  assert.equal((await req('GET', '/api/artifacts/reviewed/feedback'))[1].slug, 'reviewed/feedback.html');
  const clock = t.mock.method(Date, 'now', () => 1_000);
  const anchor = { quote: 'Sales', prefix: 'Q3 ', suffix: ' (USD)' };
  const old = store.addComment(author, name, 'Original', 1, null, anchor);
  const done = store.addComment(author, name, 'Closed');
  store.resolveComment(author, done.id, true);
  await put(name, '<title>Sales to date</title>');
  const fresh = store.addComment(author, name, 'Current');
  clock.mock.restore();
  const reply = store.addComment(author, name, 'Follow-up', null, old.id);
  const [, page] = await req('GET', route + '?since=2');
  assert.equal(page.can_edit, false);
  assert.deepEqual(page.threads.map((r) => [r.id, r.can_resolve, r.stale, r.anchor, r.replies[0].id]), [[old.id, false, true, anchor, reply.id]]);
  assert.deepEqual((await req('GET', route + '?version=2'))[1].threads.map((r) => r.id), [fresh.id]);
  const [, batch] = await req('GET', route + '?limit=1', { token: admin });
  assert.equal(batch.threads[0].can_resolve, true);
  store.resolveComment(author, fresh.id, true);
  const [, rest] = await req('GET', route + '?cursor=' + batch.next_cursor, { token: admin });
  assert.deepEqual(rest.threads.map((r) => r.id), [old.id]);
  assert.equal(rest.next_cursor, null);
  const pastedLink = '/v/0123456789abcdef';
  const pasted = store.addComment(author, name, 'See ' + pastedLink, 2, null, { quote: pastedLink });
  store.addComment(author, name, 'Also ' + pastedLink, null, pasted.id);
  const [, exported] = await req('GET', route + '?version=2');
  assert.doesNotMatch(JSON.stringify(exported), /0123456789abcdef/);
  assert.match(exported.threads[0].body, /share link omitted/);
  assert.ok((await req('GET', '/api/artifacts/' + name + '/comments'))[1].some((c) => c.body === 'See ' + pastedLink));
  for (const q of ['limit=0', 'limit=51', 'since=bogus', 'cursor=oops']) assert.equal((await req('GET', route + '?' + q))[0], 400);
  assert.equal((await req('GET', route + '?version=3'))[0], 404);
  await req('DELETE', '/api/artifacts/' + name, { token: admin });
  assert.equal((await req('GET', route))[0], 404);
});

test('public link previews use the addressed version and escape author metadata', async () => {
  await put('preview.html', '<title>First &amp; best</title><meta name="description" content=\'A "quote"\'>');
  await put('preview.html', '<title>Second</title><p>Visible summary</p>');
  for (const dest of ['document', 'empty']) {
    const html = await (await fetch(base + '/pages/preview.html?v=1', { headers: { 'Sec-Fetch-Dest': dest } })).text();
    assert.match(html, /og:title" content="First &amp; best"/);
    assert.match(html, /og:description" content="A &quot;quote&quot;"/);
    assert.ok(html.includes(base + '/pages/preview.html?v=1'));
  }
  const [, latest] = await req('GET', '/pages/preview.html');
  assert.match(latest, /og:title" content="Second"/);
  assert.match(latest, /og:description" content="[^"]*Visible summary/);
  await put('notebook-note.md', '---\ndescription: A short note\n---\n# Note');
  assert.match((await req('GET', '/notebook-note.md'))[1], /og:description" content="A short note"/);
  const [, priv] = await req('POST', '/api/artifacts/preview.html/visibility?to=private', { token: admin });
  assert.doesNotMatch((await req('GET', priv.share_url))[1], /property="og:/);
  assert.equal((await req('GET', '/pages/preview.html'))[0], 404);
});

test('a page made from a type keeps files beside it, served next to the page, until new ones are sent', async () => {
  const content = { title: 'Session', events: [{ kind: 'tool', id: 'e0', name: 'Bash', summary: 'ls', input: 'ls', result: 'a…', more: true, detail: 0 }] };
  const detail = JSON.stringify({ e0: { result: 'a'.repeat(5000) } });
  const send = (body) => req('PUT', '/api/artifacts/traces/s.html/content', { token: admin, body: JSON.stringify(body) });
  // Paths stay inside the page; index.html is the page's own.
  for (const files of [[{ path: '../x.json', text: '1' }], [{ path: 'index.html', text: 'x' }], [{ path: 'a.json' }], 'x']) {
    assert.equal((await send({ type: 'trace', content, files }))[0], 400);
  }
  const [s] = await send({ type: 'trace', content, files: [{ path: 'details/0.json', text: detail }, { path: 'images/0.png', base64: PNG.toString('base64') }] });
  assert.equal(s, 201);
  assert.deepEqual((await req('GET', '/api/artifacts/traces/s.html/content', { token: admin }))[1].files, ['details/0.json', 'images/0.png']);
  // The page is given a base beside its files, which any reader of the page can fetch.
  const [, html] = await req('GET', '/traces/s.html?raw=1', { token: admin, raw: true });
  const based = html.match(/<base href="(\/_bundle\/[^"]+)"/)?.[1];
  assert.ok(based);
  const beside = (path) => new URL(path, `http://x${based}`).pathname;
  const [fs, body, headers] = await req('GET', beside('details/0.json'), { raw: true });
  assert.deepEqual([fs, body, headers.get('access-control-allow-origin')], [200, detail, '*']);
  assert.equal((await req('GET', beside('images/0.png'), { raw: true }))[0], 200);
  // New content alone keeps the files; an empty list drops them.
  await send({ content: { ...content, title: 'Session, renamed' } });
  assert.deepEqual((await req('GET', '/api/artifacts/traces/s.html/content', { token: admin }))[1].files, ['details/0.json', 'images/0.png']);
  await send({ content, files: [] });
  assert.equal((await req('GET', '/api/artifacts/traces/s.html/content', { token: admin }))[1].files, undefined);
});

test('recent pages: viewed is the browser\'s cookie, kept with the account when signed in; added by anyone and by you; pins of your own', async () => {
  // The client and server share this event loop. Seeding 205 pages synchronously
  // can outlast the idle timeout before the client can retire its connection.
  server.keepAliveTimeout = 0;
  const pal = store.createUser('recent-pal');
  await put('recent/one.html', '<title>One</title>');
  await put('recent/two.md', '# Two');
  await put('recent/secret.html', '<title>Secret</title>', admin, '?visibility=private');
  await put('recent/pal.html', '<title>Pal</title>', pal);
  await req('POST', '/api/artifacts/recent/one.html/pin', { token: admin }); // featured doesn't jump the queue
  let jar = '';
  // A browser tab: it keeps the cookie the server sets and sends it back.
  const open = async (path, { dest = 'document', token } = {}) => {
    const r = await fetch(base + path, { headers: { 'user-agent': BROWSER, ...(dest ? { 'sec-fetch-dest': dest } : {}), 'sec-fetch-site': 'none', ...(jar ? { cookie: jar } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) } });
    const set = r.headers.get('set-cookie');
    if (set) jar = set.split(';')[0];
    await r.text();
    return set;
  };
  const recent = async (token, qs = '') => {
    const r = await fetch(`${base}/api/recent${qs}`, { headers: { ...(jar ? { cookie: jar } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) } });
    const body = await r.json();
    return { viewed: slugs(body.viewed), added: slugs(body.added), mine: slugs(body.added_by_you), pinned: slugs(body.pinned), body };
  };
  const first = await recent();
  assert.deepEqual([first.viewed, first.added, first.mine, first.pinned], [[], ['recent/pal.html', 'recent/two.md', 'recent/one.html'], [], []]);

  const set = await open('/pages/recent/one.html');
  assert.match(set, /^recent=\d+-[0-9a-z]+; Path=\/; Max-Age=31536000; HttpOnly; SameSite=Lax$/); // the page's id and when
  await open('/pages/recent/two.md');
  await open('/pages/recent/pal.html');
  assert.deepEqual((await recent()).viewed, ['recent/pal.html', 'recent/two.md', 'recent/one.html']);
  await open('/pages/recent/one.html'); // again: it moves to the front, once
  const anon = await recent();
  assert.deepEqual(anon.viewed, ['recent/one.html', 'recent/pal.html', 'recent/two.md']);
  assert.ok(Math.abs(anon.body.viewed[0].viewed_at - Date.now() / 1000) < 60);
  assert.deepEqual((await recent(null, '?limit=1')).viewed, ['recent/one.html']);

  // Not a view of the browser's: a card's preview, the iframe inside the page bar, curl.
  const before = jar;
  assert.equal(await open('/pages/recent/two.md?preview=1', { dest: 'iframe' }), null);
  assert.equal(await open('/pages/recent/two.md?embed=bar', { dest: 'iframe' }), null);
  assert.equal(await open('/pages/recent/two.md', { dest: '' }), null);
  assert.equal(jar, before);

  // A share link counts as opening the page, but only someone who may read it sees it listed.
  const share = store.find('recent/secret.html').share_id;
  assert.ok(await open(`/v/${share}`));
  assert.deepEqual((await recent()).viewed, ['recent/one.html', 'recent/pal.html', 'recent/two.md']);

  // Signed in, the browser's list is saved to the account: the same list with no cookie (another device).
  assert.deepEqual((await recent(admin)).viewed, ['recent/secret.html', 'recent/one.html', 'recent/pal.html', 'recent/two.md']);
  const browser = jar;
  jar = '';
  assert.deepEqual((await recent(admin)).viewed, ['recent/secret.html', 'recent/one.html', 'recent/pal.html', 'recent/two.md']);
  assert.deepEqual((await recent(pal)).viewed, []); // each person's own
  assert.deepEqual((await recent()).viewed, []);
  // Pal's browser said it opened the private page (by its link): the history never keeps what pal can't read.
  jar = browser;
  assert.deepEqual((await recent(pal)).viewed, ['recent/one.html', 'recent/pal.html', 'recent/two.md']);
  assert.equal(store.all('SELECT 1 FROM recent_views WHERE user_id = ?', store.userForToken(pal).id).length, 3);
  // A cookie from 0.27.0 is ids alone; one that isn't ids is ignored.
  jar = `recent=${store.find('recent/two.md').id}`;
  assert.deepEqual((await recent()).viewed, ['recent/two.md']);
  jar = 'recent=abc';
  assert.deepEqual((await recent()).viewed, []);
  jar = `recent=${Array.from({ length: 30 }, (_, i) => `${i + 1}-zz`).join('.')}`;
  assert.equal((await open('/pages/recent/one.html')).split(';')[0].split('.').length, 20); // the browser keeps 20

  // The account keeps the newest 200.
  const me = store.userForToken(admin).id;
  store.noteViewed(me, Array.from({ length: 4 }, (_, i) => ({ id: store.find('recent/one.html').id, at: 5000 + i })));
  assert.equal(store.all('SELECT 1 FROM recent_views WHERE user_id = ?', me).length, 4); // a page is in it once
  for (let i = 0; i < 205; i++) store.putVersion(me, `recent/bulk-${i}.html`, Buffer.from('<p>x</p>'));
  store.noteViewed(me, Array.from({ length: 205 }, (_, i) => ({ id: store.find(`recent/bulk-${i}.html`).id, at: 9e9 + i })));
  assert.equal(store.all('SELECT 1 FROM recent_views WHERE user_id = ?', me).length, 200);
  assert.equal((await recent(admin, '?limit=500')).viewed.length, 200);
  assert.equal((await recent(admin)).viewed.length, 5); // the API default

  // A page that's deleted drops out. Clearing forgets the browser's list and the account's.
  jar = browser;
  await req('DELETE', '/api/artifacts/recent/two.md', { token: admin });
  assert.deepEqual((await recent(pal)).viewed, ['recent/one.html', 'recent/pal.html']);
  const cleared = await fetch(`${base}/api/recent`, { method: 'DELETE', headers: { cookie: jar, authorization: `Bearer ${pal}` } });
  assert.match(cleared.headers.get('set-cookie'), /^recent=; Path=\/; Max-Age=0;/);
  jar = '';
  assert.deepEqual((await recent(pal)).viewed, []);

  // Added: the newest pages you may read, whoever made them; and your own alone.
  assert.deepEqual((await recent(null, '?limit=200')).added.filter((s) => !s.includes('bulk')), []); // admin's 205 are newer
  assert.deepEqual((await recent(null, '?limit=1')).added, ['recent/bulk-204.html']);
  assert.deepEqual((await recent(pal)).mine, ['recent/pal.html']);
  assert.equal((await recent(pal)).added.length, 5);
  assert.equal((await recent(admin, '?limit=500')).mine.length, 200); // a list is at most 200

  // Pins of your own: any page you may read, seen by you alone; featuring is still the owner's.
  assert.equal((await req('POST', '/api/artifacts/recent/one.html/my-pin'))[0], 401);
  assert.equal((await req('POST', '/api/artifacts/recent/secret.html/my-pin', { token: pal }))[0], 404);
  assert.deepEqual((await req('POST', '/api/artifacts/recent/one.html/my-pin', { token: pal }))[1], { slug: 'recent/one.html', pinned_by_you: true });
  await req('POST', '/api/artifacts/recent/one.html/my-pin', { token: pal }); // twice is once
  await req('POST', '/api/artifacts/recent/pal.html/my-pin', { token: pal });
  assert.deepEqual((await recent(pal)).pinned, ['recent/pal.html', 'recent/one.html']);
  assert.equal((await req('GET', '/api/recent?limit=1', { token: pal }))[1].pinned.length, 1);
  assert.deepEqual((await recent(admin)).pinned, []);
  assert.equal((await req('GET', '/api/artifacts/recent/one.html', { token: pal }))[1].pinned_by_you, true);
  assert.equal((await req('GET', '/api/artifacts/recent/one.html', { token: admin }))[1].pinned_by_you, false);
  assert.equal((await req('GET', '/api/artifacts/recent/pal.html', { token: pal }))[1].pinned, false); // not featured
  await req('DELETE', '/api/artifacts/recent/one.html/my-pin', { token: pal });
  assert.deepEqual((await recent(pal)).pinned, ['recent/pal.html']);
  await req('POST', '/api/artifacts/recent/one.html/visibility', { token: admin, body: JSON.stringify({ visibility: 'private' }) });
  await req('POST', '/api/artifacts/recent/one.html/my-pin', { token: admin });
  assert.deepEqual((await recent(admin)).pinned, ['recent/one.html']);

  // The pages: the menu on every site page, the lists in full, and your pins on the plain home page.
  const [, home] = await req('GET', '/');
  assert.match(home, /<section class="recent-lists" data-recent-full="pinned" data-hide-empty data-hide-searching hidden>/);
  assert.match(home, /\/_static\/recent\.js/);
  for (const path of ['/?q=one', '/?category=x', '/recent/', '/gallery']) assert.doesNotMatch((await req('GET', path))[1], /data-recent-full/, path);
  const [status, full] = await req('GET', '/account/recent');
  assert.equal(status, 200);
  for (const kind of ['viewed', 'pinned', 'added_by_you', 'added']) assert.match(full, new RegExp(`data-recent-full="${kind}"`));
  assert.match(full, /data-recent-limit="200"/);
  // A note is sandboxed and can't sign in: its bar links to that page, and keeps the theme switch.
  const note = await (await fetch(`${base}/pages/recent/pal.html`, { headers: { 'user-agent': BROWSER } })).text();
  assert.doesNotMatch(note, /data-user-menu/);
  await put('recent/note.md', '# Note');
  const md = (await req('GET', '/pages/recent/note.md'))[1];
  assert.match(md, /<details class="user-menu reading-menu">[^]*href="\/account\/recent" target="_top"[^]*href="\/stats" target="_top"/);
  assert.match(md, /data-theme-toggle/);
  assert.doesNotMatch(md, /data-user-menu/);
});

test('the passes that read every page read them a few at a time, and miss none', async () => {
  const me = store.userForToken(admin).id;
  await put('batch/hub.md', '# Hub');
  // More pages than one batch holds, each linking to the hub, the last with two versions.
  for (let i = 0; i < 45; i++) store.putVersion(me, `batch/p${i}.md`, Buffer.from(`---\ntype: metric\n---\n# P${i}\n\nzebrafish${i} [[batch/hub]]`));
  store.putVersion(me, 'batch/p44.md', Buffer.from('---\ntype: metric\n---\n# P44\n\nzebrafish44 again [[batch/hub]]'));
  const linked = () => store.backlinks(store.find('batch/hub.md'), me).filter((b) => b.slug.startsWith('batch/p')).length;
  const typed = () => store.all("SELECT 1 FROM artifacts WHERE slug LIKE 'batch/p%' AND concept_type = 'metric'").length;
  assert.deepEqual([linked(), typed()], [45, 45]);
  let reads = 0, most = 0;
  const all = store.all.bind(store);
  store.all = (sql, ...args) => {
    const rows = all(sql, ...args);
    if (/v\.html/.test(sql)) { reads++; most = Math.max(most, rows.length); }
    return rows;
  };
  try {
    store.run("UPDATE artifacts SET concept_type = '' WHERE slug LIKE 'batch/p%'");
    store.run("DELETE FROM meta WHERE key = 'concept_types'");
    store.ensureConceptTypes();
    store.ensureLinks({ force: true });
    store.ensureSearchIndex({ force: true });
    assert.ok(most <= 20 && reads >= 9, `${reads} reads, ${most} at most`); // three passes over 46 or more pages
    assert.deepEqual([linked(), typed()], [45, 45]);
    for (const i of [0, 20, 44]) assert.ok(JSON.stringify((await req('GET', `/api/search?q=zebrafish${i}`, { token: admin }))[1]).includes(`batch/p${i}.md`), `p${i} is searchable`);
    // Every version, not only the latest, in order and once each.
    const seen = [];
    store.eachVersion('a.slug, v.n', { latest: false, where: "a.slug LIKE 'batch/p4%'" }, (r) => seen.push(`${r.slug}@${r.n}`));
    assert.equal(seen.length, 7); // p4, p40 to p43, and both versions of p44
    assert.deepEqual(seen.slice(-2), ['batch/p44.md@1', 'batch/p44.md@2']);
    assert.equal(new Set(seen).size, 7);
  } finally { store.all = all; }
});

test("a card's preview: sent once and reused while it's the same; a note's carries no typefaces", async () => {
  await put('thumbs/page.html', '<title>Thumb</title><p>one</p>');
  await put('thumbs/note.md', '# Note\n\nA few words.');
  await put('thumbs/secret.html', '<title>Secret</title>', admin, '?visibility=private');
  const get = (path, headers = {}) => fetch(base + path, { headers });

  const first = await get('/pages/thumbs/page.html?preview=1&v=1');
  const tag = first.headers.get('etag');
  assert.match(tag, /^W\/"[\w-]{27}"$/);
  assert.equal(first.headers.get('cache-control'), 'private, no-cache'); // kept, and asked about every time
  assert.match(await first.text(), /<p>one<\/p>/);
  const again = await get('/pages/thumbs/page.html?preview=1&v=1', { 'if-none-match': tag });
  assert.deepEqual([again.status, await again.text(), again.headers.get('etag')], [304, '', tag]);
  assert.equal(again.headers.get('content-security-policy'), 'sandbox allow-scripts');
  assert.equal((await get('/pages/thumbs/page.html?preview=1&v=1', { 'if-none-match': `"other", ${tag}` })).status, 304);
  assert.equal((await get('/pages/thumbs/page.html?preview=1&v=1', { 'if-none-match': '"other"' })).status, 200);
  // A new version is a different preview, and so is the same note in the other theme.
  await put('thumbs/page.html', '<title>Thumb</title><p>two</p>');
  const next = await get('/pages/thumbs/page.html?preview=1', { 'if-none-match': tag });
  assert.equal(next.status, 200);
  assert.notEqual(next.headers.get('etag'), tag);
  const light = (await get('/pages/thumbs/note.md?preview=1')).headers.get('etag');
  assert.equal((await get('/pages/thumbs/note.md?preview=1', { 'if-none-match': light, cookie: 'theme=dark' })).status, 200);
  // Who may read it is checked before anything is reused.
  const mine = await get('/pages/thumbs/secret.html?preview=1', { authorization: `Bearer ${admin}` });
  assert.equal(mine.status, 200);
  assert.equal((await get('/pages/thumbs/secret.html?preview=1', { 'if-none-match': mine.headers.get('etag') })).status, 404);
  // Only previews: a page opened to read is as it was.
  const page = await get('/pages/thumbs/page.html?raw=1');
  assert.deepEqual([page.headers.get('etag'), page.headers.get('cache-control')], [null, null]);

  // A note's preview carries no typefaces and asks for none; the note itself still carries them.
  const preview = await (await get('/pages/thumbs/note.md?preview=1')).text();
  const whole = await (await get('/pages/thumbs/note.md')).text();
  assert.doesNotMatch(preview, /@font-face|woff2/);
  assert.match(preview, /<h1 class="article-title">Note<\/h1>/);
  assert.match(whole, /@font-face[^}]*data:font\/woff2/);
  assert.ok(preview.length < 80_000 && whole.length > 150_000, `${preview.length} and ${whole.length}`);
});

test('how a page was made: its publisher says, readers see it, and "Make it my own" copies a prompt', async () => {
  const pal = store.createUser('made-pal');
  await put('made/chart.html', '<title>Sales chart</title><p>bars</p>');
  await put('made/note.md', '# Made note\n\nWords.');
  await put('made/trace.html', '<title>The session</title>', admin, '?visibility=private');
  const set = (name, body, token = admin, qs = '') => req('PUT', `/api/artifacts/${name}/made${qs}`, { token, body: JSON.stringify(body) });
  const get = async (name, token) => (await req('GET', `/api/artifacts/${name}`, { token }))[1];

  assert.equal((await get('made/chart.html')).made, null);
  // Whoever may add versions says how; nobody else.
  assert.equal((await set('made/chart.html', { model: 'x' }, null))[0], 401);
  assert.equal((await set('made/chart.html', { model: 'x' }, pal))[0], 403);
  const [status, saved] = await set('made/chart.html', {
    prompt: '  Chart <b>sales</b> by region.\nUse bars.  ', model: ' Claude  Opus 4.5 ', tool: 'Claude Code',
    skills: ['dataviz', 'html-explainer', 'dataviz', ' '], trace: 'made/trace.html',
  });
  assert.equal(status, 200);
  assert.deepEqual(saved, { slug: 'made/chart.html', version: 1, made: {
    prompt: 'Chart <b>sales</b> by region.\nUse bars.', model: 'Claude Opus 4.5', tool: 'Claude Code', skills: ['dataviz', 'html-explainer'], trace: 'made/trace.html',
  } });
  // Readers see all of it but a trace they may not open.
  const seen = await get('made/chart.html');
  assert.deepEqual(seen.made, { prompt: 'Chart <b>sales</b> by region.\nUse bars.', model: 'Claude Opus 4.5', tool: 'Claude Code', skills: ['dataviz', 'html-explainer'] });
  assert.deepEqual(seen.versions[0].made, seen.made);
  assert.equal((await get('made/chart.html', admin)).made.trace, 'made/trace.html');

  // It belongs to its version: a new one starts with none, and ?v= reaches an older one.
  await put('made/chart.html', '<title>Sales chart</title><p>lines</p>');
  let page = await get('made/chart.html');
  assert.deepEqual([page.made, page.versions[0].made.model, page.versions[1].made], [null, 'Claude Opus 4.5', undefined]);
  await set('made/chart.html', { model: 'Claude Sonnet 4.5', skills: 'a, b' });
  await set('made/chart.html', { tool: 'Codex' }, admin, '?v=1'); // replaces what v1 said, whole
  page = await get('made/chart.html');
  assert.deepEqual([page.made, page.versions[0].made], [{ model: 'Claude Sonnet 4.5', skills: ['a', 'b'] }, { tool: 'Codex' }]);
  assert.deepEqual((await set('made/chart.html', {}, admin, '?v=1'))[1].made, null); // nothing said takes it away
  assert.equal((await get('made/chart.html')).versions[0].made, undefined);

  // Refused: other fields, other shapes, too long, a version that isn't there.
  for (const [body, qs] of [[{ cost: '1' }], [{ model: 7 }], [{ skills: [1] }], [{ prompt: 'x'.repeat(8001) }], [{ model: 'x'.repeat(121) }], [{ trace: '../etc' }], [{ model: 'x' }, '?v=9'], [{ model: 'x' }, '?v=0']]) {
    const [code] = await set('made/chart.html', body, admin, qs ?? '');
    assert.ok(code === 400 || code === 404, `${JSON.stringify(body).slice(0, 40)} ${qs ?? ''}: ${code}`);
  }
  assert.equal((await req('PUT', '/api/artifacts/made/chart.html/made', { token: admin, body: '[1]' }))[0], 400);

  // The History page: the panel, the prompt as text, and the button with what it copies.
  await set('made/chart.html', { prompt: 'Chart <b>sales</b> by region.', model: 'Claude Opus 4.5', tool: 'Claude Code', skills: ['dataviz'], trace: 'made/trace.html' });
  const [, history] = await req('GET', '/history/made/chart.html');
  assert.match(history, /<section class="made" id="made"[^]*<h2 id="made-h">How it was made<\/h2>/);
  assert.match(history, /<dt>Model<\/dt><dd>Claude Opus 4\.5<\/dd><dt>Made in<\/dt><dd>Claude Code<\/dd>/);
  assert.match(history, /<dt>Skills<\/dt><dd><span class="tag">dataviz<\/span><\/dd>/);
  assert.match(history, /<pre class="made-prompt">Chart &lt;b&gt;sales&lt;\/b&gt; by region\.<\/pre>/);
  assert.doesNotMatch(history, /Whole session|made\/trace/); // private, and nobody is signed in
  assert.match(history, /<span class="meta made-with">Claude Opus 4\.5 · Claude Code<\/span>/);
  const copied = (html) => JSON.parse(html.match(/<script id="remix-prompt" type="application\/json">([^]*?)<\/script>/)[1]);
  const prompt = copied(history);
  assert.ok(prompt.startsWith(`Make me my own version of this page: "Sales chart"\n${base}/made/chart.html?v=2\n`));
  assert.match(prompt, /It was made from this prompt:\n\nChart <b>sales<\/b> by region\.\n\nIt was made with Claude Opus 4\.5 in Claude Code\.\nSkills used: dataviz\.\n\nWhat I want different: $/);
  assert.doesNotMatch(history.match(/<script id="remix-prompt"[^]*?<\/script>/)[0], /<b>/); // never markup in the page
  // A page nobody described still has the button: the prompt names the page.
  const [, plain] = await req('GET', '/history/made/note.md');
  assert.match(plain, /Nobody has said how this page was made\./);
  assert.equal(copied(plain), `Make me my own version of this page: "Made note"\n${base}/made/note.md?v=1\n\nRead it first (with the html-server get_page tool and version 1 if you have it, otherwise fetch ${base}/made/note.md?v=1&raw=1), then publish a new page of my own made from it. Leave the original as it is.\n\nWhat I want different: `);

  // The same button under the page bar, in the site's frame and on a note; an older version copies its own.
  const tab = { 'user-agent': BROWSER, 'sec-fetch-dest': 'document', 'sec-fetch-site': 'none' };
  const open = async (path) => (await fetch(base + path, { headers: tab })).text();
  const bar = await open('/pages/made/chart.html?bar=1');
  assert.match(bar, /<a role="menuitem" href="\/history\/made\/chart\.html#made">How it was made<\/a>/);
  assert.match(bar, /<li role="none"><button type="button" class="copy-source remix" data-copy-source="remix-prompt" role="menuitem" /);
  assert.match(copied(bar), /Claude Opus 4\.5 in Claude Code/);
  const earlier = copied(await open('/pages/made/chart.html?bar=1&v=1'));
  assert.doesNotMatch(earlier, /It was made/);
  assert.match(earlier, /get_page tool and version 1/);
  assert.ok(earlier.includes('/made/chart.html?v=1&raw=1'));
  const [, summary] = await req('GET', '/api/artifacts/made/chart.html?summary=1', { token: admin });
  assert.equal(summary.latest_version, 2);
  assert.equal(summary.can_move, true);
  for (const key of ['versions', 'moves', 'made']) assert.ok(!Object.hasOwn(summary, key));
  const [, window] = await req('GET', '/api/artifacts/made/chart.html?summary=history&before=2&limit=1', { token: admin });
  assert.deepEqual(window.versions.map((v) => v.n), [1]);
  assert.ok(!window.moves && !window.made && !window.versions[0].made);
  assert.match(copied(await open('/pages/made/chart.html?frame=1')), /Skills used: dataviz\./);
  await set('made/note.md', { model: 'Claude Haiku 4.5' });
  assert.match(copied(await open('/pages/made/note.md')), /It was made with Claude Haiku 4\.5\./);
  assert.doesNotMatch(await open('/pages/made/note.md?preview=1'), /remix-prompt/);

  await req('PUT', '/api/bundles/made/chart.html', { token: admin, body: bundleBody({ 'index.html': 'chart', 'data.js': '1' }) });
  const bundled = copied(await open('/pages/made/chart.html?frame=1'));
  for (const tool of ['list_bundle_files', 'read_bundle_file', 'apply_bundle_changes']) assert.ok(bundled.includes(tool));
  assert.doesNotMatch(copied(await open('/pages/made/chart.html?frame=1&v=2')), /list_bundle_files/);

});

test('publishing and summary responses skip history, even when every version names a trace', async (t) => {
  const owner = store.userForToken(admin).id, slug = 'weekly.html', trace = 'trace.html';
  const doc = Buffer.from('<title>Weekly</title>');
  store.putVersion(owner, trace, doc, { visibility: 'private' });
  for (let i = 0; i < 100; i++) store.putVersion(owner, slug, doc, { made: { trace } });
  const find = t.mock.method(store, 'find');
  const traceReads = () => find.mock.calls.filter((c) => c.arguments[0] === trace).length;
  const receipt = store.putVersion(owner, slug, doc);
  assert.equal(traceReads(), 0);
  assert.deepEqual(receipt, { slug, latest_version: 101, visibility: 'public', team: null });
  const [status, page] = await put(slug, doc, admin, '?base=101&summary=1');
  assert.equal(status, 200);
  assert.equal(page.latest_version, 102);
  assert.deepEqual(page, (await req('GET', '/api/artifacts/' + slug + '?summary=1', { token: admin }))[1]);
  const [, restored] = await req('POST', '/api/artifacts/' + slug + '/versions/1/restore?summary=1', { token: admin });
  assert.equal(restored.latest_version, 103);
  assert.equal(restored.versions, undefined);
  assert.equal(traceReads(), 0);
  const [, full] = await put(slug, doc);
  assert.equal(full.versions.length, 104);
  assert.deepEqual(full.moves, []);
  assert.equal(full.versions[0].made.trace, trace);
  assert.equal(traceReads(), 1, 'a full history resolves the same trace only once');
  assert.equal((await req('GET', '/api/artifacts/' + slug))[1].versions[0].made, undefined, 'another reader cannot see that trace');
});

test('a failed sync rename rolls back the address, version, files and publish event together', async () => {
  const user = store.userForToken(admin).id, slug = 'Home.html', doc = Buffer.from('<title>Home</title>');
  const bundle = new Map([['index.html', doc], ['style.css', Buffer.from('body{}')]]);
  store.putVersion(user, slug, doc, { bundle });
  const before = store.describe(slug, user);
  await Promise.resolve();
  const events = [];
  store.notify = (batch) => events.push(...batch);
  assert.throws(() => store.syncVersion(user, 'home.html', Buffer.from('after'), {
    source: '/docs', path: 'home.html', renameFrom: slug,
  }, { made: { unknown: 'fails after writing the version' } }), /unknown field/);
  await Promise.resolve();
  assert.deepEqual(store.describe(slug, user), before);
  assert.deepEqual(events, []);
  assert.deepEqual(store.readVersion(store.find(slug)).supportingPaths(), ['style.css']);
});

test('publishing limits the metadata line separately from the exact bytes of the page', async (t) => {
  const original = MAX_BODY_BYTES;
  t.after(() => setUploadLimits({ body: original }));
  setUploadLimits({ body: 128 });
  const line = JSON.stringify({ kind: 'page', made: { prompt: 'Exact fit' } }).padEnd(MAX_PUBLISH_LINE_BYTES);
  const page = '<title>Boundary</title>'.padEnd(128);
  const send = (header, text) => req('PUT', '/api/publish/boundary.html', { body: header + '\n' + text, token: admin });
  assert.equal((await send(line, page))[0], 201);
  assert.equal((await send(line.trim(), page + 'x'))[0], 413);
  assert.equal((await send(line + ' ', 'short'))[0], 400);
  assert.equal((await put('plain.html', page + 'x'))[0], 413);
  const saved = store.find('boundary.html');
  assert.equal(saved.latest_version, 1);
  assert.equal(store.readVersion(saved, 1).source.toString(), page);
});

test('upgrades preserve shared boards, untouched layouts and older category choices', async () => {
  const user = store.userForToken(admin);
  const board = 'older-board.html', untouched = 'untouched.html';
  await put(board, '<title>Board</title>');
  await put(untouched, '<title>Untouched</title>');
  store.setPageData(board, user.id, 'shared', 'el/old', { x: 42 });
  store.setPageData(untouched, user.id, 'mine', 'zoom', 2);
  store.tagPages(user.id, [board], { add: ['notes', 'home', 'work'] });
  store.setSetting('site_categories', JSON.stringify([{ name: 'work' }, { name: 'home' }]));
  store.run("DELETE FROM meta WHERE key = 'category_index'");
  store.db.exec('ALTER TABLE artifacts DROP COLUMN shared_initialized');
  store.db.exec('ALTER TABLE artifacts DROP COLUMN data_rev_floor');
  store.close();
  store = db.open();

  const snapshot = (slug) => store.pageData(slug, user.id, 'shared', { snapshot: true });
  assert.equal(snapshot(board).initialized, true);
  assert.deepEqual(snapshot(board).items[0].value, { x: 42 });
  assert.equal(snapshot(untouched).initialized, false);
  assert.equal(store.describe(board, user.id).category, 'home');
  assert.deepEqual(store.describe(board, user.id).tags, ['home', 'notes', 'work']);
  const counts = () => store.categories(null).map(({ category, count }) => [category, count]);
  assert.deepEqual(counts(), [['work', 0], ['home', 1], ['notes', 1]]);
  assert.deepEqual(store.list(null, { category: 'home' }).map((p) => p.slug), [board]);
  assert.equal(store.count(null, { category: 'work' }), 0);
  store.setCategory(user.id, board, 'work');
  assert.deepEqual(counts(), [['work', 1], ['home', 0], ['notes', 1]]);
  store.deletePageData(board, user.id, 'shared');
  store.close();
  store = db.open();
  assert.deepEqual(snapshot(board), { items: [], initialized: true });
  assert.ok(store.setPageData(board, user.id, 'shared', 'el/old', { x: 30 }).rev > 1);
  assert.deepEqual(store.describe(board, user.id).tags, ['notes', 'work']);
});

test('publishing, category selection and bulk tags agree on one listed category', async () => {
  const user = store.userForToken(admin), name = 'listing.md';
  const list = (names) => store.setSiteCategories(user, names.map((name) => ({ name })));
  await put(name, '---\ntags: [x, y]\n---\n# Title');
  assert.throws(() => list(['x', 'y']), /more than one/);
  assert.deepEqual(store.siteCategories(), []);
  list(['red', 'blue']);
  const graph = () => store.graph(null).nodes.find((n) => n.slug === name).tags;
  assert.deepEqual(graph(), ['x', 'y']);
  store.setCategory(user.id, name, 'red');
  assert.deepEqual(graph(), ['red', 'x', 'y']);
  assert.equal(store.describe(name, user.id).category, 'red');
  store.tagPages(user.id, [name], { add: ['blue'] });
  assert.deepEqual(graph(), ['blue', 'x', 'y']);
  assert.equal(store.describe(name, user.id).category, 'blue');
  assert.throws(() => store.tagPages(user.id, [name], { add: ['red', 'blue'] }), /one category/);
  assert.equal((await put(name, '---\ntags: [red, blue]\n---\n# Conflict'))[0], 400);
  assert.equal(store.find(name).latest_version, 1);
  assert.deepEqual(graph(), ['blue', 'x', 'y']);
  await put(name, '---\ncategory: red\ntags: [x]\n---\n# Red');
  assert.deepEqual(graph(), ['red', 'x']);
  store.tagPages(user.id, [name], { remove: ['red'] });
  assert.equal(store.describe(name, user.id).category, '');
  assert.deepEqual(graph(), ['x']);
});

test("the site's categories: an admin lists them, a page is put in one, and the chips lead with them", async () => {
  const pal = store.createUser('cat-pal');
  await put('cats/chart.html', '<title>Chart</title><meta name="category" content="scratch"><p>x</p>');
  await put('cats/guide.md', '# Guide');
  await put('cats/pals.html', '<title>Pals</title>', pal);
  const list = async (token) => (await req('GET', '/api/categories', { token }))[1];
  const setList = (categories, token = admin) => req('PUT', '/api/categories', { token, body: JSON.stringify({ categories }) });
  const place = (name, category, token = admin) => req('PUT', `/api/artifacts/${name}/category`, { token, body: JSON.stringify({ category }) });
  const mine = async () => (await list()).filter((c) => c.listed || c.category === 'scratch');

  // With no list, categories are the tags in use, as before; and any tag's name is a category.
  assert.deepEqual(await mine(), [{ category: 'scratch', count: 1 }]);
  assert.deepEqual((await place('cats/guide.md', 'How To'))[1], { slug: 'cats/guide.md', category: 'how-to', tags: ['how-to'] });
  await place('cats/guide.md', '');

  // An admin lists them, in the order to show, each with what belongs in it.
  assert.equal((await setList([{ name: 'x' }], pal))[0], 403);
  assert.equal((await setList([{ name: 'x' }], null))[0], 401);
  for (const bad of [[{ name: '!!' }], [{ name: 'a' }, { name: 'A' }], [{ name: 'a', description: 'x'.repeat(201) }], 'reports', Array.from({ length: 41 }, (_, i) => ({ name: `c${i}` }))]) {
    assert.equal((await setList(bad))[0], 400, JSON.stringify(bad).slice(0, 40));
  }
  const [status, saved] = await setList([{ name: 'Reports', description: '  Figures  and findings. ' }, { name: 'guides', description: 'How to do something.' }, { name: 'tools' }]);
  assert.equal(status, 200);
  assert.deepEqual(saved.categories, [{ name: 'reports', description: 'Figures and findings.' }, { name: 'guides', description: 'How to do something.' }, { name: 'tools', description: '' }]);
  assert.deepEqual(await mine(), [
    { category: 'reports', count: 0, listed: true, description: 'Figures and findings.' },
    { category: 'guides', count: 0, listed: true, description: 'How to do something.' },
    { category: 'tools', count: 0, listed: true, description: '' },
    { category: 'scratch', count: 1 },
  ]);

  // A page goes in one of them: whoever may edit it, and only a listed one.
  assert.equal((await place('cats/chart.html', 'reports', null))[0], 401);
  assert.equal((await place('cats/chart.html', 'reports', pal))[0], 403);
  const [refused, why] = await place('cats/chart.html', 'memes');
  assert.deepEqual([refused, why.error], [400, "'memes' isn't one of this site's categories: reports, guides, tools"]);
  assert.equal((await req('PUT', '/api/artifacts/cats/chart.html/category', { token: admin, body: '{}' }))[0], 400);
  assert.deepEqual((await place('cats/chart.html', 'Reports'))[1], { slug: 'cats/chart.html', category: 'reports', tags: ['reports', 'scratch'] });
  // One at most: another takes the first off. Its other tags stay, and so they do across versions.
  assert.deepEqual((await place('cats/chart.html', 'tools'))[1].tags, ['scratch', 'tools']);
  await put('cats/chart.html', '<title>Chart</title><meta name="category" content="scratch"><p>y</p>');
  assert.deepEqual((await req('GET', '/api/artifacts/cats/chart.html'))[1].tags, ['scratch', 'tools']);
  await place('cats/guide.md', 'guides');
  await place('cats/pals.html', 'guides', pal);
  assert.deepEqual(slugs((await req('GET', '/api/artifacts?category=guides'))[1]).sort(), ['cats/guide.md', 'cats/pals.html']);
  assert.deepEqual((await place('cats/pals.html', '', pal))[1], { slug: 'cats/pals.html', category: '', tags: [] });

  // The home page's chips: the site's own first, in its order, with what each is for; none for an empty one.
  const [, home] = await req('GET', '/');
  const chips = [...home.matchAll(/<a class="chip[^"]*" data-category="([^"]*)"( title="([^"]*)")?/g)].map((m) => [m[1], m[3] ?? '']);
  assert.deepEqual(chips.slice(0, 3), [['', ''], ['guides', 'How to do something.'], ['tools', '']]);
  assert.ok(!chips.some(([name]) => name === 'reports'));
  assert.ok(chips.some(([name]) => name === 'scratch'));

  // Dropped from the list, a category is a tag like any other on the pages that had it.
  await setList([{ name: 'guides', description: 'How to do something.' }]);
  assert.deepEqual((await mine()).map((c) => c.category), ['guides', 'scratch']);
  assert.ok((await list()).some((c) => c.category === 'tools' && !c.listed && c.count === 1));
  await setList([]);
});

test('hearts: one each on any page you may read, counted for everyone, and a sort by them', async () => {
  const fan = store.createUser('heart-fan');
  await put('hearts/loved.html', '<title>Loved</title><p>x</p>');
  await put('hearts/plain.html', '<title>Plain</title><p>x</p>');
  await put('hearts/note.md', '# A note');
  await req('PUT', '/api/artifacts/hearts/hidden.html?visibility=private', { token: admin, body: '<title>Hidden</title>' });
  const heart = (name, token, method = 'POST') => req(method, `/api/artifacts/${name}/heart`, { token });

  assert.equal((await heart('hearts/loved.html', null))[0], 401);
  assert.equal((await heart('hearts/hidden.html', fan))[0], 404);
  assert.equal((await heart('hearts/nope.html', fan))[0], 404);
  assert.deepEqual((await heart('hearts/loved.html', fan))[1], { slug: 'hearts/loved.html', hearts: 1, hearted_by_you: true });
  assert.deepEqual((await heart('hearts/loved.html', fan))[1].hearts, 1); // one each
  assert.deepEqual((await heart('hearts/loved.html', admin))[1].hearts, 2);
  await heart('hearts/note.md', fan);

  // A page says how many, and whether the reader gave one; a guest sees the count.
  const page = async (token) => (await req('GET', '/api/artifacts/hearts/loved.html', { token }))[1];
  assert.deepEqual([(await page(fan)).hearts, (await page(fan)).hearted_by_you], [2, true]);
  assert.deepEqual([(await page(null)).hearts, (await page(null)).hearted_by_you], [2, false]);
  assert.deepEqual((await req('GET', '/api/hearts', { token: fan }))[1], { pages: ['hearts/note.md', 'hearts/loved.html'] });
  assert.equal((await req('GET', '/api/hearts'))[0], 401);

  // Lists carry the count and can sort by it.
  const [, listed] = await req('GET', '/api/artifacts?folder=hearts&sort=hearts');
  assert.deepEqual(listed.map((i) => [i.slug, i.hearts]).slice(0, 3), [['hearts/loved.html', 2], ['hearts/note.md', 1], ['hearts/plain.html', 0]]);

  // The button is on the card, the bar, the framed page and History; a note links to its History.
  const button = (slug, count) => new RegExp(`<button type="button" class="heart" data-slug="${slug}" aria-pressed="false"[^>]*>.*?<span class="heart-count">${count}</span></button>`);
  const [, home] = await req('GET', '/?folder=hearts');
  assert.match(home, button('hearts/loved.html', 2));
  assert.match(home, button('hearts/plain.html', ''));
  assert.match(home, /<script src="\/_static\/heart\.js" type="module">/);
  for (const path of ['/pages/hearts/loved.html?bar=1', '/pages/hearts/loved.html?frame=1', '/history/hearts/loved.html']) {
    const html = await (await fetch(`${base}${path}`, { headers: { 'user-agent': BROWSER, 'sec-fetch-dest': 'document', 'sec-fetch-site': 'same-origin' } })).text();
    assert.match(html, button('hearts/loved.html', 2), path);
    assert.match(html, /_static\/heart\.js/, path);
  }
  assert.match((await req('GET', '/pages/hearts/note.md'))[1], /<a class="heart" href="\/history\/hearts\/note\.md" target="_top"[^>]*>.*?<span class="heart-count">1<\/span><\/a>/);

  // Taken back; and a deleted account's hearts go with it.
  assert.deepEqual((await heart('hearts/loved.html', fan, 'DELETE'))[1], { slug: 'hearts/loved.html', hearts: 1, hearted_by_you: false });
  assert.deepEqual((await heart('hearts/loved.html', fan, 'DELETE'))[1].hearts, 1);
});

test('upload planning is read-only and guards the page identity, version, audience and uploader', async () => {
  const url = '/api/upload-plan', files = [{ kind: 'page', path: 'quarterly.html' }];
  const plan = async (query = '') => (await req('POST', url + query, { token: admin, body: JSON.stringify({ files }) }))[1].results[0];
  const upload = (check, query = '', who = admin) => fetch(base + '/api/artifacts/quarterly.html' + query, {
    method: 'PUT', headers: { Authorization: 'Bearer ' + who, 'X-Upload-Plan': check }, body: '<p>Previewed</p>',
  });
  assert.equal((await req('POST', url, { body: JSON.stringify({ files }) }))[0], 401);
  assert.equal((await req('POST', url, { token: admin, body: '{"files":[]}' }))[0], 400);
  assert.equal((await plan('?base=1')).status, 409);
  const first = await plan('?base=0');
  assert.deepEqual([first.path, first.kind, first.base, first.next_version, first.visibility], ['quarterly.html', 'page', 0, 1, 'public']);
  assert.equal(store.find(first.path), undefined);
  const other = store.createUser('planner');
  assert.equal((await upload(first.check, '', other)).status, 409);
  assert.equal((await upload(first.check, '?visibility=private')).status, 409);
  assert.equal((await upload(first.check)).status, 201);
  assert.equal((await upload(first.check)).status, 409);
  assert.equal((await plan('?base=0')).status, 409);
  const update = await plan('?base=1');
  assert.deepEqual([update.base, update.next_version], [1, 2]);
  await req('POST', '/api/artifacts/quarterly.html/visibility?to=private', { token: admin });
  assert.equal((await upload(update.check)).status, 409);
  const secret = await plan();
  assert.deepEqual([secret.base, secret.visibility], [1, 'private']);
  assert.equal((await upload(secret.check)).status, 200);
  const stale = await plan();
  await put('quarterly.html', '<p>Concurrent revision</p>');
  assert.equal((await upload(stale.check)).status, 409);
  assert.equal(store.find('quarterly.html').latest_version, 3);
  const mixed = { files: [...files, null, { kind: 'bundle', path: 'manual.md' }, { kind: 'page', path: 'manual/report' }] };
  const [, batch] = await req('POST', url, { token: other, body: JSON.stringify(mixed) });
  assert.deepEqual(batch.results.map((r) => r.status), [409, 400, 400, 400]);
  assert.doesNotMatch(JSON.stringify(batch), /admin|private|Previewed/);
});

test('upload checks track folder ownership and referenced asset visibility even before creation', async () => {
  const owner = store.userForToken(admin), path = 'reports/summary.html';
  const first = store.planUpload(owner.id, { kind: 'bundle', path });
  store.createTeam(owner, 'editors');
  store.setTeamMember(owner, 'editors', owner.name);
  store.setFolderTeam(owner, 'reports', 'editors', { teamOnly: true });
  const plan = store.planUpload(owner.id, { kind: 'bundle', path });
  assert.deepEqual([plan.visibility, plan.team], ['team', 'editors']);
  const bundle = new Map([['index.html', Buffer.from('Hello')]]);
  const write = (uploadCheck) => store.putVersion(owner.id, path, bundle.get('index.html'), { bundle, uploadCheck });
  assert.throws(() => write(first.check), { status: 409 });
  assert.equal(store.find(path), undefined);
  assert.equal(write(plan.check).visibility, 'team');
  const file = { kind: 'asset', path: 'My File.png' };
  const asset = () => store.planUpload(owner.id, file);
  const original = asset();
  assert.deepEqual([original.visibility, original.replace, original.path], ['private', false, 'My-File.png']);
  await put('attachment.md', '# Chart\n\n![graph](/assets/My-File.png)');
  const linked = asset();
  assert.equal(linked.visibility, 'public');
  assert.throws(() => store.putAsset(owner.id, file.path, PNG, original.check), { status: 409 });
  assert.equal(store.asset(file.path), null);
  store.putAsset(owner.id, file.path, PNG, linked.check);
  assert.equal(asset().replace, true);
  assert.throws(() => store.putAsset(owner.id, file.path, PNG, linked.check), { status: 409 });
});

test('access logs include status and duration while actual server failures reach the error channel', async () => {
  const access = [], errors = [], failure = new Error('controlled database failure');
  const { info, error } = console, describe = store.describe;
  console.info = (line) => access.push(line);
  console.error = (e) => errors.push(e);
  try {
    await put('status.html', '<p>ok</p>');
    assert.equal((await req('GET', '/api/artifacts/missing.html?x=hidden-query'))[0], 404);
    assert.equal((await req('GET', '/v/hidden-link?x=hidden-query'))[0], 404);
    assert.deepEqual(errors, []);
    store.describe = () => { throw failure; };
    const [status, body] = await req('GET', '/api/artifacts/status.html?x=hidden-query');
    assert.deepEqual([status, body.error], [500, 'internal error']);
  } finally {
    store.describe = describe;
    console.info = info;
    console.error = error;
  }
  assert.deepEqual(errors, [failure]);
  assert.equal(access.length, 4);
  assert.match(access[0], /^PUT \/api\/artifacts\/status\.html 201 \d+ms$/);
  assert.match(access[1], /^GET \/api\/artifacts\/missing\.html 404 \d+ms$/);
  assert.match(access[2], /^GET \/v\/… 404 \d+ms$/);
  assert.match(access[3], /^GET \/api\/artifacts\/status\.html 500 \d+ms$/);
  assert.doesNotMatch(access.join('\n'), /hidden-link|hidden-query/);
});

test('comments on particular words: a quote is kept with the comment, shown to readers and to the page\'s owner', async () => {
  const reader = store.createUser('quote-reader');
  await put('quoted.html', '<title>Quoted</title><p>We leave on Friday morning.</p>');
  const post = (body, token = reader) => req('POST', '/api/artifacts/quoted.html/comments', { token, body: JSON.stringify(body) });

  let [s, c] = await post({ body: 'Too early', quote: 'Friday morning' });
  assert.deepEqual([s, c.anchor], [201, { quote: 'Friday morning', prefix: '', suffix: '' }]);
  [s, c] = await post({ body: 'Which one?', anchor: { quote: 'We leave', prefix: '', suffix: ' on Friday' } });
  assert.deepEqual([s, c.anchor], [201, { quote: 'We leave', prefix: '', suffix: ' on Friday' }]);
  const whole = (await post({ body: 'Nice page' }))[1];
  assert.equal('anchor' in whole, false);

  // What isn't a quote is refused; a reply has none of its own.
  for (const bad of [{ quote: '   ' }, { quote: 'x'.repeat(1001) }, { quote: 7 }, { anchor: { quote: 'ok', prefix: 'p'.repeat(65) } }, { anchor: { quote: 'ok', suffix: 3 } }]) {
    assert.equal((await post({ body: 'no', ...bad }))[0], 400, JSON.stringify(bad).slice(0, 60));
  }
  assert.deepEqual((await post({ body: 'reply', parent: c.id, quote: 'We' })).slice(0, 2), [400, { error: 'a reply has no quote of its own: it answers the comment it is under' }]);

  const [, all] = await req('GET', '/api/artifacts/quoted.html/comments');
  assert.deepEqual(all.map((x) => [x.body, x.anchor?.quote]), [['Too early', 'Friday morning'], ['Which one?', 'We leave'], ['Nice page', undefined]]);
  const [, waiting] = await req('GET', '/api/comments', { token: admin });
  assert.deepEqual(waiting.comments.map((x) => [x.body, x.quote]), [['Nice page', undefined], ['Which one?', 'We leave'], ['Too early', 'Friday morning']]);

  // The page in the bar's frame carries the script that reports selections and marks quotes; alone, it doesn't.
  assert.match((await req('GET', '/pages/quoted.html?embed=bar'))[1], /html-server-quote/);
  assert.doesNotMatch((await req('GET', '/pages/quoted.html?raw=1'))[1], /html-server-quote/);
  const bar = await (await fetch(`${base}/pages/quoted.html?bar=1`, { headers: { 'sec-fetch-dest': 'document', 'user-agent': BROWSER } })).text();
  assert.match(bar, /<p id="quoting" class="quoting" hidden>/);
});

test('limited links: they expire, count their views, ask a password, stay on a version, and are revoked', async () => {
  const other = store.createUser('link-other');
  await req('PUT', '/api/artifacts/secret.html?visibility=private', { token: admin, body: '<title>Secret</title><p>first draft</p>' });
  await req('PUT', '/api/artifacts/secret.html?visibility=private', { token: admin, body: '<title>Secret</title><p>second draft</p>' });
  const make = (body, token = admin) => req('POST', '/api/artifacts/secret.html/links', { token, body: JSON.stringify(body) });
  const open = (link, opts = {}) => fetch(link.url + (opts.query ?? ''), { headers: { 'user-agent': opts.ua ?? BROWSER, accept: opts.accept ?? 'text/html' }, ...(opts.password != null ? { method: 'POST', body: new URLSearchParams({ password: opts.password }) } : {}) });

  // Only the owner makes them, and each needs a limit.
  assert.equal((await make({ expires_in: '1d' }, other))[0], 404);
  assert.equal((await make({ expires_in: '1d' }, null))[0], 401);
  assert.deepEqual((await make({}))[0], 400);
  for (const bad of [{ expires_in: 5 }, { expires_in: '400d' }, { expires_in: 'soon' }, { max_views: 0 }, { max_views: 1.5 }, { password: 'abc' }, { version: 9 }]) {
    assert.ok([400, 404].includes((await make(bad))[0]), JSON.stringify(bad));
  }

  // Views are counted, and the link stops at its limit. A link preview is refused and uses none.
  let [s, twice] = await make({ max_views: 2, note: 'for Sam' });
  assert.deepEqual([s, twice.max_views, twice.views, twice.has_password, twice.active, twice.note], [201, 2, 0, false, true, 'for Sam']);
  assert.match(twice.url, new RegExp(`^${base}/v/[\\w-]{24}$`));
  assert.equal((await open(twice, { ua: 'Slackbot-LinkExpanding 1.0 (+https://api.slack.com/robots)' })).status, 403);
  assert.equal((await fetch(twice.url, { method: 'HEAD', headers: { 'user-agent': BROWSER } })).status, 200); // not a view
  for (const want of ['second draft', 'second draft']) assert.match(await (await open(twice)).text(), new RegExp(want));
  const gone = await open(twice);
  assert.equal(gone.status, 410);
  assert.match(await gone.text(), /<h1>This link no longer works<\/h1><p>This link has been opened as many times as it allows\./);
  assert.deepEqual((await req('GET', twice.url.slice(base.length)))[1], { error: 'this link has been opened as many times as it allows' }); // not a browser: JSON

  // A password is asked first, in a form; a wrong one says so; tries are limited.
  const [, locked] = await make({ password: 'open sesame', version: 1 });
  assert.deepEqual([locked.has_password, locked.version, 'password' in locked], [true, 1, false]);
  let r = await open(locked);
  assert.equal(r.status, 401);
  assert.match(await r.text(), /<form method="post" class="link-password">/);
  r = await open(locked, { password: 'guess' });
  assert.deepEqual([r.status, /That password is not right\./.test(await r.text())], [401, true]);
  r = await open(locked, { password: 'open sesame' });
  assert.equal(r.status, 200);
  assert.match(await r.text(), /first draft/); // its version, whatever ?v= says
  assert.match(await (await open(locked, { password: 'open sesame', query: '?v=2' })).text(), /first draft/);
  for (let i = 0; i < 8; i++) await open(locked, { password: 'guess' });
  assert.equal((await open(locked, { password: 'open sesame' })).status, 429);

  // Expiry.
  const [, brief] = await make({ expires_in: 60 });
  assert.equal((await open(brief)).status, 200);
  store.run('UPDATE share_links SET expires_at = ? WHERE id = ?', Date.now() / 1000 - 1, brief.id);
  assert.equal((await open(brief)).status, 410);

  // The owner's list says what ran out; nobody else reads it. Revoking ends a link; rotating the share link ends them all.
  const [, list] = await req('GET', '/api/artifacts/secret.html/links', { token: admin });
  assert.deepEqual(list.map((l) => [l.id, l.active, l.views]), [[brief.id, false, 1], [locked.id, true, 2], [twice.id, false, 2]]);
  assert.equal((await req('GET', '/api/artifacts/secret.html/links', { token: other }))[0], 404);
  assert.equal((await req('DELETE', `/api/links/${locked.id}`, { token: other }))[0], 404);
  assert.deepEqual((await req('DELETE', `/api/links/${locked.id}`, { token: admin }))[1], { revoked: locked.id, page: 'secret.html' });
  assert.equal((await open(locked)).status, 404);
  const [, kept] = await make({ expires_in: '7d' });
  await req('POST', '/api/artifacts/secret.html/share', { token: admin });
  assert.equal((await open(kept)).status, 404);
  assert.deepEqual((await req('GET', '/api/artifacts/secret.html/links', { token: admin }))[1], []);
});

test('limited links: a private page\'s files load by the link that opened it, never by the page\'s own share link', async () => {
  await req('PUT', '/api/assets/chart.png', { token: admin, body: PNG });
  const [, page] = await req('PUT', '/api/artifacts/with-file.html?visibility=private', { token: admin, body: '<title>With a file</title><img src="/assets/chart.png">' });
  const [, link] = await req('POST', '/api/artifacts/with-file.html/links', { token: admin, body: JSON.stringify({ expires_in: '1h', password: 'pass word' }) });
  const html = await (await fetch(link.url, { method: 'POST', body: new URLSearchParams({ password: 'pass word' }), headers: { 'user-agent': BROWSER } })).text();
  const src = /<img src="(\/assets\/chart\.png\?from=[^"]+)">/.exec(html)?.[1];
  assert.ok(src, html);
  assert.equal(src.includes(page.share_url.split('/').pop()), false);
  assert.equal((await req('GET', src, { raw: true }))[0], 200);
  // The link alone, without the proof the page carried, opens no file; nor does the key once the link has expired.
  assert.equal((await req('GET', `/assets/chart.png?from=${link.url.split('/').pop()}`, { raw: true }))[0], 404);
  assert.equal((await req('GET', `${src}x`, { raw: true }))[0], 404);
  store.run('UPDATE share_links SET expires_at = ? WHERE id = ?', Date.now() / 1000 - 1, link.id);
  assert.equal((await req('GET', src, { raw: true }))[0], 404);
});

test('webhooks: an admin\'s addresses are told of publishing, comments and limited links, of public pages unless asked for all', async () => {
  const writer = store.createUser('hook-writer');
  const got = [];
  const receiver = createHttpServer(async (q, r) => {
    let body = '';
    for await (const chunk of q) body += chunk;
    got.push({ path: q.url, type: q.headers['content-type'], event: q.headers['x-html-server-event'], sig: q.headers['x-html-server-signature'], body });
    r.writeHead(q.url === '/down' ? 500 : 200).end('ok');
  });
  await new Promise((r) => receiver.listen(0, '127.0.0.1', r));
  const to = `http://127.0.0.1:${receiver.address().port}`;
  const hooks = webhooksFor(store);
  const add = (body, token = admin) => req('POST', '/api/webhooks', { token, body: JSON.stringify(body) });
  const sent = async () => { await new Promise((r) => setTimeout(r, 5)); await hooks.settled(); return got.splice(0); };
  try {
    // Only an admin; only what is a webhook.
    assert.equal((await add({ url: `${to}/x` }, writer))[0], 403);
    assert.equal((await req('GET', '/api/webhooks', { token: writer }))[0], 403);
    assert.equal((await req('GET', '/api/webhooks'))[0], 401);
    for (const bad of [{}, { url: 'ftp://example.com/x' }, { url: 'https://user:pw@example.com/' }, { url: `${to}/x`, events: ['page.deleted'] }, { url: `${to}/x`, events: [] }, { url: `${to}/x`, scope: 'mine' }, { url: `${to}/x`, format: 'xml' }]) {
      assert.equal((await add(bad))[0], 400, JSON.stringify(bad));
    }
    // The format follows the address for the services that take one line of text.
    assert.equal((await add({ url: 'https://hooks.slack.com/services/T0/B0/x' }))[1].format, 'slack');
    assert.equal((await add({ url: 'https://discord.com/api/webhooks/1/x' }))[1].format, 'discord');
    assert.equal((await add({ url: 'https://ntfy.sh/my-topic' }))[1].format, 'text');
    for (const h of (await req('GET', '/api/webhooks', { token: admin }))[1]) await req('DELETE', `/api/webhooks/${h.id}`, { token: admin });

    let [s, pub] = await add({ url: `${to}/public`, secret: 'shh' });
    assert.deepEqual([s, pub.events, pub.scope, pub.format, pub.signed, 'secret' in pub], [201, ['page.published', 'comment.added', 'link.opened'], 'public', 'json', true, false]);
    const [, all] = await add({ url: `${to}/all`, scope: 'all', format: 'slack', events: ['page.published', 'link.opened'] });
    const [, text] = await add({ url: `${to}/text`, format: 'text', events: ['comment.added'] });

    // A public page published: both that hear of publishing are told, each in its format; the signature is of the body.
    await put('hooked.html', '<title>Hooked</title><p>one two three</p>', writer, '?note=first+cut');
    let seen = await sent();
    assert.deepEqual(seen.map((m) => m.path).sort(), ['/all', '/public']);
    const first = seen.find((m) => m.path === '/public'), event = JSON.parse(first.body);
    assert.deepEqual([first.event, first.type, first.sig], ['page.published', 'application/json', `sha256=${createHmac('sha256', 'shh').update(first.body).digest('hex')}`]);
    assert.deepEqual([event.event, event.page.name, event.page.title, event.page.url, event.page.visibility, event.version, event.by, event.created, event.note, event.url],
      ['page.published', 'hooked.html', 'Hooked', `${base}/pages/hooked.html`, 'public', 1, 'hook-writer', true, 'first cut', `${base}/pages/hooked.html`]);
    assert.equal(event.text, 'hook-writer published “Hooked”: first cut');
    assert.deepEqual(JSON.parse(seen.find((m) => m.path === '/all').body), { text: `hook-writer published “Hooked”: first cut\n${base}/pages/hooked.html` });
    await put('hooked.html', '<title>Hooked</title><p>one two three four</p>', writer);
    assert.equal(JSON.parse((await sent()).find((m) => m.path === '/public').body).text, 'hook-writer published v2 of “Hooked”');

    // A comment, with the words it is about, links to the thread.
    const [, c] = await req('POST', '/api/artifacts/hooked.html/comments', { token: admin, body: JSON.stringify({ body: 'Why  three?', quote: 'two three' }) });
    seen = await sent();
    assert.deepEqual(seen.map((m) => [m.path, m.type]).sort(), [['/public', 'application/json'], ['/text', 'text/plain; charset=utf-8']]);
    assert.equal(seen.find((m) => m.path === '/text').body, `admin commented on “Hooked” (“two three”): Why three?\n${base}/review/hooked.html?v=2#comment-${c.id}`);
    assert.deepEqual(JSON.parse(seen.find((m) => m.path === '/public').body).comment, { id: c.id, body: 'Why  three?', reply_to: null, quote: 'two three' });

    // A private page: only the webhook added for every page hears of it, and of its limited link being opened.
    await req('PUT', '/api/artifacts/hidden-hook.html?visibility=private', { token: writer, body: '<title>Hidden</title>' });
    assert.deepEqual((await sent()).map((m) => m.path), ['/all']);
    await req('POST', '/api/artifacts/hidden-hook.html/comments', { token: writer, body: JSON.stringify({ body: 'note to self' }) });
    assert.deepEqual(await sent(), []);
    const [, link] = await req('POST', '/api/artifacts/hidden-hook.html/links', { token: writer, body: JSON.stringify({ max_views: 2, note: 'for Sam' }) });
    await fetch(link.url, { headers: { 'user-agent': BROWSER } });
    seen = await sent();
    assert.deepEqual(seen.map((m) => [m.path, JSON.parse(m.body).text.split('\n')[0]]), [['/all', 'A limited link to “Hidden” (for Sam) was opened: 1 of 2 views']]);

    // A publish that fails tells nobody; a webhook that is down fails nothing, and says so in the list and when tested.
    assert.ok((await put('hooked.html', '<title>Hooked</title>', store.createUser('hook-stranger')))[0] >= 400);
    assert.deepEqual(await sent(), []);
    const [, down] = await add({ url: `${to}/down` });
    assert.deepEqual((await req('POST', `/api/webhooks/${down.id}/test`, { token: admin }))[1].error, 'answered 500');
    const [, ok] = await req('POST', `/api/webhooks/${pub.id}/test`, { token: admin });
    assert.deepEqual([ok.status, ok.event, ok.error], [200, 'test', undefined]);
    seen = await sent();
    assert.match(JSON.parse(seen.find((m) => m.path === '/public').body).text, /^A test from HTML Server at http/);
    assert.equal((await put('after-down.html', '<p>x</p>'))[0], 201);
    await sent();
    const [, list] = await req('GET', '/api/webhooks', { token: admin });
    assert.deepEqual(list.map((h) => [new URL(h.url).pathname, h.last?.status, h.last?.error]), [['/public', 200, undefined], ['/all', 200, undefined], ['/text', 200, undefined], ['/down', 500, 'answered 500']]);

    // Removed, it hears nothing more.
    for (const h of [pub, all, text, down]) assert.equal((await req('DELETE', `/api/webhooks/${h.id}`, { token: admin }))[0], 200);
    assert.equal((await req('DELETE', `/api/webhooks/${pub.id}`, { token: admin }))[0], 404);
    await put('quiet.html', '<p>x</p>');
    assert.deepEqual(await sent(), []);
  } finally { await hooks.settled(); await new Promise((r) => receiver.close(r)); }
});

test('markdown form: a page as Markdown when asked, by format or Accept, for those who may read it; /llms.txt lists them', async () => {
  const md = (path, headers = {}) => fetch(base + path, { headers: { 'user-agent': BROWSER, ...headers }, redirect: 'manual' });
  await put('md-form.html', '<!doctype html><title>Trip &amp; plan</title><style>p{}</style><h1>Trip plan</h1><p>Go <b>north</b> on <a href="md-day.html">day 1</a>.<ul><li>tent<li>stove</ul><table><tr><th>Day<th>Where<tr><td>1<td>Oslo</table><script>var no = 1</script>', admin, '?note=x');
  await put('md-note.md', '# A note\n\nWith [[md-form]] in it.\n');

  // Asked for: the page's text, its links whole, with headers that say what it is.
  let r = await md('/pages/md-form.html?format=md');
  const page = await r.text();
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('content-type'), 'text/markdown; charset=utf-8');
  assert.equal(r.headers.get('x-html-server-version'), '1');
  assert.equal(page, `# Trip plan\n\nGo **north** on [day 1](${base}/pages/md-day.html).\n\n- tent\n- stove\n\n| Day | Where |\n| --- | --- |\n| 1 | Oslo |\n`);
  assert.equal(await (await md('/md-form.html', { accept: 'text/markdown, text/html;q=0.9' })).text(), page);
  // A browser asking for HTML gets the page, and is told where its Markdown is.
  r = await md('/pages/md-form.html?raw=1', { accept: 'text/html,application/xhtml+xml,*/*;q=0.8' });
  assert.match(r.headers.get('content-type'), /^text\/html/);
  assert.equal(r.headers.get('vary'), 'Accept-Encoding, Accept');
  assert.equal(r.headers.get('link'), '</pages/md-form.html?format=md>; rel="alternate"; type="text/markdown"');
  // A note is its own source; an old version is asked for as ever.
  assert.equal(await (await md('/pages/md-note.md?format=md')).text(), '# A note\n\nWith [[md-form]] in it.\n');
  await put('md-form.html', '<title>Trip plan</title><p>Second.');
  assert.equal(await (await md('/pages/md-form.html?format=md')).text(), '# Trip plan\n\nSecond.\n');
  assert.match(await (await md('/pages/md-form.html?format=md&v=1')).text(), /north/);

  // Who may not read the page may not read its Markdown; its share link may.
  const owner = store.createUser('md-owner');
  const [, secret] = await req('PUT', '/api/artifacts/md-secret.html?visibility=private', { token: owner, body: '<title>Secret</title><p>shh</p>' });
  assert.equal((await md('/pages/md-secret.html?format=md')).status, 404);
  r = await md(`${secret.share_url}?format=md`);
  assert.deepEqual([r.status, await r.text()], [200, '# Secret\n\nshh\n']);

  // /llms.txt: what this reader may read, each as Markdown.
  r = await md('/llms.txt');
  const index = await r.text();
  assert.equal(r.headers.get('content-type'), 'text/markdown; charset=utf-8');
  assert.match(index, /^# HTML Server\n\n> /);
  assert.ok(index.includes(`- [Trip plan](${base}/pages/md-form.html?format=md)`), index);
  assert.ok(index.includes(`(${base}/docs.md)`));
  assert.ok(!index.includes('md-secret'));
  const [, mine] = await req('GET', '/llms.txt', { token: owner, raw: true });
  assert.ok(String(mine).includes('md-secret.html?format=md'));
});

test('Markdown keeps the selected version’s title and authored links after a move, a new version and a restore', async () => {
  const owner = store.userForToken(admin).id;
  const first = 'source/quarter.html', moved = 'archive/quarter.html';
  const html = '<title>Q1 &amp; outlook</title><p>First quarter. <a href="details.html">Details</a></p>';
  await put('source/details.html', '<p>Breakdown</p>');
  await put(first, html);
  store.movePages(owner, [{ from: first, to: moved }]);
  await put(moved, '<title>Q2</title><p>Second quarter.</p>');
  const expected = `# Q1 & outlook\n\nFirst quarter. [Details](${base}/source/details.html)\n`;
  const [status, md, headers] = await req('GET', '/' + moved + '?format=md&v=1');
  assert.equal(status, 200);
  assert.equal(md, expected);
  assert.equal(headers.get('x-html-server-version'), '1');
  assert.equal((await req('GET', '/' + moved + '?format=md'))[1], '# Q2\n\nSecond quarter.\n');
  const pinned = store.createShareLink(owner, moved, { version: 1 });
  assert.equal((await req('GET', pinned.url + '?format=md&v=2'))[1], expected);
  const before = store.views(owner, moved).views;
  const raw = '/api/artifacts/' + moved + '/versions/1';
  assert.equal((await req('GET', raw + '?format=md'))[1], expected);
  assert.equal((await req('GET', raw))[1], html);
  assert.equal((await req('GET', raw + '?download=1&format=md'))[1], html);
  assert.equal(store.views(owner, moved).views, before);
  store.restoreVersion(owner, moved, 1);
  assert.equal((await req('GET', '/' + moved + '?format=md'))[1], expected);
  store.setVisibility(owner, moved, 'private');
  assert.equal((await req('GET', raw + '?format=md'))[0], 404);
  assert.equal((await req('GET', raw + '?format=md', { token: admin }))[1], expected);
});

test('comparison previews and changed-file reads authorize the page and pin the same immutable versions', async () => {
  const owner = store.userForToken(admin).id;
  const slug = 'demos/metrics.html';
  const doc = Buffer.from('<title>Confidential</title><script src="app.js"></script>');
  for (const n of [1, 2, 3]) store.putVersion(owner, slug, doc, {
    visibility: 'private', bundle: new Map([['index.html', doc], ['app.js', Buffer.from(`draw(${n})`)]]),
  });
  const { share_url } = store.describe(slug, owner);
  const other = store.createUser('unrelated', true);
  const paths = [`/${slug}?v=1&preview=1&compare=1`, `/review/${slug}/changes?of=visual&from=1&to=2`,
    `/api/artifacts/${slug}/diff?of=files&to=2`, `/review/${slug}/changes?file=app.js&to=2`, `/api/artifacts/${slug}/diff?file=app.js&to=2`];
  for (const path of paths) {
    for (const token of [undefined, other]) {
      const [status, error] = await req('GET', path + '&share=' + share_url.slice(3), { token });
      assert.equal(status, 404, path);
      assert.doesNotMatch(JSON.stringify(error), /Confidential|app\.js|draw/);
    }
  }
  for (const n of [1, 2]) {
    const [status, html, headers] = await req('GET', `/${slug}?v=${n}&preview=1&compare=1`, { token: admin });
    assert.equal(status, 200);
    assert.equal(headers.get('content-security-policy'), 'sandbox allow-scripts');
    assert.match(headers.get('cache-control'), /no-store/);
    assert.match(html, /data-html-server-compare/);
    assert.doesNotMatch(html, /data-artifact-version-badge|data-html-server-embed|data-html-server-in-frame/);
    const directory = html.match(/<base href="([^"]+\/)index\.html">/)[1];
    assert.equal((await req('GET', directory + 'app.js'))[1], `draw(${n})`);
    assert.ok(!html.includes(share_url.slice(3)) && !html.includes(admin));
  }
  // A limited link to v1 still opens only that version, even with preview
  // parameters. Neither kind of share is a credential for the history API.
  const limited = store.createShareLink(owner, slug, { version: 1 });
  const [status, pinned] = await req('GET', limited.url + '?v=3&preview=1&compare=1');
  assert.equal(status, 200);
  assert.match(pinned, /<base href="\/_bundle\/\d+\/1\//);
  assert.doesNotMatch(pinned, /data-html-server-compare/);
  assert.equal((await req('GET', paths[2] + '&share=' + limited.url.slice(3)))[0], 404);
  const redirect = await fetch(base + paths[1] + '&mode=slider&viewport=tablet', { redirect: 'manual', headers: { Authorization: 'Bearer ' + admin } });
  assert.equal(redirect.status, 302);
  assert.equal(redirect.headers.get('location'), `/review/${slug}?of=visual&from=1&to=2&mode=slider&viewport=tablet`);
  const [, info, headers] = await req('GET', paths[2], { token: admin });
  assert.deepEqual(info, { from: 1, to: 2, bundled: true, files: [
    { path: 'app.js', status: 'modified', before: 7, after: 7, kind: 'text' },
  ] });
  assert.match(headers.get('cache-control'), /no-store/);
  assert.equal(headers.has('access-control-allow-origin'), false);
  assert.match((await req('GET', paths[4], { token: admin }))[1], /-draw\(1\)\n\+draw\(2\)/);
  assert.equal(store.views(owner, slug).views, 0);
  assert.equal(store.describe(slug, owner).latest_version, 3);
  store.setVisibility(owner, slug, 'public');
  assert.deepEqual((await req('GET', paths[2]))[1], info);
  store.setVisibility(owner, slug, 'private');
  assert.equal((await req('GET', paths[2]))[0], 404);
  assert.equal((await req('GET', paths[3]))[0], 404);
});

test('file comparisons include real changes to the entry and text files, escape markup, and skip identical files', async () => {
  const owner = store.userForToken(admin).id;
  const path = '/api/artifacts/site.html/diff';
  const odd = 'assets/日本語 <img src=x onerror=bad()> #&+.txt';
  const bundle = (v) => new Map(Object.entries({
    'index.html': `<p class="v${v}">Same visible text</p>`,
    'style.css': `.card {\n  width: ${v}rem;\n}`,
    'js/widget.mjs': `export const step = ${v};`,
    'data.json': `{"title":"A, B","value":${v},"id":9007199254740993}`,
    'same.js': 'never repeat unchanged bytes',
    'image.png': `binary-canary-${v}`,
    ...(v === 1 ? { 'old.csv': 'label,total\nBlue,92' } : { [odd]: '<script>alert(1)</script>', 'empty.txt': '' }),
  }).map(([name, value]) => [name, Buffer.from(value)]));
  for (const v of [1, 2]) store.putVersion(owner, 'site.html', bundle(v).get('index.html'), { bundle: bundle(v) });
  const [, summary] = await req('GET', path + '?of=files');
  assert.deepEqual(summary.files.map((f) => [f.path, f.status]), [[odd, 'added'], ['data.json', 'modified'], ['empty.txt', 'added'],
    ['image.png', 'modified'], ['index.html', 'modified'], ['js/widget.mjs', 'modified'], ['old.csv', 'removed'], ['style.css', 'modified']]);
  assert.deepEqual(summary.files.find((f) => f.path === 'empty.txt'), { path: 'empty.txt', status: 'added', before: null, after: 0, kind: 'text' });
  const [, diff] = await req('GET', path);
  assert.match(diff, /-  width: 1rem;\n\+  width: 2rem;/);
  assert.match(diff, /-export const step = 1;\n\+export const step = 2;/);
  assert.match(diff, /-"value":1,\n\+"value":2,/);
  assert.match(diff, /"title":"A, B"/);
  assert.match(diff, /"id":9007199254740993/);
  assert.match(diff, /-Blue,92/);
  assert.match(diff, /Binary file/);
  assert.doesNotMatch(diff, /binary-canary|never repeat|same\.js|[0-9a-f]{64}|<p class=/);
  const [, source] = await req('GET', path + '?of=source');
  assert.match(source, /-<p class="v1">Same visible text<\/p>/);
  const [, page, headers] = await req('GET', '/review/site.html/changes');
  assert.match(headers.get('content-security-policy'), /sandbox/);
  assert.match(page, /Changed files \(8\)/);
  assert.match(page, /&lt;img src=x onerror=bad\(\)&gt;/);
  assert.match(page, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.doesNotMatch(page, /<script|<img|never repeat|binary-canary/);
  const [, selected] = await req('GET', path + '?from=2&to=1&file=' + encodeURIComponent(odd));
  assert.match(selected, /removed assets/);
  assert.match(selected, /-<script>alert\(1\)<\/script>/);
  assert.doesNotMatch(selected, /style\.css/);
  assert.match((await req('GET', path + '?file=index.html'))[1], /\+<p class="v2">/);
  for (const query of ['?file=..%2Fprivate', '?file=same.js', '?file=', '?of=files&to=0', '?of=files&from=3']) {
    assert.equal((await req('GET', path + query))[0], 404, query);
  }
  for (const query of ['?of=files&from=bad', '?of=files&file=style.css', '?of=invalid']) {
    assert.equal((await req('GET', path + query))[0], 400, query);
  }
  store.restoreVersion(owner, 'site.html', 1);
  store.movePages(owner, [{ from: 'site.html', to: 'archive/site.html' }]);
  assert.equal((await req('GET', path + '?from=1&to=3'))[1], '');
  assert.deepEqual((await req('GET', '/api/artifacts/archive/site.html/diff?of=files&from=1&to=3'))[1].files, []);
  assert.deepEqual((await req('GET', path + '?of=files&from=1&to=2'))[1], summary);
});

test('diff work stays bounded and a large or binary change cannot hide smaller edits', async () => {
  const owner = store.userForToken(admin).id;
  const entry = Buffer.from('<title>Board</title>');
  const bundle = new Map([['index.html', entry], ['big.css', Buffer.from('x'.repeat(600000))],
    ['unknown.txt', Buffer.from([0xfe, 0xff, 0x41])], ['raw.dat', Buffer.from('canary\x00canary')], ['ok.yml', Buffer.from('margin: 8')]]);
  for (let n = 0; n < 60; n++) bundle.set(`tiles/t${n}.js`, Buffer.from(`render(${n})`));
  store.putVersion(owner, 'design.html', entry);
  store.putVersion(owner, 'design.html', entry, { bundle });
  const path = '/api/artifacts/design.html/diff';
  const [, diff] = await req('GET', path);
  assert.match(diff, /File too large/);
  assert.match(diff, /Binary file/);
  assert.match(diff, /Diff limit reached/);
  assert.match(diff, /\+margin: 8/);
  assert.doesNotMatch(diff, /x{100}|canary|�|index\.html/);
  assert.ok(diff.length < 10000);
  assert.equal((await req('GET', path + '?of=files'))[1].files.length, 64);
  assert.match((await req('GET', path + '?file=tiles%2Ft9.js'))[1], /\+render\(9\)/);
  store.restoreVersion(owner, 'design.html', 1);
  assert.deepEqual((await req('GET', path + '?of=files&from=1&to=3'))[1], { from: 1, to: 3, bundled: false, files: [] });
});

test('single-file views fold unchanged minified code and distinguish shared from per-file limits', async () => {
  const owner = store.userForToken(admin).id;
  const prefix = 'const value = "<script>' + 'a'.repeat(30000);
  for (const emoji of ['💚', '💛']) {
    const entry = Buffer.from(`<title>${emoji}</title>` + ' '.repeat(530000));
    const bundle = new Map([['index.html', entry], ['app.min.js', Buffer.from(prefix + emoji + 'b'.repeat(300) + '";')],
      ['one.csv', Buffer.from('a\n'.repeat(2500) + emoji)], ['two.csv', Buffer.from('b\n'.repeat(2500) + emoji)],
      ['three.csv', Buffer.from('c\n'.repeat(4500) + emoji)]]);
    store.putVersion(owner, 'min.html', entry, { bundle });
  }
  const path = '/review/min.html/changes';
  const [, code] = await req('GET', path + '?file=app.min.js');
  assert.match(code, /<mark>💚<\/mark>/);
  assert.match(code, /<mark>💛<\/mark>/);
  assert.equal(code.match(/<details class="fold">/g).length, 4);
  assert.doesNotMatch(code, /<script|�|two\.csv/);
  assert.match((await req('GET', path + '?file=index.html'))[1], /File too large/);
  const [, diff] = await req('GET', '/api/artifacts/min.html/diff');
  assert.match(diff, /modified two\.csv[^\n]*\nDiff limit reached/);
  assert.match(diff, /modified three\.csv[^\n]*\nFile too large/);
  assert.match((await req('GET', '/api/artifacts/min.html/diff?file=two.csv'))[1], /-💚\n\+💛/);
});

test('claim comparison and page delivery recognize the same unquoted evidence script', async () => {
  const name = 'inline-evidence.html';
  const report = (attrs, value) => '<p data-claim="risk">Risk</p><script ' + attrs + '>'
    + JSON.stringify({ version: 1, claims: { risk: { title: 'Risk', definition: 'Risk score', value } } }) + '</script>';
  await put(name, report('id="show-work" type="application/json"', 5));
  const html = report('type="application/json" id=show-work', 7);
  const [, page] = await put(name, html);
  const compare = () => req('GET', '/api/artifacts/' + name + '/diff?of=claims&from=1');
  const [status, diff] = await compare();
  assert.equal(status, 200);
  assert.deepEqual(diff.changes.map(c => c.id), ['risk']);
  const delivered = async () => (await req('GET', page.url + '?embed=1'))[1];
  assert.match(await delivered(), /data-html-server-work data-review="\/review\/inline-evidence\.html\?v=2"/);

  // Neither reader should pick an example, an external script or an ambiguous manifest.
  for (const invalid of [
    '<!--' + html + '--><textarea>' + html + '</textarea>',
    report('id="show-work" type="application/json" src="outside.json"', 7),
    report('id="show-work" type="application/json" id="second"', 7),
    html + html,
  ]) {
    await put(name, invalid);
    assert.equal((await compare())[0], 422);
    assert.doesNotMatch(await delivered(), /data-html-server-work/);
  }
});

test('claims compare effective evidence, ignore key order, separate run changes and enforce access', async () => {
  const slug = 'compare-evidence.html', path = '/api/artifacts/' + slug + '/diff?of=claims';
  const doc = manifest => '<p data-claim="impact">Impact</p><script type="application/json" id="show-work">' + JSON.stringify(manifest) + '</script>';
  const rate = { title: 'Rate', definition: 'Share', result: { count: 5, percent: 20 } };
  const impact = { title: 'Impact', definition: 'Total impact', dependsOn: ['rate'] };
  const manifest = { version: 1, root: 'impact', defaults: { filters: ['active'], environment: 'node' }, claims: { rate, impact } };
  const first = doc(manifest);
  await put(slug, first, admin, '?visibility=private');
  rate.result = { percent: 20, count: 5 };
  manifest.defaults.environment = 'browser';
  await put(slug, doc(manifest));
  const compare = async () => (await req('GET', path, { token: admin }))[1];
  assert.equal((await req('GET', path))[0], 404);
  const reader = store.createUser('evidence-reader'), owner = store.userForToken(admin).id;
  store.setCollaborator(owner, slug, 'evidence-reader', 'viewer');
  const [status, , headers] = await req('GET', path, { token: reader });
  assert.equal(status, 200);
  assert.match(headers.get('cache-control'), /no-store/);
  store.revokeCollaborator(owner, slug, 'evidence-reader');
  assert.equal((await req('GET', path, { token: reader }))[0], 404);
  const diff = await compare();
  assert.deepEqual(diff.changes, []);
  assert.equal(diff.run.length, 2);
  impact.filters = ['active'];
  manifest.defaults.filters = ['subscriber'];
  manifest.claims.new = { title: 'New', definition: 'New group' };
  await put(slug, doc(manifest));
  const changed = (await compare()).changes;
  assert.deepEqual(changed.map(c => c.status), ['changed', 'added', 'input changed']);
  assert.deepEqual(changed[0].fields.map(c => c.field), ['filters']);
  const reverse = (await req('GET', path + '&from=3&to=2', { token: admin }))[1];
  assert.ok(reverse.changes.some(c => c.status === 'removed' && c.id === 'new'));
  assert.equal((await req('GET', path + '&file=style.css', { token: admin }))[0], 400);
  for (const bad of ['<p>None</p>', first + first, '<!--' + first + '-->', '<textarea>' + first + '</textarea>',
    doc({ version: 1, claims: { impact } }), doc({ ...manifest, files: { large: 'a'.repeat(1_048_576) } })]) {
    await put(slug, bad);
    assert.equal((await req('GET', path + '&from=1', { token: admin }))[0], 422);
  }
});

test('Show your work decorates opted-in HTML only and keeps review identities off share links', async () => {
  const html = '<p data-claim="risk">5%</p><script type="application/json" id="show-work">{"version":1,"claims":{"risk":{"title":"Risk"}}}</script>';
  const [, page] = await put('research/private.html', html, admin, '?visibility=private');
  assert.equal(page.visibility, 'private');
  assert.equal((await req('GET', '/api/artifacts/research/private.html/versions/1', { token: admin, raw: true }))[1], html);
  const [, review] = await req('GET', '/research/private.html?v=1&embed=1', { token: admin });
  assert.match(review, /data-html-server-work data-review="\/review\/research\/private.html\?v=1"/);
  const [, share] = await req('GET', page.share_url);
  assert.match(share, /data-html-server-work data-read-only/);
  assert.doesNotMatch(share, /data-review=|\/review\/research/);
  await put('ordinary.html', '<main data-claim="sales">Sales</main>');
  assert.doesNotMatch((await req('GET', '/ordinary.html'))[1], /data-html-server-work/);
});

test('claim discussions retain their version, target, permissions and feedback context', async () => {
  const path = '/api/artifacts/forecast.html/comments';
  const comment = (data, token = admin) => req('POST', path, { body: JSON.stringify(data), token });
  await put('forecast.html', 'Version one');
  await put('forecast.html', 'Version two');
  for (const claim of ['bad slug', '<b>', 'a'.repeat(97), 123]) {
    assert.equal((await comment({ claim, body: 'Check' }))[0], 400);
  }
  const [status, root] = await comment({ version: 1, body: 'Check this', claim: 'risk-30d', quote: 'Version one' });
  assert.equal(status, 201);
  const [, reply] = await comment({ parent: root.id, version: 2, body: 'Done', claim: 'different' });
  assert.deepEqual([reply.version, reply.claim], [1, 'risk-30d']);
  assert.deepEqual((await req('GET', path + '?version=1'))[1].map(c=>c.claim), ['risk-30d','risk-30d']);
  assert.deepEqual((await req('GET', path + '?version=2'))[1], []);
  const feedback = () => store.openFeedback('forecast.html', store.userForToken(admin).id, { version: 1 }).threads;
  const [thread] = feedback();
  assert.equal(thread.claim, 'risk-30d');
  assert.equal(thread.anchor.quote, 'Version one');
  assert.equal(thread.replies[0].body, 'Done');
  await req('POST', '/api/comments/' + root.id + '/resolve', { token: admin });
  assert.deepEqual(feedback(), []);
});
