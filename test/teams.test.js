// Teams, end to end: groups of users a page can belong to. Members add versions to the
// team's pages, and are the only readers of the ones set to "team".
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { makeServer } from '../src/server.js';
import { onPostgres, sqliteOnly, testDatabase } from './fixture.js';
import { REPORT_DEFINITION, REPORT_TEMPLATE } from './type-fixture.js';

let dir, db, store, server, base, admin, alice, bob, carol;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'teams-'));
  db = await testDatabase(dir);
  store = db.open();
  admin = store.createUser('admin', true);
  [alice, bob, carol] = ['alice', 'bob', 'carol'].map((n) => store.createUser(n));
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

/** [status, parsed JSON or text] */
async function req(method, path, { body, token, raw = false } = {}) {
  const headers = { 'User-Agent': 'Mozilla/5.0 test' };
  if (token) headers.Authorization = `Bearer ${token}`;
  const r = await fetch(base + path, { method, body, headers });
  const text = await r.text();
  return [r.status, raw || !r.headers.get('content-type')?.includes('json') ? text : JSON.parse(text)];
}
const put = (slug, html, token, query = '') => req('PUT', `/api/artifacts/${slug}${query}`, { body: html, token });
const slugs = (items) => items.map((i) => i.slug).sort();
/** A team with alice (maintainer) and bob in it; carol is in none. */
async function docsTeam() {
  const [s, t] = await req('POST', '/api/teams', { token: admin, body: JSON.stringify({ name: 'docs', maintainers: ['alice'], members: ['bob'] }) });
  assert.equal(s, 201);
  return t;
}

test('teams: admins make them, maintainers change their members, members see them', async () => {
  store.setTeamCreation('admin'); // what `html-server config teams admin` does
  assert.match((await req('POST', '/api/teams', { token: alice, body: '{"name":"docs"}' }))[1].error, /only an admin makes teams on this server/);
  assert.equal((await req('POST', '/api/teams', { token: admin, body: '{"name":"Not A Name"}' }))[0], 400);
  assert.match((await req('POST', '/api/teams', { token: admin, body: '{"name":"none"}' }))[1].error, /'none' means no team/); // what `team page PAGE none` says
  const t = await docsTeam();
  assert.deepEqual(t.members.map((m) => [m.name, m.role]), [['alice', 'maintainer'], ['bob', 'member']]);
  assert.equal((await req('POST', '/api/teams', { token: admin, body: '{"name":"docs"}' }))[0], 409);
  // A team that can't be made whole isn't made at all.
  assert.equal((await req('POST', '/api/teams', { token: admin, body: '{"name":"half","members":["nobody"]}' }))[0], 404);
  assert.equal((await req('GET', '/api/teams/half', { token: admin }))[0], 404);

  // Members see their team; to everyone else it doesn't exist. An admin sees every team.
  assert.deepEqual((await req('GET', '/api/teams', { token: bob }))[1].map((x) => [x.name, x.role, x.members]), [['docs', 'member', 2]]);
  assert.deepEqual((await req('GET', '/api/teams', { token: carol }))[1], []);
  assert.deepEqual((await req('GET', '/api/teams', { token: admin }))[1].map((x) => [x.name, x.role]), [['docs', null]]);
  assert.equal((await req('GET', '/api/teams/docs', { token: bob }))[1].role, 'member');
  assert.equal((await req('GET', '/api/teams/docs', { token: carol }))[0], 404);
  assert.equal((await req('GET', '/api/teams'))[0], 401);

  // Only a maintainer or an admin changes the members; anyone may leave.
  assert.equal((await req('PUT', '/api/teams/docs/members/carol', { token: bob }))[0], 403);
  assert.equal((await req('PUT', '/api/teams/docs/members/carol?role=owner', { token: alice }))[0], 400);
  assert.equal((await req('PUT', '/api/teams/docs/members/nobody', { token: alice }))[0], 404);
  let [, team] = await req('PUT', '/api/teams/docs/members/carol', { token: alice });
  assert.deepEqual(team.members.map((m) => m.name), ['alice', 'bob', 'carol']);
  [, team] = await req('PUT', '/api/teams/docs/members/carol?role=maintainer', { token: admin }); // again: changes the role
  assert.equal(team.members.find((m) => m.name === 'carol').role, 'maintainer');
  assert.equal((await req('DELETE', '/api/teams/docs/members/alice', { token: bob }))[0], 403);
  assert.equal((await req('DELETE', '/api/teams/docs/members/bob', { token: bob }))[0], 200); // leaving
  assert.equal((await req('DELETE', '/api/teams/docs/members/bob', { token: alice }))[0], 404);
  assert.equal((await req('DELETE', '/api/teams/docs', { token: bob }))[0], 404); // he left: to him it doesn't exist
  await req('PUT', '/api/teams/docs/members/bob', { token: alice });
  assert.equal((await req('DELETE', '/api/teams/docs', { token: bob }))[0], 403); // a member, not a maintainer
});

test('a team page is read by its members only, wherever pages are listed', async () => {
  await docsTeam();
  await put('Public.md', '---\ntags: [shared]\n---\n# Public\n\n[[Runbook]]', alice);
  const [s, page] = await put('Runbook.md', '---\ntags: [internal]\n---\n# Runbook\n\nthe zebra procedure, see [[Public]]', alice, '?team=docs&visibility=team');
  assert.deepEqual([s, page.team, page.visibility], [201, 'docs', 'team']);

  const readers = [alice, bob, admin], others = [carol, undefined]; // an admin reads every team's pages, in a team or not
  for (const token of readers) {
    assert.equal((await req('GET', '/api/artifacts/Runbook.md', { token }))[0], 200);
    assert.equal((await req('GET', '/api/artifacts/Runbook.md/versions/1', { token }))[0], 200);
    assert.deepEqual(slugs((await req('GET', '/api/artifacts', { token }))[1]), ['Public.md', 'Runbook.md']);
    assert.deepEqual(slugs((await req('GET', '/api/search?q=zebra', { token }))[1].results), ['Runbook.md']);
    assert.deepEqual((await req('GET', '/api/tags', { token }))[1].map((t) => t.tag), ['internal', 'shared']);
    assert.equal((await req('GET', '/api/stats', { token }))[1].totals.pages, 2);
    assert.equal((await req('GET', '/api/graph', { token }))[1].edges.length, 2);
    assert.deepEqual((await req('GET', '/api/artifacts?team=docs', { token }))[1].map((a) => a.slug), ['Runbook.md']);
  }
  for (const token of others) {
    assert.equal((await req('GET', '/api/artifacts/Runbook.md', { token }))[0], 404);
    assert.equal((await req('GET', '/api/artifacts/Runbook.md/versions/1', { token }))[0], 404);
    assert.equal((await req('GET', '/pages/Runbook.md', { token }))[0], 404);
    assert.deepEqual(slugs((await req('GET', '/api/artifacts', { token }))[1]), ['Public.md']);
    assert.deepEqual((await req('GET', '/api/search?q=zebra', { token }))[1].results, []);
    assert.deepEqual((await req('GET', '/api/tags', { token }))[1].map((t) => t.tag), ['shared']);
    assert.equal((await req('GET', '/api/stats', { token }))[1].totals.pages, 1);
    assert.equal((await req('GET', '/api/graph', { token }))[1].edges.length, 0); // nor the links to and from it
    assert.deepEqual((await req('GET', '/api/artifacts?team=docs', { token }))[1], []);
    assert.equal((await put('Runbook.md', '# mine now', token ?? carol))[0], 409); // the name is taken, by whom isn't said
  }
  // Reading is all an admin gets: the page is still its owner's and its team's to change.
  const [, asAdmin] = await req('GET', '/api/artifacts/Runbook.md', { token: admin });
  assert.deepEqual([asAdmin.can_edit, asAdmin.share_url], [false, page.share_url]);
  assert.equal((await put('Runbook.md', '# admin', admin))[0], 409);
  assert.equal((await req('POST', '/api/artifacts/Runbook.md/visibility?to=public', { token: admin }))[0], 403);
  assert.equal((await req('DELETE', '/api/artifacts/Runbook.md', { token: admin }))[0], 403);
  await put('Mine.md', '# Mine', alice, '?visibility=private');
  assert.equal((await req('GET', '/api/artifacts/Mine.md', { token: admin }))[0], 404); // a private page stays its owner's
  assert.doesNotMatch((await req('GET', '/', { raw: true }))[1], /Runbook/); // the home page is the public one
  const teamHome = (await req('GET', '/?team=docs', { token: bob, raw: true }))[1];
  assert.match(teamHome, /Runbook.*only team docs/s);
  // The filter stays through the page's own controls: search, sorting, tags and layouts.
  assert.match(teamHome, /<form id="search"[^]*?<input type="hidden" name="team" value="docs">/);
  assert.match(teamHome, /<form class="sort"[^>]*><input type="hidden" name="team" value="docs">/);
  assert.match(teamHome, /class="chip on" data-category=""\s+href="\/\?team=docs"/);
  assert.match(teamHome, /data-view="list" href="\/\?team=docs&amp;view=list"/);
  assert.doesNotMatch((await req('GET', '/?team=docs&q=Public&fragment=1', { token: bob, raw: true }))[1], /Public\.md/); // a search within it
  assert.doesNotMatch((await req('GET', '/?team=docs', { token: carol, raw: true }))[1], /Runbook/);

  // A browser tab sends no token: members open the page by its share link, which only they and the owner are given.
  const [, asBob] = await req('GET', '/api/artifacts/Runbook.md', { token: bob });
  assert.equal(asBob.share_url, page.share_url);
  assert.match((await req('GET', asBob.share_url))[1], /zebra procedure/);
  const [, pub] = await req('GET', '/api/artifacts/Public.md', { token: bob });
  assert.equal(pub.share_url, undefined);
});

test('members add versions to their team\'s pages; the rest stays the owner\'s', async () => {
  await docsTeam();
  await put('guide.html', '<title>Guide</title><p>v1</p>', alice, '?team=docs'); // public, the team's to edit
  await put('notes.html', '<title>Notes</title><p>v1</p>', alice, '?team=docs&visibility=team');
  await put('mine.html', '<p>v1</p>', alice, '?visibility=private');

  assert.equal((await req('GET', '/api/artifacts/guide.html'))[1].team, 'docs'); // anyone reads it, and whose it is
  assert.equal((await req('GET', '/api/artifacts/guide.html', { token: bob }))[1].can_edit, true);
  assert.equal((await req('GET', '/api/artifacts/guide.html', { token: carol }))[1].can_edit, false);
  assert.equal((await put('guide.html', '<p>carol</p>', carol))[0], 409);

  for (const name of ['guide.html', 'notes.html']) {
    const [s, a] = await put(name, '<title>T</title><p>v2 by bob</p>', bob, '?note=tightened');
    assert.deepEqual([s, a.latest_version, a.owner, a.team], [200, 2, 'alice', 'docs']);
    assert.deepEqual(a.versions.map((v) => v.author), ['alice', 'bob']);
    assert.equal((await req('POST', `/api/artifacts/${name}/versions/1/restore`, { token: bob }))[1].latest_version, 3);
    assert.equal((await req('POST', '/api/tags', { token: bob, body: JSON.stringify({ pages: [name], add: ['reviewed'] }) }))[1].results[0].error, undefined);
    assert.equal((await req('POST', `/api/artifacts/${name}/comments`, { token: bob, body: '{"body":"looks right"}' }))[0], 201);
    // Only the owner trashes, moves, or changes who reads it or whose it is.
    assert.equal((await req('DELETE', `/api/artifacts/${name}`, { token: bob }))[0], 403);
    assert.equal((await req('POST', `/api/artifacts/${name}/visibility?to=private`, { token: bob }))[0], 403);
    assert.equal((await req('POST', `/api/artifacts/${name}/team?to=`, { token: bob }))[0], 403);
    assert.equal((await req('POST', `/api/artifacts/${name}/share`, { token: bob }))[0], 403);
    assert.equal((await req('POST', '/api/moves', { token: bob, body: JSON.stringify({ moves: [{ from: name, to: `x/${name}` }] }) }))[0], 403);
    assert.equal((await put(name, '<p>x</p>', bob, '?visibility=private'))[0], 403);
    assert.equal((await put(name, '<p>x</p>', bob, '?team='))[0], 403);
    assert.equal((await put(name, '<p>x</p>', bob, '?team=docs'))[0], 200); // saying the team it has changes nothing
  }
  assert.equal((await put('mine.html', '<p>x</p>', bob))[0], 409); // a private page is its owner's alone

  // A page goes to a team its owner is in, and to no other.
  await req('POST', '/api/teams', { token: admin, body: '{"name":"ops","members":["carol"]}' });
  assert.equal((await put('new.html', '<p>x</p>', alice, '?team=ops'))[0], 404);
  assert.equal((await put('new.html', '<p>x</p>', alice, '?team=nope'))[0], 404);
  assert.equal((await put('new.html', '<p>x</p>', alice, '?visibility=team'))[0], 400); // which team?
  assert.equal((await req('POST', '/api/artifacts/mine.html/visibility?to=team', { token: alice }))[0], 400);
  assert.equal((await req('POST', '/api/artifacts/mine.html/team?to=ops', { token: alice }))[0], 404);
  assert.equal((await req('GET', '/api/artifacts/new.html', { token: alice }))[0], 404); // none of those made a page

  // A page in the trash takes no versions from anyone.
  await req('DELETE', '/api/artifacts/guide.html', { token: alice });
  assert.equal((await put('guide.html', '<p>x</p>', bob))[0], 409);
});

test('bundle access follows the team at read and commit, including after membership changes', async () => {
  await docsTeam();
  const route = '/api/bundles/folder/team.html';
  const files = [{ path: 'index.html', base64: 'eA==' }, { path: 'a.js', base64: 'YQ==' }];
  await req('PUT', route + '?team=docs&visibility=team', { token: alice, body: JSON.stringify({ files }) });
  const change = (token, version) => req('PATCH', route, { token, body: JSON.stringify({
    base_version: version, changes: [{ op: 'replace', path: 'a.js', text: `v${version + 1}` }],
  }) });
  assert.equal((await req('GET', route, { token: carol }))[0], 404);
  const [, manifest] = await req('GET', route, { token: bob });
  assert.deepEqual([manifest.team, manifest.visibility, manifest.can_edit], ['docs', 'team', true]);
  assert.equal((await req('GET', route + '?path=a.js', { token: bob }))[1].text, 'a');
  assert.equal((await change(admin, 1))[0], 403); // admins can read, only team members edit
  assert.equal((await change(bob, 1))[0], 200);
  const [, page] = await req('GET', '/api/artifacts/folder/team.html', { token: alice });
  assert.deepEqual([page.owner, page.team, page.visibility, page.versions[1].author], ['alice', 'docs', 'team', 'bob']);
  await req('DELETE', '/api/teams/docs/members/bob', { token: alice });
  assert.equal((await req('GET', route + '?path=a.js&v=1', { token: bob }))[0], 404);
  assert.equal((await change(bob, 2))[0], 404);
  assert.equal(store.find('folder/team.html').latest_version, 2);
});

test('the owner gives a page to a team and takes it back; fewer readers means a new share link', async () => {
  await docsTeam();
  const [, made] = await put('plan.html', '<p>plan</p>', alice);
  assert.deepEqual([made.team, made.visibility], [null, 'public']);

  let [s, a] = await req('POST', '/api/artifacts/plan.html/team?to=docs', { token: alice });
  assert.deepEqual([s, a.team, a.visibility, a.share_url], [200, 'docs', 'public', made.share_url]);
  [, a] = await req('POST', '/api/artifacts/plan.html/visibility?to=team', { token: alice });
  assert.equal(a.visibility, 'team');
  assert.notEqual(a.share_url, made.share_url); // it was public: the old link no longer opens it
  assert.equal((await req('GET', made.share_url))[0], 404);
  assert.equal((await req('GET', '/api/artifacts/plan.html', { token: carol }))[0], 404);
  const teamLink = a.share_url;

  // Taking a team-only page from its team leaves it private, with a link its members never saw.
  [, a] = await req('POST', '/api/artifacts/plan.html/team?to=', { token: alice });
  assert.deepEqual([a.team, a.visibility], [null, 'private']);
  assert.notEqual(a.share_url, teamLink);
  assert.equal((await req('GET', '/api/artifacts/plan.html', { token: bob }))[0], 404);

  // Both at once, and back to public: more readers, the same link.
  [, a] = await req('POST', '/api/artifacts/plan.html/visibility?to=team&team=docs', { token: alice });
  assert.deepEqual([a.team, a.visibility], ['docs', 'team']);
  const link = a.share_url;
  [, a] = await req('POST', '/api/artifacts/plan.html/visibility?to=public', { token: alice });
  assert.deepEqual([a.team, a.visibility, a.share_url], ['docs', 'public', link]);
  // An upload can say the same things.
  [, a] = await put('plan.html', '<p>v2</p>', alice, '?team=');
  assert.deepEqual([a.team, a.visibility], [null, 'public']);
});

test('leaving a team, and deleting one', async () => {
  await docsTeam();
  const [, page] = await put('notes.html', '<p>team notes</p>', alice, '?team=docs&visibility=team');
  await put('bobs.html', '<p>bob wrote this</p>', bob, '?team=docs&visibility=team');
  await put('guide.html', '<p>guide</p>', alice, '?team=docs');

  // Out of the team, bob no longer reads or edits its pages, and the link he saw is dead; his own page is still his, and the team's.
  assert.equal((await req('DELETE', '/api/teams/docs/members/bob', { token: alice }))[0], 200);
  assert.equal((await req('GET', '/api/artifacts/notes.html', { token: bob }))[0], 404);
  assert.equal((await put('guide.html', '<p>x</p>', bob))[0], 409);
  assert.equal((await req('GET', page.share_url))[0], 404);
  assert.match((await req('GET', (await req('GET', '/api/artifacts/notes.html', { token: alice }))[1].share_url))[1], /team notes/);
  assert.deepEqual(slugs((await req('GET', '/api/artifacts', { token: bob }))[1]), ['bobs.html', 'guide.html']);
  assert.equal((await req('GET', '/api/artifacts/bobs.html', { token: alice }))[1].can_edit, true);

  // Deleting a user takes them out of their teams, and the links they saw there stop working too.
  await req('PUT', '/api/teams/docs/members/carol', { token: alice });
  const link = async () => (await req('GET', '/api/artifacts/notes.html', { token: alice }))[1].share_url;
  const carolSaw = (await req('GET', '/api/artifacts/notes.html', { token: carol }))[1].share_url;
  assert.equal(carolSaw, await link());
  await req('DELETE', '/api/users/carol', { token: admin });
  assert.deepEqual((await req('GET', '/api/teams/docs', { token: alice }))[1].members.map((m) => m.name), ['alice']);
  assert.equal((await req('GET', carolSaw))[0], 404);
  assert.notEqual(await link(), carolSaw);
  // An admin read every team's pages, in the team or not: the same when their account goes.
  const other = (await req('POST', '/api/users', { token: admin, body: '{"name":"dana","admin":true}' }))[1].token;
  const danaSaw = (await req('GET', '/api/artifacts/notes.html', { token: other }))[1].share_url;
  assert.equal(danaSaw, await link());
  await req('DELETE', '/api/users/dana', { token: admin });
  assert.equal((await req('GET', danaSaw))[0], 404);
  assert.match((await req('GET', await link()))[1], /team notes/);

  // Without the team, its pages are their owners' alone: the ones only it read become private.
  assert.deepEqual((await req('DELETE', '/api/teams/docs', { token: admin }))[1], { deleted: 'docs' });
  assert.deepEqual((await req('GET', '/api/teams', { token: alice }))[1], []);
  const after = Object.fromEntries((await req('GET', '/api/artifacts', { token: alice }))[1].map((a) => [a.slug, [a.visibility, a.team]]));
  assert.deepEqual(after, { 'notes.html': ['private', null], 'guide.html': ['public', null] });
  assert.equal((await req('GET', '/api/artifacts/bobs.html', { token: bob }))[1].visibility, 'private');
  assert.equal((await put('guide.html', '<p>v2</p>', alice))[1].latest_version, 2); // and they still work
});

test('a team page shows its owner\'s files to the team', async () => {
  await docsTeam();
  await req('PUT', '/api/assets/diagram.svg', { token: alice, body: '<svg>team diagram</svg>' });
  await req('PUT', '/api/assets/other.svg', { token: alice, body: '<svg>not shown anywhere</svg>' });
  const [, page] = await put('Design.md', '# Design\n\n![[diagram.svg]]', alice, '?team=docs&visibility=team');
  const get = (name, token) => req('GET', `/assets/${name}`, { token, raw: true });

  assert.equal((await get('diagram.svg', bob))[0], 200);
  assert.equal((await get('diagram.svg', carol))[0], 404);
  assert.equal((await get('diagram.svg', admin))[0], 200); // an admin reads the page, so its files too
  assert.equal((await get('diagram.svg'))[0], 404);
  assert.equal((await get(`diagram.svg?from=${page.share_url.slice(3)}`))[0], 200); // as the page's own frame asks for it
  assert.equal((await get('other.svg', bob))[0], 404);
  // A member's version can keep showing what the owner let the page show, and nothing more of theirs.
  assert.equal((await put('Design.md', '# Design\n\n![[diagram.svg]] ![[other.svg]]', bob))[0], 403);
  assert.equal((await put('Design.md', '# Design, edited\n\n![[diagram.svg]]', bob))[0], 200);
  assert.equal((await get('diagram.svg', bob))[0], 200);

  // Reading a file through the team's page isn't leave to show it on a public one.
  await put('Open.md', '# Open\n\nNo pictures yet.', alice, '?team=docs');
  assert.equal((await put('Open.md', '# Open\n\n![[diagram.svg]]', bob))[0], 403);
  assert.equal((await get('diagram.svg'))[0], 404);
  assert.equal((await put('Open.md', '# Open\n\n![[diagram.svg]]', alice))[0], 200); // its owner may
  assert.equal((await get('diagram.svg'))[0], 200);
  assert.equal((await put('Open.md', '# Open, edited\n\n![[diagram.svg]]', bob))[0], 200); // and then an editor keeps it there

  // An HTML page of the team's, opened by its share link: its files load by that link too.
  await req('PUT', '/api/assets/chart.svg', { token: alice, body: '<svg>team chart</svg>' });
  const [, html] = await put('board.html', '<title>Board</title><img src="/assets/chart.svg">', alice, '?team=docs&visibility=team');
  const share = html.share_url.slice(3);
  assert.match((await req('GET', `${html.share_url}?raw=1`))[1], new RegExp(`<img src="/assets/chart\\.svg\\?from=${share}">`));
  assert.equal((await get(`chart.svg?from=${share}`))[0], 200);
  assert.equal((await get('chart.svg'))[0], 404);
});

test('older databases gain teams on startup; their pages are no team\'s', { skip: sqliteOnly }, async () => {
  await put('old.html', '<p>x</p>', alice);
  store.db.exec('DROP INDEX artifacts_by_team; DROP INDEX team_members_by_user;');
  store.db.exec('ALTER TABLE artifacts DROP COLUMN team_id; DROP TABLE team_members; DROP TABLE teams;'); // what a 0.22 database looks like
  store.close();
  store = db.open();
  const a = store.find('old.html');
  assert.deepEqual([a.team_id, a.team, a.visibility], [null, null, 'public']);
  assert.deepEqual(store.listTeams({ id: 1, is_admin: 1 }), []);
});

test('direct reads, ranked search and counts agree on access as membership and editing change', async () => {
  await docsTeam();
  const [owner, member, other, boss] = [alice, bob, carol, admin].map((token) => store.userForToken(token).id);
  const names = ['private.md', 'public.md', 'team.md', 'trash.md'];
  for (const name of names) {
    store.putVersion(owner, name, Buffer.from('# Zebra'), {
      team: 'docs', visibility: name === 'trash.md' ? 'team' : name.split('.')[0],
    });
  }
  store.apply(owner, 'trash.md', 'trash');
  function check(id, readable, editable = [], shared = []) {
    const results = store.list(id, { q: 'zebra' });
    assert.deepEqual(slugs(results), readable);
    assert.equal(store.count(id, { q: 'zebra' }), readable.length);
    assert.deepEqual(slugs(results.filter((a) => a.share_url)), shared);
    assert.deepEqual(slugs(store.list(id, { state: 'trashed' })), id === owner ? ['trash.md'] : []);
    for (const slug of names) {
      if (slug === 'trash.md' && id === owner) {
        assert.equal(store.describe(slug, id).state, 'trashed');
      } else if (readable.includes(slug)) {
        const a = store.describe(slug, id);
        assert.equal(a.can_edit, editable.includes(slug));
        assert.equal(a.share_url, results.find((r) => r.slug === slug).share_url);
      } else assert.throws(() => store.describe(slug, id), { status: 404 });
    }
  }
  const all = names.slice(0, 3), team = ['public.md', 'team.md'], everyone = ['public.md'];
  check(owner, all, all, all);
  check(member, team, team, ['team.md']);
  check(boss, team, [], ['team.md']);
  check(other, everyone);
  check(null, everyone);
  assert.equal((await req('DELETE', '/api/teams/docs/members/bob', { token: alice }))[0], 200);
  check(member, everyone);
  store.setEditing('open');
  check(member, everyone, everyone);
  check(boss, team, everyone, ['team.md']);
  check(null, everyone);
});

test('an activity report checks admin status once, counts hidden pages, and limits only visible results', async (t) => {
  await docsTeam();
  store.setTrackPeople('on');
  const owner = store.userForToken(alice).id, boss = store.userForToken(admin).id;
  for (let i = 0; i < 100; i++) {
    const slug = 'report-' + i + '.html';
    const visibility = i < 40 ? 'team' : i < 60 ? 'private' : 'public';
    store.putVersion(owner, slug, Buffer.from('Report'), { visibility, team: 'docs' });
    const page = store.find(slug);
    store.countView(page, 1, ['127.0.0.1', 'Mozilla/5.0'], 'url', owner);
    if (i >= 80) store.apply(owner, slug, 'trash');
  }
  const one = t.mock.method(store, 'one');
  function report(viewer, readable) {
    one.mock.resetCalls();
    const r = store.personActivity('alice', { pages: 1 }, viewer);
    assert.equal(r.pages.length, 1);
    assert.equal(r.more_pages, readable - 1);
    assert.deepEqual(r.hidden, { pages: 100 - readable, views: 100 - readable });
    return one.mock.calls.filter((c) => /^SELECT is_admin FROM users/.test(c.arguments[0])).length;
  }
  assert.equal(report(boss, 60), 1);
  assert.equal(report(store.userForToken(bob).id, 60), 1);
  assert.equal(report(store.userForToken(carol).id, 20), 1);
  assert.equal(report(owner, 100), 0);
  assert.equal(report(null, 20), 0);
});

test('a list asks once whose team pages its viewer reads, however long it is', async () => {
  await docsTeam();
  for (let i = 0; i < 5; i++) await put(`p${i}.html`, `<title>P${i}</title><p>zebra</p>`, alice, '?team=docs&visibility=team');
  const asked = [], one = store.one.bind(store);
  store.one = (sql, ...args) => { if (/^SELECT is_admin FROM users/.test(sql)) asked.push(sql); return one(sql, ...args); };
  const id = store.userForToken(bob).id;
  assert.equal(store.list(id).length, 5);
  assert.equal(store.list(id, { q: 'zebra' }).length, 5);
  assert.equal(asked.length, 2); // one each
});

test('a folder can be a team\'s: its members make pages there, which start as the team\'s', async () => {
  store.setTeamCreation('admin'); // teams are an admin's to make here, so their maintainers may take an empty folder
  await docsTeam();
  const give = (folder, to, token, more = '') => req('POST', `/api/folders/team?folder=${folder}&to=${to}${more}`, { token });
  await put('handbook/old.html', '<p>from before</p>', alice);
  await put('handbook/carols.html', '<p>carol was here first</p>', carol);

  // A maintainer needs an admin to assign a folder that has another publisher's pages.
  assert.equal((await give('handbook', 'docs', bob))[0], 403); // a member, not a maintainer
  assert.equal((await give('handbook', 'docs', carol))[0], 404); // not her team
  assert.deepEqual(await give('handbook', 'docs', alice), [409, { error: 'ask an admin to assign this folder' }]);
  assert.equal((await give('', 'docs', admin))[0], 400);
  assert.equal((await req('POST', '/api/folders/team?folder=handbook', { token: admin }))[0], 400);
  assert.deepEqual((await give('handbook', 'docs', admin))[1], { folder: 'handbook', team: 'docs', team_only: false });
  assert.deepEqual((await req('GET', '/api/teams/docs', { token: bob }))[1].folders, [{ path: 'handbook', team_only: false }]);

  // Pages already there are as they were; a new one is its members' to make, and the team's.
  assert.equal((await req('GET', '/api/artifacts/handbook/old.html'))[1].team, null);
  assert.equal((await put('handbook/carols.html', '<p>v2</p>', carol))[0], 200); // her page is still hers
  assert.match((await put('handbook/new.html', '<p>x</p>', carol))[1].error, /'handbook\/' is the docs team's folder: only its members add pages there/);
  assert.equal((await put('handbook/deep/er/new.html', '<p>x</p>', carol))[0], 403); // folders inside follow it
  assert.equal((await put('handbook/by-admin.html', '<p>x</p>', admin))[0], 403); // an admin outside the team, too
  let [s, a] = await put('handbook/deep/guide.html', '<p>x</p>', bob);
  assert.deepEqual([s, a.team, a.visibility, a.owner], [201, 'docs', 'public', 'bob']);
  assert.equal((await put('handbook/deep/guide.html', '<p>v2</p>', alice))[0], 200); // so the team edits it
  [, a] = await put('handbook/mine.html', '<p>x</p>', bob, '?team=&visibility=private'); // said otherwise
  assert.deepEqual([a.team, a.visibility], [null, 'private']);
  assert.equal((await req('POST', '/api/artifacts/handbook/copy.html/duplicate', { token: carol, body: '{"to":"handbook/copy2.html"}' }))[0], 404);
  assert.equal((await req('POST', '/api/artifacts/handbook/old.html/duplicate', { token: carol, body: '{"to":"handbook/copy.html"}' }))[0], 403);

  // Moving a page in is making one there; within the folder, or out of it, is the owner's as ever.
  await put('loose.html', '<p>x</p>', carol);
  const move = (from, to, token) => req('POST', '/api/moves', { token, body: JSON.stringify({ moves: [{ from, to }] }) });
  assert.equal((await move('loose.html', 'handbook/loose.html', carol))[0], 403);
  assert.equal((await move('handbook/carols.html', 'handbook/deep/carols.html', carol))[0], 200);
  assert.equal((await move('handbook/deep/carols.html', 'elsewhere/carols.html', carol))[0], 200);
  await put('bobs.html', '<p>x</p>', bob);
  [s, a] = await move('bobs.html', 'handbook/bobs.html', bob);
  assert.deepEqual([s, a.results[0].team], [200, null]); // it keeps its own team and readers

  // Members give the team their pages already there; who reads each stays as it was.
  assert.equal((await req('POST', '/api/folders/adopt?folder=handbook', { token: carol }))[0], 403);
  assert.deepEqual((await req('POST', '/api/folders/adopt?folder=handbook', { token: alice }))[1], { folder: 'handbook', team: 'docs', pages: ['handbook/old.html'] });
  assert.deepEqual((await req('POST', '/api/folders/adopt?folder=handbook/deep', { token: bob }))[1].pages, []); // only pages in that folder
  [, a] = await req('GET', '/api/artifacts/handbook/old.html');
  assert.deepEqual([a.team, a.visibility], ['docs', 'public']);
  assert.equal((await req('POST', '/api/folders/adopt?folder=elsewhere', { token: alice }))[0], 404);

  // Its page says whose it is.
  assert.match((await req('GET', '/handbook/', { raw: true }))[1], /The <a href="\/\?team=docs">docs<\/a> team's folder: its members add pages here\./);
  assert.match((await req('GET', '/handbook/deep/', { raw: true }))[1], /team's folder \(with <a href="\/handbook\/">handbook<\/a>\)/);

  // Team-only folders: a new page is the team's alone, unless its maker says otherwise.
  assert.deepEqual((await give('handbook/internal', 'docs', alice, '&team_only=1'))[1], { folder: 'handbook/internal', team: 'docs', team_only: true });
  [, a] = await put('handbook/internal/notes.html', '<p>x</p>', bob);
  assert.deepEqual([a.team, a.visibility], ['docs', 'team']);
  assert.equal((await req('GET', '/api/artifacts/handbook/internal/notes.html', { token: carol }))[0], 404);
  [, a] = await put('handbook/internal/open.html', '<p>x</p>', bob, '?visibility=public');
  assert.deepEqual([a.team, a.visibility], ['docs', 'public']);
  [, a] = await move('handbook/internal/notes.html', 'handbook/notes.html', bob); // moving it changes nobody's access
  assert.equal(a.results[0].visibility, 'team');

  // Another team's maintainer can't carve a folder out of it; taking it back is its maintainers' or an admin's.
  await req('POST', '/api/teams', { token: admin, body: '{"name":"ops","maintainers":["carol"]}' });
  assert.match((await give('handbook/ops', 'ops', carol))[1].error, /is the docs team's folder: one of its maintainers or an admin/);
  assert.equal((await give('handbook', '', carol))[0], 403);
  assert.equal((await give('handbook/deep', '', alice))[0], 404); // it only follows handbook/
  assert.deepEqual((await give('handbook/internal', '', alice))[1], { folder: 'handbook/internal', team: 'docs', team_only: false });
  // Without the team, its folders are anyone's again.
  await req('DELETE', '/api/teams/docs', { token: admin });
  assert.equal((await put('handbook/new.html', '<p>x</p>', carol))[0], 201);
});

test('adoption follows the effective team and reports the requested subtree', async () => {
  await docsTeam();
  const boss = store.userForToken(admin), owner = store.userForToken(alice);
  store.createTeam(boss, 'ops');
  const root = '𠀀-guides', sub = root + '/notes';
  const personal = sub + '/draft.md', other = sub + '/ops/draft.md', shared = sub + '/ops/docs/draft.md';
  for (const slug of [personal, other, shared]) store.putVersion(owner.id, slug, '# draft');
  store.setFolderTeam(owner, root, 'docs');
  const deep = root + '/' + 'a/'.repeat(104) + 'note.md';
  assert.equal(store.folderTeam(deep).path, root);
  store.setFolderTeam(boss, sub + '/ops', 'ops');
  store.setFolderTeam(boss, sub + '/ops/docs', 'docs');

  assert.deepEqual(store.adoptFolder(owner.id, sub), { folder: sub, team: 'docs', pages: [personal, shared] });
  assert.equal(store.find(other).team, null);
  assert.deepEqual(store.adoptFolder(owner.id, root).pages, []);
  assert.deepEqual(store.list(null, { folder: sub, recursive: false }).map((a) => a.slug), [personal]);
});

test('folder assignments respect enclosing maintainers, empty folders and visibility defaults', async () => {
  await docsTeam();
  const boss = store.userForToken(admin), owner = store.userForToken(alice);
  store.createTeam(boss, 'ops');
  store.setTeamMember(boss, 'ops', 'bob', 'maintainer');
  store.setFolderTeam(boss, 'library', 'ops', { teamOnly: true });
  store.setFolderTeam(boss, 'library/guides', 'docs');
  assert.throws(() => store.setFolderTeam(owner, 'library/guides', 'docs', { teamOnly: true }), /maintainers or an admin/);
  const [, html] = await req('GET', '/library/guides/', { token: alice, raw: true });
  assert.match(html, /docs<\/a> team's folder/);
  assert.equal((await req('GET', '/library/guides/', { token: carol }))[0], 404);
  assert.deepEqual((await req('GET', '/api/folders', { token: alice }))[1], ['library', 'library/guides']);
  assert.deepEqual(store.setFolderTeam(owner, 'library/guides', ''), { folder: 'library/guides', team: 'ops', team_only: true });

  // A create-only access preference is resolved at write time, including for clients that send a legacy fallback.
  const createAccess = '?new_visibility=team-or-private&visibility=private';
  const [, inherited] = await put('library/note.md', '# First', bob, createAccess);
  assert.deepEqual([inherited.team, inherited.visibility], ['ops', 'team']);
  await req('POST', '/api/artifacts/library/note.md/visibility?to=public', { token: bob });
  assert.equal((await put('library/note.md', '# Second', bob, createAccess))[1].visibility, 'public');
  assert.equal((await put('library/invalid.md', '# Invalid', bob, '?new_visibility=invalid'))[0], 400);

  const member = store.userForToken(bob);
  for (const [team, visibility] of [['docs', 'team'], ['', 'private']]) {
    const page = store.putVersion(member.id, 'library/' + visibility + '.md', '# notes', { team });
    assert.deepEqual([page.team, page.visibility], [team || null, visibility]);
  }
});

test('folder decisions use the database’s comparison for Unicode names', async () => {
  store.setTeamCreation('admin'); // an unmatched (empty) path would be allowed
  await docsTeam();
  const boss = store.userForToken(admin), owner = store.userForToken(alice);
  const first = '𠀀-Café', equivalent = '𠀀-CAFE\u0301';
  const page = first + '/notes.md';
  store.putVersion(store.userForToken(carol).id, page, '# notes');
  assert.throws(() => store.setFolderTeam(owner, first, 'docs'), /ask an admin to assign/);
  if (onPostgres) {
    assert.throws(() => store.setFolderTeam(owner, equivalent, 'docs'), /ask an admin to assign/);
    store.setFolderTeam(boss, equivalent, 'docs');
    const mine = store.putVersion(owner.id, first + '/own.md', '# notes', { team: '' });
    assert.deepEqual(store.adoptFolder(owner.id, equivalent).pages, [mine.slug]);
  } else {
    store.createTeam(boss, 'ops');
    store.setFolderTeam(boss, 'Équipe', 'docs');
    store.setFolderTeam(boss, 'équipe', 'ops');
    store.putVersion(owner.id, 'Équipe/guide.md', '# guide');
    assert.throws(() => store.movePages(owner.id, [{ from: 'Équipe/guide.md', to: 'équipe/guide.md' }]), /only its members move/);
  }
});

test('anyone makes a team unless the server says admins only; its maker maintains it and may delete it', async () => {
  // The default: whoever makes a team is its first maintainer, and runs it from there.
  let [s, t] = await req('POST', '/api/teams', { token: alice, body: '{"name":"writers","members":["bob","alice"]}' });
  assert.deepEqual([s, t.role, t.members.map((m) => [m.name, m.role])], [201, 'maintainer', [['alice', 'maintainer'], ['bob', 'member']]]);
  assert.equal((await req('PUT', '/api/teams/writers/members/carol', { token: alice }))[0], 200);
  assert.equal((await req('POST', '/api/teams', { token: carol, body: '{"name":"writers"}' }))[0], 409); // names are first come, first served
  assert.equal((await req('POST', '/api/teams', { body: '{"name":"nobody"}' }))[0], 401);
  // An admin's team starts empty: they make teams for other people.
  [, t] = await req('POST', '/api/teams', { token: admin, body: '{"name":"ops"}' });
  assert.deepEqual([t.role, t.members], [null, []]);

  // A maintainer gives the team a folder they publish in.
  const give = (folder, to, token) => req('POST', `/api/folders/team?folder=${folder}&to=${to}`, { token });
  await put('drafts/outline.html', '<p>x</p>', alice);
  assert.deepEqual((await give('drafts', 'writers', alice))[1], { folder: 'drafts', team: 'writers', team_only: false });
  assert.equal((await give('unused', 'writers', admin))[0], 200);

  // Its maintainers delete it, as an admin can: its own pages become private to their owners.
  await put('drafts/secret.html', '<p>x</p>', bob, '?visibility=team');
  assert.equal((await req('DELETE', '/api/teams/writers', { token: bob }))[0], 403);
  assert.equal((await req('DELETE', '/api/teams/writers', { token: carol }))[0], 403);
  assert.deepEqual((await req('DELETE', '/api/teams/writers', { token: alice }))[1], { deleted: 'writers' });
  assert.equal((await req('GET', '/api/artifacts/drafts/secret.html', { token: bob }))[1].visibility, 'private');
  assert.equal((await put('drafts/anyone.html', '<p>x</p>', carol))[0], 201); // and its folders are anyone's again

  // Admins only: nobody else makes one, and the teams there are stay as they were.
  store.setTeamCreation('admin');
  assert.equal((await req('POST', '/api/teams', { token: alice, body: '{"name":"again"}' }))[0], 403);
  assert.equal((await req('POST', '/api/teams', { token: admin, body: '{"name":"again","maintainers":["alice"]}' }))[0], 201);
  assert.equal((await give('nothing-here', 'again', alice))[0], 200); // an admin's team: its maintainer may take an empty folder
  assert.equal((await req('DELETE', '/api/teams/again', { token: alice }))[0], 200);
  assert.throws(() => store.setTeamCreation('everyone'), /teams must be one of anyone, admin/);
});

test('new folder claims require an active page and sole ownership, while existing assignments can be updated', async () => {
  await docsTeam(); // Alice maintains docs, Bob is a member, and Carol is outside it.
  const assign = (folder, token, teamOnly = false) => req('POST',
    `/api/folders/team?folder=${folder}&to=docs&team_only=${Number(teamOnly)}`, { token });
  await put('shared/outline.md', '# Outline', alice);
  await put('shared/notes/bob.md', '# Notes', bob, '?visibility=private');
  await put('personal/notes.md', '# Notes', carol, '?visibility=private');
  await put('archive/old.md', '# Old', alice);
  assert.equal((await req('DELETE', '/api/artifacts/archive/old.md', { token: alice }))[0], 200);

  for (const folder of ['empty', 'archive', 'personal', 'shared']) {
    assert.deepEqual(await assign(folder, alice), [409, { error: 'ask an admin to assign this folder' }]);
    assert.equal(store.folderInfo(folder), null);
  }
  assert.equal((await assign('shared', admin))[0], 200);
  assert.equal((await assign('empty', admin))[0], 200);
  assert.deepEqual(await assign('empty', alice, true), [200, { folder: 'empty', team: 'docs', team_only: true }]);
  const [status, page] = await put('empty/first.md', '# First', bob);
  assert.deepEqual([status, page.team, page.visibility], [201, 'docs', 'team']);
});

test('a team\'s page type is its members\' to make pages from', async () => {
  await docsTeam();
  const body = JSON.stringify({ template: REPORT_TEMPLATE, definition: REPORT_DEFINITION });
  const [s, t] = await req('PUT', '/api/types/docs-report.html?team=docs&visibility=team', { token: alice, body });
  assert.deepEqual([s, t.team, t.visibility], [201, 'docs', 'team']);
  const make = (token, name) => req('PUT', `/api/artifacts/${name}/content`, { token, body: JSON.stringify({ type: 'docs-report.html', content: REPORT_DEFINITION.example }) });
  for (const token of [alice, bob, admin]) assert.ok((await req('GET', '/api/types', { token }))[1].some((x) => x.name === 'docs-report.html'));
  assert.equal((await req('GET', '/api/types', { token: carol }))[1].some((x) => x.name === 'docs-report.html'), false);
  assert.equal((await make(bob, 'bob-report.html'))[0], 201);
  assert.equal((await make(carol, 'carol-report.html'))[0], 404);
  // A member adds its next version, as with any team page.
  assert.equal((await req('PUT', '/api/types/docs-report.html', { token: bob, body }))[1].latest_version, 2);
});

test('sync respects team readers and rejects moves into another team’s folder', async () => {
  await docsTeam();
  const owner = store.userForToken(alice).id, source = '/notes';
  store.syncVersion(owner, 'plans.md', '# Plans', { source, path: 'plans.md' }, { team: 'docs', visibility: 'team' });
  const lookup = (token) => req('POST', '/api/sync/lookup', { body: '{"names":["plans.md"]}', token });
  assert.deepEqual((await lookup(carol))[1], [null]);
  const [, [page]] = await lookup(bob);
  assert.equal(page.can_edit, true);
  const boss = store.userForToken(admin);
  store.createTeam(boss, 'ops');
  store.setFolderTeam(boss, 'ops', 'ops');
  const moves = [{ from: 'plans.md', to: 'ops/plans.md', previous_path: 'plans.md', path: 'ops/plans.md', sha256: page.latest_sha256 }];
  for (const dry_run of [true, false]) {
    const body = JSON.stringify({ source, moves, dry_run });
    assert.equal((await req('POST', '/api/sync/moves', { body, token: alice }))[0], 403);
  }
  assert.equal(store.find('plans.md').path, 'plans.md');
});

test('team stats count the pages members can read, for members and admins only, and name no reader', async () => {
  const [a, b, c] = [alice, bob, carol].map((t) => store.userForToken(t).id);
  await req('POST', '/api/teams', { token: alice, body: JSON.stringify({ name: 'docs', members: ['bob'] }) });
  for (const [slug, query] of [['guide.html', '?team=docs'], ['inside.html', '?team=docs&visibility=team'], ['secret.html', '?team=docs&visibility=private'], ['other.html', '']]) {
    assert.equal((await put(slug, `<title>${slug}</title><p>x</p>`, alice, query))[0], 201);
  }
  await put('guide.html', '<title>guide.html</title><p>y</p>', bob);
  store.run('UPDATE artifacts SET created_at = created_at - 10 * 86400');
  store.setTrackPeople('on');
  const view = (slug, ip, viewer) => store.countView(store.find(slug), 1, [ip, 'Mozilla/5.0'], 'url', viewer);
  view('guide.html', '10.0.0.1', b);
  view('guide.html', '10.0.0.2', c);
  view('guide.html', '10.0.0.3', a); // its owner
  view('secret.html', '10.0.0.4', null);
  const asked = store.addComment(b, 'guide.html', 'Which <b>one</b>?', 1);
  store.addComment(b, 'inside.html', 'Mine', 1);
  const theirs = store.addComment(c, 'guide.html', 'Thanks', 1);
  store.addComment(a, 'guide.html', 'Welcome', 1, theirs.id);

  const [status, o] = await req('GET', '/api/stats/teams/docs', { token: bob });
  assert.equal(status, 200);
  assert.deepEqual(o.totals, { pages: 2, pages_shared: 2, pages_opened: 1, visits: 2, visits_previous: 0, comments: 3, open_threads: 3,
    unanswered: 2, versions: 3, members: 2, members_publishing: 2 });
  assert.deepEqual(o.pages.map((p) => [p.slug, p.owner, p.visits]), [['guide.html', 'alice', 2], ['inside.html', 'alice', 0]]);
  const urls = Object.fromEntries(o.attention.map((g) => [g.kind, g.items.map((i) => i.url)]));
  assert.ok(urls.unanswered.includes(`/review/guide.html?v=1#comment-${asked.id}`));
  assert.deepEqual(urls.unopened, ['/review/inside.html']); // sharing is its owner's
  assert.doesNotMatch(JSON.stringify(o), /secret|viewer|readers|own_visits|carol/);

  // Everyone allowed sees the same, and to anyone else the team doesn't exist.
  assert.deepEqual((await req('GET', '/api/stats/teams/docs', { token: alice }))[1], o);
  assert.deepEqual((await req('GET', '/api/stats/teams/docs', { token: admin }))[1], o);
  for (const path of ['/api/stats/teams/docs', '/stats/teams?team=docs']) {
    assert.equal((await req('GET', path, { token: carol }))[0], 404);
    assert.equal((await req('GET', path))[0], 401);
  }
  assert.equal((await req('GET', '/api/stats/teams/docs?days=0', { token: bob }))[0], 400);

  const [, html] = await req('GET', '/stats/teams', { token: bob }); // the first team
  assert.match(html, /href="\/review\/inside.html"/); // its own address doesn't open with a token
  assert.match(html, /Which &lt;b&gt;one/);
  assert.match((await req('GET', '/stats/teams', { token: carol }))[1], /You aren’t in a team yet/);

  // An admin picks from every team, those they aren't in included; a member only from their own.
  await req('POST', '/api/teams', { token: carol, body: JSON.stringify({ name: 'art' }) });
  const picks = async (token, query = '') => [...(await req('GET', `/stats/teams${query}`, { token }))[1].matchAll(/<option value="([^"]+)"( selected)?>([^<]+)/g)].map((m) => [m[1], !!m[2], m[3]]);
  assert.deepEqual(await picks(admin, '?team=docs'), [['art', false, 'art (not a member)'], ['docs', true, 'docs (not a member)']]);
  assert.deepEqual(await picks(bob), []); // one team, nothing to pick
  assert.equal((await req('GET', '/api/stats/teams/art', { token: admin }))[0], 200);

  await req('DELETE', '/api/teams/docs/members/bob', { token: bob });
  assert.equal((await req('GET', '/api/stats/teams/docs', { token: bob }))[0], 404);
});
