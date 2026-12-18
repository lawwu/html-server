// A check belongs to an approved version and the instructions used to make it.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { makeServer } from '../src/server.js';
import { testDatabase } from './fixture.js';

const name = 'metrics/weekly.html';
const spec = {
  purpose: 'Decide on a rollout', data_sources: ['Internal metrics export'], freshness_days: 7,
  instructions: 'Update the chart and recommendation', validation_criteria: ['Totals match', 'All cohorts present'],
};
const update = {
  source: '<title>Weekly</title><p>Hydrangea</p>', summary: 'Added this week’s cohorts',
  checks: [{ passed: true, evidence: '217 rows matched' }, { passed: true, evidence: 'All four cohorts included' }],
};
const week = 7 * 86400;
let dir, db, store, owner, token;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'maintenance-'));
  db = await testDatabase(dir);
  store = db.open();
  token = store.createUser('owner');
  owner = store.userForToken(token).id;
  store.putVersion(owner, name, Buffer.from('<title>Weekly</title><p>Original</p>'));
});
afterEach(async () => {
  await store.close();
  await db.drop();
  rmSync(dir, { recursive: true, force: true });
});

const setup = (slug = name) => store.maintenance.configure(owner, slug, spec);
const propose = (plan, changes) => store.maintenance.propose(owner, plan.name, { ...plan, ...update, ...changes });
const decide = ({ name, proposal_id }, decision = 'approve') => store.maintenance.decide(owner, name, { proposal_id, decision });
const live = () => store.describe(name, null);

test('only the approved revision reaches versions, search, comments, events and reader metadata', async (t) => {
  const clock = t.mock.method(Date, 'now', () => 1_800_000_000_000);
  assert.equal(live().freshness, undefined);
  assert.deepEqual(store.maintenance.stale(owner).pages, []);
  const plan = setup();
  const original = live();
  assert.equal(original.freshness.status, 'unverified');
  assert.equal(original.freshness.verified_at, null);
  store.addComment(owner, name, 'Check sample size');
  const events = [];
  store.notify = (batch) => events.push(...batch);
  const first = propose(plan);
  assert.equal(store.maintenance.stale(owner).pages[0].pending, true);
  assert.equal(live().latest_version, 1);
  assert.deepEqual(live().versions, original.versions);
  assert.deepEqual(store.list(null, { q: 'hydrangea' }), []);
  assert.throws(() => propose(plan), { status: 409 });
  assert.throws(() => store.maintenance.configure(owner, name, { ...spec, freshness_days: 3 }, plan.spec_revision), { status: 409 });
  assert.equal(decide(first, 'reject').status, 'rejected');
  const second = propose(plan);
  assert.throws(() => decide(first), { status: 409 });
  assert.throws(() => decide(first, 'reject'), { status: 409 });
  await Promise.resolve();
  assert.deepEqual(events, []);
  const { pending } = store.maintenance.read(owner, name);
  assert.deepEqual(pending.checks, update.checks);
  assert.equal(pending.id, second.proposal_id);
  // Waiting for review cannot extend the life of a check.
  clock.mock.mockImplementation(() => (pending.submitted_at + 600) * 1000);
  const approved = decide(second);
  assert.equal(approved.latest_version, 2);
  assert.throws(() => decide(second), { status: 409 });
  await Promise.resolve();
  assert.deepEqual(events.map((e) => [e.type, e.version]), [['page.published', 2]]);
  assert.equal(store.version(store.find(name)).toString(), update.source);
  assert.equal(store.list(null, { q: 'hydrangea' })[0].slug, name);
  assert.deepEqual(live().versions[0], original.versions[0]);
  assert.equal(live().versions[1].note, update.summary);
  assert.equal(live().versions[1].verified_at, pending.submitted_at);
  assert.equal(live().versions[1].author, 'owner');
  assert.equal(store.one('SELECT n FROM comments').n, 1);
  assert.deepEqual(live().freshness, { status: 'fresh', stale: false, freshness_days: 7,
    verified_at: pending.submitted_at, verified_version: 2, due_at: pending.submitted_at + week, change_summary: update.summary });
  assert.equal(store.maintenance.status(store.find(name), 1).verified_at, null);
  assert.equal(store.maintenance.stale(owner).pages.length, 0);
  clock.mock.mockImplementation(() => (pending.submitted_at + week) * 1000 - 1);
  assert.equal(live().freshness.stale, false);
  clock.mock.mockImplementation(() => (pending.submitted_at + week) * 1000);
  assert.equal(live().freshness.status, 'overdue');
  assert.equal(store.maintenance.stale(owner).pages[0].due_at, pending.submitted_at + week);
});

test('plans and evidence are bounded data, with optimistic checks for both the plan and the page', () => {
  const m = store.maintenance;
  for (const change of [{ purpose: '  ' }, { data_sources: [] }, { instructions: {} }, { validation_criteria: [''] },
    { freshness_days: 0 }, { freshness_days: 1.2 }, { freshness_days: 3651 }, { command: 'no commands' }]) {
    assert.throws(() => m.configure(owner, name, { ...spec, ...change }), { status: 400 });
  }
  const plan = setup();
  assert.throws(() => setup(), { status: 409 });
  assert.equal(m.configure(owner, name, spec, plan.spec_revision).spec_revision, plan.spec_revision);
  for (const bad of [{ source: '' }, { summary: '\0' }, { checks: [] }, { checks: [update.checks[0]] },
    { checks: [update.checks[0], { passed: false, evidence: 'Not all present' }] },
    { checks: [update.checks[0], { passed: true, evidence: '' }] }, { base_version: '1' }, { spec_revision: null }]) {
    assert.throws(() => propose(plan, bad), { status: 400 });
  }
  assert.equal(m.read(owner, name).pending, null);
  decide(propose(plan));
  const changed = m.configure(owner, name, { ...spec, freshness_days: 10 }, plan.spec_revision);
  assert.equal(changed.freshness.status, 'unverified');
  assert.equal(changed.freshness.verified_version, 2);
  assert.equal(changed.freshness.due_at, null);
  assert.throws(() => propose(changed, { spec_revision: plan.spec_revision }), { status: 409 });
  assert.throws(() => propose(changed, { base_version: 1 }), { status: 409 });
  assert.throws(() => m.configure(owner, name, null, plan.spec_revision), { status: 409 });
  const obsolete = propose(changed);
  m.configure(owner, name, null, changed.spec_revision);
  assert.equal(live().freshness, undefined);
  assert.ok(live().versions[1].verified_at);
  const replacement = setup();
  assert.equal(replacement.pending, null);
  assert.throws(() => decide(obsolete), { status: 409 });
  assert.throws(() => propose(changed), { status: 409 });
});

test('a bundle edit supersedes a pending proposal only after successful publication', async (t) => {
  const request = await client(t), entry = Buffer.from('<title>Weekly</title>');
  store.putVersion(owner, name, entry, { bundle: new Map([['index.html', entry], ['chart.js', Buffer.from('42')]]) });
  decide(propose(setup()));
  const pending = propose(store.maintenance.read(owner, name));
  const change = (options) => request(token, '/api/bundles/' + name, 'PATCH', {
    base_version: 3, changes: [{ op: 'edit', path: 'chart.js', old_text: '42', new_text: '46' }], ...options,
  });
  assert.equal((await change({ dry_run: true })).body.dry_run, true);
  assert.equal((await change({ made: { unknown: 'invalid' } })).status, 400);
  assert.equal(store.maintenance.read(owner, name).pending.id, pending.proposal_id);
  assert.equal(live().freshness.status, 'fresh');
  assert.equal((await change()).body.version, 4);
  assert.throws(() => decide(pending), { status: 409 });
  assert.equal(store.maintenance.read(owner, name).pending, null);
  assert.equal(live().freshness.status, 'unverified');
  assert.equal(live().freshness.verified_version, 3);
  assert.equal(live().versions[3].verified_at, undefined);
  assert.equal(store.readBundleFile(name, owner, { path: 'chart.js' }).text, '46');
});

test('intervening uploads and restores supersede proposals without inheriting verification', () => {
  decide(propose(setup()));
  const plan = store.maintenance.read(owner, name);
  const obsolete = propose(plan);
  store.putVersion(owner, name, Buffer.from('Manual change'));
  assert.throws(() => decide(obsolete), { status: 409 });
  assert.equal(store.maintenance.read(owner, name).pending, null);
  assert.equal(live().freshness.status, 'unverified');
  assert.equal(live().freshness.verified_version, 2);
  assert.equal(store.maintenance.stale(owner).pages[0].pending, false);
  assert.equal(store.maintenance.stale(owner).pages[0].verified_at, live().freshness.verified_at);
  assert.equal(store.maintenance.stale(owner).pages[0].verified_version, 2);
  assert.throws(() => propose(plan), { status: 409 });
  const next = propose(store.maintenance.read(owner, name));
  store.restoreVersion(owner, name, 2);
  assert.throws(() => decide(next), { status: 409 });
  assert.equal(live().freshness.status, 'unverified');
  assert.equal(live().versions[3].verified_at, undefined);
  assert.equal(store.duplicate(owner, name, 'copy.html').freshness, undefined);
});

test('expired evidence or a changed audience prevents approval but permits rejection', (t) => {
  const plan = setup();
  const p = propose(plan);
  const submitted = store.maintenance.read(owner, name).pending.submitted_at;
  t.mock.method(Date, 'now', () => (submitted + week) * 1000);
  assert.throws(() => decide(p), /expired/);
  assert.match(store.maintenance.read(owner, name).pending.blocked, /expired/);
  assert.equal(live().latest_version, 1);
  decide(p, 'reject');
  store.setVisibility(owner, name, 'private');
  const changed = propose(plan);
  store.setVisibility(owner, name, 'public');
  assert.throws(() => decide(changed), /audience changed/);
  assert.equal(live().latest_version, 1);
  decide(changed, 'reject');
  assert.equal(store.maintenance.read(owner, name).pending, null);
});

test('moves, restarts, trash, restoration and purging follow the artifact, not its name', async () => {
  const key = store.maintenanceToken(owner).token;
  const p = propose(setup());
  const moved = 'reports/Café.html';
  store.movePages(owner, [{ from: name, to: moved }]);
  await store.close();
  store = db.open();
  assert.equal(store.userForMaintenanceToken(key).id, owner);
  assert.throws(() => decide(p), { status: 409 });
  assert.match(store.maintenance.stale(owner).pages[0].review_url, /^\/review\/reports\/Caf%C3%A9\.html\?proposal=/);
  assert.equal(store.maintenance.read(owner, moved).pending.id, p.proposal_id);
  store.apply(owner, moved, 'trash');
  assert.deepEqual(store.maintenance.stale(owner).pages, []);
  assert.throws(() => store.maintenance.read(owner, moved), { status: 404 });
  assert.throws(() => decide({ ...p, name: moved }), { status: 404 });
  store.apply(owner, moved, 'restore');
  assert.equal(decide({ ...p, name: moved }).latest_version, 2);
  assert.equal(store.versionBase(store.find(moved), 2), name);
  propose(store.maintenance.read(owner, moved));
  store.apply(owner, moved, 'trash');
  store.apply(owner, moved, 'purge');
  for (const table of ['maintenance', 'maintenance_proposals', 'version_verifications']) {
    assert.equal(store.one('SELECT COUNT(*) AS n FROM ' + table).n, 0);
  }
});

test('discovery pages after filtering and reports pending work even while the live page is stale', () => {
  const plan = setup();
  decide(propose(plan));
  for (const slug of ['a.md', 'b.md', 'c.md']) {
    store.putVersion(owner, slug, Buffer.from('# Metrics'));
    setup(slug);
  }
  store.apply(owner, 'b.md', 'trash');
  const m = store.maintenance;
  const p = propose(m.read(owner, 'c.md'), { source: '# New metrics' });
  const first = m.stale(owner, 1);
  assert.equal(first.next_offset, 1);
  assert.deepEqual(first.pages.map((v) => v.name), ['a.md']);
  const last = m.stale(owner, 1, first.next_offset);
  assert.equal(last.next_offset, null);
  assert.equal(last.pages[0].review_url, p.review_url);
  assert.throws(() => m.stale(owner, 201), { status: 400 });
  assert.throws(() => m.stale(owner, 10, -1), { status: 400 });
});

test('approval preserves bundle files and cannot introduce a grant to an unrelated private asset', () => {
  const entry = Buffer.from('<title>A bundled report</title>');
  const files = new Map([['index.html', entry], ['main.css', Buffer.from('body{}')]]);
  store.putVersion(owner, name, entry, { bundle: files });
  const plan = setup();
  decide(propose(plan));
  const a = store.find(name);
  assert.equal(store.bundleFile(a.id, 3, store.bundleKey(a, 3, false), 'main.css', false).toString(), 'body{}');
  store.putAsset(owner, 'unlisted.png', Buffer.from('private data'));
  store.putVersion(owner, 'chart.md', Buffer.from('# Chart'));
  const p = propose(setup('chart.md'), { source: '# Chart\n\n![[unlisted.png]]' });
  assert.throws(() => decide(p), /private asset/);
  assert.equal(store.find('chart.md').latest_version, 1);
  assert.equal(store.maintenance.read(owner, 'chart.md').pending.id, p.proposal_id);
});

async function client(t) {
  const server = makeServer(store);
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  t.after(() => new Promise((ok) => server.close(ok)));
  return async (auth, path, method = 'GET', data) => {
    const headers = auth ? { Authorization: 'Bearer ' + auth } : {};
    const r = await fetch('http://127.0.0.1:' + server.address().port + path, { method, headers, body: JSON.stringify(data) });
    const body = r.headers.get('content-type')?.includes('json') ? await r.json() : await r.text();
    return { status: r.status, body, cache: r.headers.get('cache-control') };
  };
}

test('an agent key reads only opted-in pages and can neither grant itself access nor publish', async (t) => {
  const request = await client(t);
  const api = '/api/maintenance', key = api + '/token', plan = api + '/pages/' + name;
  const admin = store.createUser('admin', true);
  const claims = store.createUser('claims', false, { claimsOnly: true });
  store.setVisibility(owner, name, 'private');
  store.putVersion(owner, 'secrets.md', Buffer.from('# Secrets'), { visibility: 'private' });
  const other = store.userForToken(admin).id;
  store.putVersion(other, 'other.html', Buffer.from('Other owner'));
  store.maintenance.configure(other, 'other.html', spec);
  assert.equal((await request(null, api)).status, 401);
  assert.equal((await request(claims, key, 'POST')).status, 403);
  assert.equal((await request(token, plan, 'PUT', { spec })).status, 200);
  const { body: { token: agent }, cache } = await request(token, key, 'POST');
  assert.match(agent, /^hm_/);
  assert.match(cache, /no-store/);
  assert.equal(store.userForToken(agent), undefined);
  assert.notEqual(store.userForToken(token).maintenance_hash, agent);
  assert.deepEqual((await request(agent, api)).body.pages.map((p) => p.name), [name]);
  for (const slug of ['secrets', 'secrets.md', 'weekly', 'other.html', 'missing.html']) {
    const r = await request(agent, api + '/pages/' + slug + '?source=1');
    assert.equal(r.status, 404);
    assert.equal(r.body.error, 'no such maintained page');
  }
  assert.equal((await request(admin, plan)).status, 404);
  const { body: current } = await request(agent, plan + '?source=1');
  assert.deepEqual(current.spec, spec);
  assert.match(current.source, /Original/);
  const { base_version, spec_revision } = current;
  const submit = () => request(agent, api + '/proposals/' + name, 'POST', { base_version, spec_revision, ...update });
  const race = await Promise.all([submit(), submit()]);
  assert.deepEqual(race.map((r) => r.status).sort(), [201, 409]);
  const { proposal_id } = race.find((r) => r.status === 201).body;
  const decision = { proposal_id, decision: 'approve' };
  for (const [path, method, body] of [
    ['/api/me'], ['/api/artifacts/' + name], ['/api/artifacts/' + name, 'PUT', 'publish'],
    ['/api/bundles/' + name], ['/api/bundles/' + name + '?path=index.html'], ['/api/feedback/' + name],
    ['/api/bundles/' + name, 'PATCH', { base_version, changes: [{ op: 'add', path: 'extra.js', text: 'x' }] }],
    [plan, 'PUT', { spec, spec_revision }], [plan + '?revision=' + spec_revision, 'DELETE'],
    [key, 'POST'], [key, 'DELETE'], [api + '/decisions/' + name, 'POST', decision],
    [api + '/preview/' + name + '?proposal=' + proposal_id],
  ]) assert.equal((await request(agent, path, method, body)).status, 401, path);
  assert.equal((await request(admin, api + '/decisions/' + name, 'POST', decision)).status, 404);
  assert.equal(store.find(name).latest_version, 1);
  const next = (await request(token, key, 'POST')).body.token;
  assert.equal((await request(agent, api)).status, 401);
  assert.equal((await request(next, api)).status, 200);
  await request(token, key, 'DELETE');
  assert.equal((await request(next, api)).status, 401);
  const last = (await request(token, key, 'POST')).body.token;
  store.resetToken('owner');
  assert.equal((await request(last, api)).status, 401);
});

test('readers see freshness and approved notes, never instructions, evidence or a proposal preview', async (t) => {
  const request = await client(t);
  const admin = store.createUser('admin', true);
  const plan = setup();
  const p = propose(plan, { summary: 'New <b>cohorts</b> & totals' });
  const q = '?proposal=' + p.proposal_id;
  const preview = '/api/maintenance/preview/' + name + q;
  const diff = '/review/' + name + '/changes' + q;
  const share = store.describe(name, owner).share_url;
  for (const path of [preview, diff, diff + '&of=source']) {
    for (const viewer of [admin, null]) assert.ok([401, 404].includes((await request(viewer, path)).status), path);
    const out = await request(token, path);
    assert.equal(out.status, 200);
    assert.match(out.cache, /no-store/);
    assert.match(JSON.stringify(out.body), /Hydrangea/);
  }
  const sourceDiff = await request(token, diff + '&of=source&back=1');
  assert.match(sourceDiff.body, /v1 → Proposed update/);
  assert.doesNotMatch(sourceDiff.body, /Compare visually|vundefined/);
  for (const extra of ['&of=visual', '&of=files', '&file=index.html']) {
    // Only published versions can participate in interactive or bundled comparisons.
    assert.equal((await request(token, diff + extra)).status, 400);
    assert.equal((await request(null, diff + extra)).status, 404);
  }
  const urls = [share, '/pages/' + name + '?bar=1', '/pages/' + name + '?frame=1', '/history/' + name, '/api/artifacts/' + name];
  for (const path of urls) {
    const r = await request(null, path);
    assert.equal(r.status, 200);
    assert.match(JSON.stringify(r.body), /unverified|Needs verification/);
    assert.doesNotMatch(JSON.stringify(r.body), /cohorts|Hydrangea|217 rows|Internal metrics|spec_revision|proposal_id/);
  }
  const approved = await request(token, '/api/maintenance/decisions/' + name, 'POST', {
    proposal_id: p.proposal_id, decision: 'approve', source: 'Substituted', verified_at: 1,
  });
  assert.equal(approved.status, 200);
  assert.equal(approved.body.latest_version, 2);
  assert.notEqual(approved.body.freshness.verified_at, 1);
  assert.match((await request(null, '/history/' + name)).body, /owner approved a maintenance proposal for v2/);
  assert.equal(store.version(store.find(name)).toString(), update.source);
  for (const path of urls.slice(0, -1)) {
    const r = await request(null, path);
    assert.match(r.body, /Up to date/);
    assert.match(r.body, /cohorts/);
    assert.doesNotMatch(r.body, /<b>cohorts|217 rows|Internal metrics/);
  }
  const prior = (await request(null, '/pages/' + name + '?bar=1&v=1')).body;
  assert.match(prior, /Past version/);
  assert.doesNotMatch(prior, /cohorts|Up to date/);
  for (const query of ['?raw=1', '?embed=external', '?preview=1']) {
    assert.doesNotMatch((await request(null, '/pages/' + name + query)).body, /data-freshness|Up to date/);
  }
  assert.equal((await request(token, preview)).status, 409);
});

test('notes and notebooks preview the submitted source and show verification only after approval', async (t) => {
  const request = await client(t);
  const notebook = (text) => JSON.stringify({ nbformat: 4, cells: [{ cell_type: 'markdown', source: [text] },
    { cell_type: 'code', source: ['raise Exception()'], outputs: [{ output_type: 'stream', text: ['Saved result'] }] }] });
  for (const [slug, format, doc] of [['weekly.md', 'markdown', (text) => text], ['weekly.ipynb', 'notebook', notebook]]) {
    store.putVersion(owner, slug, Buffer.from(doc('# Earlier report')));
    const plan = setup(slug);
    const current = store.maintenance.read(owner, slug, true);
    assert.equal(current.format, format);
    assert.equal(current.source, doc('# Earlier report'));
    if (format === 'notebook') {
      for (const source of ['bad JSON', '{}', '{"cells":[null]}']) assert.throws(() => propose(plan, { source }), { status: 400 });
    }
    const p = propose(plan, { source: doc('# Revised report') });
    const preview = await request(token, '/api/maintenance/preview/' + slug + '?proposal=' + p.proposal_id);
    assert.equal(preview.status, 200);
    assert.match(preview.body.html, /Revised report/);
    assert.doesNotMatch(preview.body.html, /Earlier report|Up to date/);
    if (format === 'notebook') assert.match(preview.body.html, /Saved result/);
    const before = (await request(null, '/pages/' + slug)).body;
    assert.match(before, /Earlier report/);
    assert.match(before, /Needs verification/);
    decide(p);
    const after = (await request(null, '/pages/' + slug)).body;
    assert.match(after, /Revised report/);
    assert.match(after, /Up to date/);
    assert.match(after, /Added this week’s cohorts/);
  }
});

test('team editors can edit the live team page but cannot access maintenance instructions or approve a draft', () => {
  const admin = store.userForToken(store.createUser('admin', true));
  const editor = store.userForToken(store.createUser('editor'));
  store.createTeam(admin, 'metrics');
  store.setTeamMember(admin, 'metrics', 'owner');
  store.setTeamMember(admin, 'metrics', 'editor');
  store.setAccess(owner, name, { team: 'metrics', visibility: 'team' });
  const plan = setup(), p = propose(plan);
  const viewer = store.describe(name, editor.id);
  assert.equal(viewer.can_edit, true);
  assert.equal(viewer.pending_review_url, undefined);
  assert.deepEqual(store.maintenance.stale(editor.id).pages, []);
  assert.throws(() => store.maintenance.read(editor.id, name), { status: 404 });
  assert.throws(() => store.maintenance.configure(editor.id, name, spec), { status: 403 });
  assert.throws(() => store.maintenance.propose(editor.id, name, { ...plan, ...update }), { status: 404 });
  assert.throws(() => store.maintenance.decide(editor.id, name, { ...p, decision: 'approve' }), { status: 404 });
  const result = decide(p);
  assert.equal(result.team, 'metrics');
  assert.equal(result.visibility, 'team');
  assert.equal(store.describe(name, editor.id).freshness.status, 'fresh');
});
