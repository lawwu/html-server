// `html-server import-sqlite`: a SQLite database moved into PostgreSQL, checked and whole,
// or not at all. Needs a PostgreSQL to import into (TEST_DATABASE_URL; see fixture.js).
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, afterEach, before, beforeEach, test } from 'node:test';
import { BATCH_BYTES, BATCH_ROWS, destinationState, importSqlite } from '../src/import-sqlite.js';
import { Store } from '../src/store.js';
import * as Y from 'yjs';
import { onPostgres, testDatabase } from './fixture.js';

const CLI = new URL('../src/cli.js', import.meta.url).pathname;
const live = onPostgres ? false : 'needs PostgreSQL (TEST_DATABASE_URL)';
const PNG = Buffer.from('89504e470d0a1a0a0000000d4948445200000001000000010806000000', 'hex');
const RAW = Buffer.from([0x3c, 0x70, 0x3e, 0xff, 0xfe, 0x00, 0x3c, 0x2f, 0x70, 0x3e]); // not UTF-8, with a NUL: bytes, kept as bytes
let dir, source, tokens, db, dest;

/** A SQLite database with one of everything an import must keep. */
function makeSource(file) {
  const s = new Store(file);
  const admin = s.createUser('admin', true), bob = s.createUser('bob');
  const [a, b] = [admin, bob].map((t) => s.userForToken(t).id);
  s.putVersion(a, 'plan.html', Buffer.from('<title>Trip plan</title><p>Lisbon in spring</p>'), { note: 'first' });
  const plan = s.maintenance.configure(a, 'plan.html', { purpose: 'Plan a trip', data_sources: ['Itinerary'],
    instructions: 'Update cities', validation_criteria: ['All stops included'], freshness_days: 7 });
  const checks = [{ passed: true, evidence: 'Both cities' }];
  const { proposal_id } = s.maintenance.propose(a, 'plan.html', { ...plan, checks,
    source: '<title>Trip plan</title><p>Lisbon and Porto in spring</p>', summary: 'second' });
  s.maintenance.decide(a, 'plan.html', { proposal_id, decision: 'approve' });
  s.putVersion(b, 'notes/Café.md', Buffer.from('---\ntags: [food]\naliases: [Coffee notes]\n---\n# Café\n\nSee [[plan]] and ![[pic.png]].\n'));
  s.putVersion(b, 'secret.html', Buffer.from('<p>private</p>'), { visibility: 'private' });
  s.setCollaborator(b, 'secret.html', 'admin', 'commenter');
  s.markReviewed(a, 'secret.html', 1);
  s.putVersion(a, 'raw.html', RAW, { title: 'Raw bytes' });
  const entry = Buffer.from('<p>moved</p>');
  s.putVersion(a, 'old-name.html', entry, { bundle: new Map([['index.html', entry], ['image.png', PNG]]) });
  s.movePages(a, [{ from: 'old-name.html', to: 'archive/new-name.html' }]);
  s.putAsset(b, 'pic.png', PNG);
  s.pin(s.userForToken(admin), 'plan.html', true);
  const travel = Buffer.from('---\nname: travel\ndescription: Plan a trip.\n---\n# Prepare an itinerary');
  s.putVersion(a, 'travel/SKILL.md', travel, { visibility: 'private' });
  const choice = { version: 1, base_version: 0, sha256: createHash('sha256').update(travel).digest('hex') };
  s.skills.select(a, 'travel/SKILL.md', choice);
  s.skills.promote(a, 'travel/SKILL.md', choice);
  s.runs.add(a, 'travel/SKILL.md', { version: 1, output_page: { name: 'plan.html', version: 2 },
    trace: { name: 'events.jsonl', content: '{"tool":"lookup"}' },
    outputs: [{ name: 'map.png', base64: PNG.toString('base64') }] });
  s.createTeam(s.userForToken(admin), 'trip');
  s.setTeamMember(s.userForToken(admin), 'trip', 'admin', 'maintainer');
  s.setTeamMember(s.userForToken(admin), 'trip', 'bob');
  s.setTeam(a, 'plan.html', 'trip'); // still public; its team's to edit
  const key = s.maintenanceToken(a).token;
  s.maintenance.propose(a, 'plan.html', { ...plan, base_version: 2, checks, source: '<p>Porto → Lisbon</p>', summary: 'Reverse the order' });
  s.setFolderTeam(s.userForToken(admin), 'trips', 'trip', { teamOnly: true });
  s.setEditing('open');
  s.setEmailDomains('example.org,example.net');
  s.setSiteCategories(s.userForToken(admin), [{ name: 'travel', description: 'Trip plans' }, { name: 'food', description: 'Restaurants' }]);
  const c = s.addComment(b, 'plan.html', 'Porto too?');
  s.addComment(a, 'plan.html', 'Yes', null, c.id);
  s.setPageData('plan.html', a, 'shared', 'agenda', ['Lisbon', 'Porto']);
  s.setPageData('plan.html', a, 'mine', 'packed', true);
  const note = s.find('notes/Café.md'), draft = new Y.Doc();
  draft.getText('source').insert(0, s.readVersion(note, 1).source.toString());
  s.createLiveDraft(note.id, Y.encodeStateAsUpdate(draft), 'draft-gen', 1);
  draft.getText('source').insert(0, 'Unsaved edits\n');
  s.saveLiveDraft(note.id, { state: Y.encodeStateAsUpdate(draft), gen: 'draft-gen', base: 1, unsaved: true, by: b });
  draft.destroy();
  s.setTrackPeople('on');
  s.setTrackSearches('on');
  s.recordSearch({ query: 'beach huts', empty: true });
  s.countView(s.find('plan.html'), 2, ['1.2.3.4', 'Mozilla/5.0'], 'url', b); // bob, signed in
  s.recordApiCall({ client: 'cli', name: 'put', method: 'PUT', route: '/api/artifacts/<slug>', status: 200, userId: a });
  s.rollUpApiCalls(Date.now() / 1000 + 10); // into the daily totals
  s.recordApiCall({ client: 'mcp', name: 'search', method: 'GET', route: '/api/search', status: 500, userId: b });
  s.close();
  return { admin, bob, key };
}

const fileSha = (f) => createHash('sha256').update(readFileSync(f)).digest('hex');
const rows = (s, sql) => s.all(sql).map((r) => ({ ...r }));

before(() => {
  dir = mkdtempSync(join(tmpdir(), 'html-server-import-'));
  source = join(dir, 'artifacts.db');
  tokens = makeSource(source);
});
after(() => rmSync(dir, { recursive: true, force: true }));
beforeEach(async () => {
  if (!onPostgres) return;
  db = await testDatabase(dir, 'dest');
  dest = db.open();
});
afterEach(async () => { if (onPostgres) await db.drop(); });

test('a preview checks both sides and imports nothing', { skip: live }, () => {
  dest.db.raw('DELETE FROM tags WHERE false'); // fires the access revision trigger without changing any content
  const before = fileSha(source);
  const r = importSqlite(source, dest);
  assert.deepEqual([r.applied, r.problems], [false, []]);
  assert.match(r.report[0], /^source: users 2, teams 1, team_members 2, folder_teams 1, artifacts 6, collaborators 1, page_addresses 1, moves 1, versions 7, skill_pins 1, skill_promotions 1, agent_runs 1, run_files 2, maintenance 1, maintenance_proposals 1, version_verifications 1, bundle_files 2, views 1, api_calls 1, api_calls_daily 1, api_calls_user_daily 1, search_queries_daily 1, comments 2, notifications 6, live_drafts 1, recent_views 0, user_pins 0, hearts 0, share_links 0, version_made 0, page_data 2, tags 1, aliases 1, assets 1, asset_grants 1, meta 6$/);
  assert.deepEqual(destinationState(dest), { content: {}, settings: [], telemetry: {} });
  assert.equal(fileSha(source), before); // the source is only ever read
});

test('--apply keeps everything: users and tokens, ids, addresses, history, bytes, comments, tags, usage, settings', { skip: live }, () => {
  const before = fileSha(source);
  const r = importSqlite(source, dest, { apply: true });
  assert.deepEqual([r.applied, r.problems], [true, []]);
  assert.match(r.report.join('\n'), /copied versions: 7 rows, sha256 [0-9a-f]{12}… checked/);
  assert.equal(fileSha(source), before);

  const src = new Store(source);
  try {
    for (const sql of ['SELECT id, slug, title, kind, owner_id, visibility, team_id, state, share_id, latest_version, pinned_at, name_key, created_at FROM artifacts ORDER BY id',
      'SELECT * FROM skill_pins', 'SELECT * FROM skill_promotions',
      'SELECT * FROM agent_runs', 'SELECT run_id, slot, name, size FROM run_files ORDER BY slot',
      'SELECT id, name, token_hash, is_admin FROM users ORDER BY id', 'SELECT path, artifact_id FROM page_addresses',
      'SELECT artifact_id, n, sha256, note, author_id FROM versions ORDER BY artifact_id, n', 'SELECT id, parent_id, body FROM comments ORDER BY id',
      "SELECT key, value FROM meta WHERE key IN ('visitor_secret', 'editing', 'email_domains', 'site_categories', 'track_people', 'track_searches') ORDER BY key",
      'SELECT day, query, searches, empty FROM search_queries_daily',
      'SELECT artifact_id, viewer_id FROM views', 'SELECT day, user_id, client, name, calls, errors FROM api_calls_user_daily',
      'SELECT artifact_id, name FROM asset_grants ORDER BY artifact_id, name',
      'SELECT id, name FROM teams ORDER BY id', 'SELECT team_id, user_id, role FROM team_members ORDER BY team_id, user_id',
      'SELECT path, team_id, team_only FROM folder_teams ORDER BY path']) {
      assert.deepEqual(rows(dest, sql), rows(src, sql), sql);
    }
    assert.deepEqual(dest.liveDraft(dest.find('notes/Café.md').id), src.liveDraft(src.find('notes/Café.md').id));
    assert.ok(dest.readVersion(dest.find('raw.html'), 1).source.equals(RAW)); // byte for byte
    assert.ok(Buffer.from(dest.asset('pic.png').data).equals(PNG));
    assert.ok(dest.canReadAsset(dest.asset('pic.png', { data: false }), null)); // its grant came too: a public note shows it
  } finally { src.close(); }

  const bob = dest.userForToken(tokens.bob);
  const admin = dest.userForMaintenanceToken(tokens.key);
  const plan = dest.maintenance.read(admin.id, 'plan.html');
  assert.equal(plan.freshness.status, 'fresh');
  assert.equal(dest.maintenance.pending(admin.id, 'plan.html', plan.pending.id).source.toString(), '<p>Porto → Lisbon</p>');
  assert.equal(dest.describe('plan.html', bob.id).can_edit, true); // through the team that came with it
  dest.setEditing('owner');
  assert.equal(dest.describe('plan.html', bob.id).can_edit, true);
  dest.setEditing('open');
  assert.equal(bob.name, 'bob'); // tokens still work
  assert.equal(dest.editing, 'open');
  assert.equal(dest.find('old-name.html').slug, 'archive/new-name.html'); // its old address still finds it
  assert.equal(dest.find('Coffee notes').slug, 'notes/Café.md'); // aliases
  assert.deepEqual(dest.backlinks(dest.find('plan.html'), null).map((p) => p.slug), ['notes/Café.md']); // links rebuilt
  assert.deepEqual(dest.list(null, { q: 'porto' }).map((p) => p.slug), ['plan.html']); // search rebuilt
  assert.equal(dest.list(bob.id, { q: 'private' }).length, 1); // still bob's private page
  const invited = dest.userForToken(tokens.admin).id;
  assert.equal(dest.skills.list(invited)[0].frontmatter.name, 'travel');
  assert.equal(dest.describe('travel/SKILL.md', invited).claude.promoted_version, 1);
  const [run] = dest.runs.list('travel/SKILL.md', invited, 1);
  assert.equal(run.output_page.version, 2);
  assert.deepEqual(Buffer.from(dest.runs.file(run.id, 1, invited).data), PNG);
  assert.equal(Buffer.from(dest.runs.file(run.id, 0, invited).data).toString(), '{"tool":"lookup"}');
  assert.deepEqual(dest.runs.list('plan.html', bob.id, 2), []);
  assert.equal(dest.describe('secret.html', invited).role, 'commenter');
  assert.equal(dest.describe('secret.html', invited).can_edit, false);
  assert.equal(dest.list(invited, { scope: 'shared' }).length, 1);
  assert.equal(dest.list(invited, { scope: 'review' }).length, 0);
  assert.equal(dest.list(null, { q: 'private' }).length, 0);
  assert.equal(dest.stats(null).totals.views, 1);
  assert.equal(dest.usage({ days: null }).totals.calls, 2); // a detailed call and a day's total
  // New rows get new ids, after the imported ones.
  const moved = dest.find('archive/new-name.html');
  assert.deepEqual(dest.bundleFile(moved.id, 1, dest.bundleKey(moved, 1, false), 'image.png', false), PNG);
  const fresh = dest.putVersion(bob.id, 'after.html', Buffer.from('<p>after</p>'));
  assert.ok(dest.find(fresh.slug).id > Math.max(...rows(dest, 'SELECT id FROM artifacts WHERE slug <> \'after.html\'').map((x) => x.id)));
  assert.doesNotThrow(() => dest.createUser('carol'));

  // A finished import can't be run again over its own result.
  const again = importSqlite(source, dest, { apply: true });
  assert.equal(again.applied, false);
  assert.match(again.problems.join('\n'), /already has content \(users 3, teams 1, team_members 2, folder_teams 1, artifacts 7/);
});

test('a previously unknown setting cannot be silently skipped', { skip: live }, () => {
  const file = join(dir, 'future.db');
  const s = new Store(file);
  s.setSetting('future_setting', 'sensitive-value');
  s.close();
  for (const apply of [false, true]) {
    const result = importSqlite(file, dest, { apply });
    assert.equal(result.applied, false);
    assert.match(result.problems.join(), /future_setting/);
    assert.doesNotMatch(JSON.stringify(result), /sensitive-value/);
  }
});

test('import verifies duplicate visits across batches and bounds binary reads independently of row count', { skip: live }, () => {
  const file = join(dir, 'batches.db'), s = new Store(file);
  const owner = s.userForToken(s.createUser('owner')).id;
  s.putVersion(owner, 'brief.html', RAW);
  const page = s.find('brief.html');
  const bytes = Buffer.alloc(BATCH_BYTES / 2, 7);
  const sha = createHash('sha256').update(bytes).digest('hex');
  s.tx(() => {
    for (let i = 0; i < 2 * BATCH_ROWS; i++) {
      s.run("INSERT INTO views (artifact_id, n, at, visitor, via) VALUES (?, 1, 1, 'same', 'url')", page.id);
    }
    for (let i = 0; i < 3; i++) {
      s.run("INSERT INTO assets (name, mime, data, sha256, size, owner_id, updated_at) VALUES (?, 'image/png', ?, ?, ?, ?, 1)",
        `plot-${i}.png`, bytes, sha, bytes.length, owner);
    }
  });
  s.close();
  const raw = dest.db.raw.bind(dest.db);
  let maxBytes = 0;
  dest.db.raw = (...args) => {
    const rows = raw(...args);
    if (rows[0]?.data) maxBytes = Math.max(maxBytes, rows.reduce((n, row) => n + row.data.length, 0));
    return rows;
  };
  const result = importSqlite(file, dest, { apply: true });
  assert.ok(result.applied, result.problems.join(', '));
  assert.equal(dest.one('SELECT COUNT(*) AS n FROM views').n, 2 * BATCH_ROWS);
  assert.ok(maxBytes > 0 && maxBytes <= BATCH_BYTES, `read ${maxBytes} bytes of assets in a single batch`);
});

test('never into a database already in use: content, settings, or (unless asked) usage records', { skip: live }, () => {
  for (const key of ['email_domains', 'site_categories', 'future_setting']) {
    dest.setSetting(key, key === 'email_domains' ? 'other.example' : '[]');
    for (const apply of [false, true]) {
      assert.match(importSqlite(source, dest, { apply }).problems.join('\n'), new RegExp(key));
    }
    dest.run('DELETE FROM meta WHERE key = ?', key);
  }
  dest.setEditing('owner');
  assert.match(importSqlite(source, dest, { apply: true }).problems.join('\n'), /already has settings of its own \(editing\)/);
  dest.run("DELETE FROM meta WHERE key = 'editing'");

  dest.recordApiCall({ client: 'browser', method: 'GET', route: '/api/search', status: 200 }); // someone tried the new server first
  const r = importSqlite(source, dest, { apply: true });
  assert.match(r.problems.join('\n'), /usage records from before the move \(api_calls 1\); add --replace-telemetry/);
  const ok = importSqlite(source, dest, { apply: true, replaceTelemetry: true });
  assert.equal(ok.applied, true);
  assert.match(ok.report.join('\n'), /usage records to replace: api_calls 1/);
  assert.equal(dest.one("SELECT COUNT(*) AS n FROM api_calls WHERE client = 'browser'").n, 0);

  const used = importSqlite(source, dest, { apply: true, replaceTelemetry: true });
  assert.match(used.problems.join('\n'), /already has content/);
});

test('addresses PostgreSQL can\'t take are refused before anything is copied: reserved, ambiguous, NUL', { skip: live }, () => {
  const bad = join(dir, 'bad.db');
  const s = new Store(bad);
  const u = s.userForToken(s.createUser('eve')).id;
  const admin = s.userForToken(s.createUser('boss', true));
  s.createTeam(admin, 'docs');
  for (const folder of ['Café', 'CAFÉ']) s.setFolderTeam(admin, folder, 'docs');

  for (const name of ['a.html', 'b.html', 'c.html', 'd.html']) s.putVersion(u, name, Buffer.from(`<p>${name}</p>`));
  // As older releases or other case rules allowed: written straight into the file.
  s.run("UPDATE artifacts SET slug = 'healthz' WHERE slug = 'a.html'");
  s.run('UPDATE artifacts SET slug = ? WHERE slug = ?', 'Café.html', 'b.html'); // composed é
  s.run('UPDATE artifacts SET slug = ? WHERE slug = ?', 'CAFÉ.html', 'c.html'); // decomposed, upper case
  s.run("UPDATE artifacts SET title = 'nul' || char(0) || 'here' WHERE slug = 'd.html'");
  s.close();
  const r = importSqlite(bad, dest, { apply: true });
  assert.equal(r.applied, false);
  const text = r.problems.join('\n');
  assert.match(text, /'healthz' takes the address of the server's \/healthz/);
  assert.match(text, /CAFÉ\.html \/ Café\.html: one name in PostgreSQL/);
  assert.match(text, /CAFÉ \/ Café: one team folder in PostgreSQL/);
  assert.match(text, /1 artifacts row\(s\) have a NUL character in title/);
  assert.deepEqual(destinationState(dest).content, {});
});

test('any failure while copying or checking rolls the whole import back', { skip: live }, () => {
  let checked = 0;
  const lying = () => { checked++; return { rows: -1, sha256: 'x' }; };
  assert.throws(() => importSqlite(source, dest, { apply: true, verify: lying }), /users didn't arrive as sent .* nothing was imported/);
  assert.equal(checked, 1);
  assert.deepEqual(destinationState(dest), { content: {}, settings: [], telemetry: {} });
  assert.equal(dest.one('SELECT COUNT(*) AS n FROM artifacts_fts').n, 0); // the rebuilt index went too
  assert.equal(importSqlite(source, dest, { apply: true }).applied, true); // and it can be run again, cleanly
});

/** The CLI; resolves { code, out, err }. */
function cli(args, env) {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [CLI, ...args], { env: { ...process.env, HTML_SERVER_HOME: join(dir, 'home'), DATABASE_URL: undefined, ...env } });
    let out = '', err = '';
    p.stdout.on('data', (d) => { out += d; });
    p.stderr.on('data', (d) => { err += d; });
    p.on('close', (code) => resolve({ code, out, err }));
  });
}

test('the command: needs DATABASE_URL, previews by default, imports with --apply, refuses to run twice', { skip: live }, async () => {
  const env = db.env;
  let r = await cli(['import-sqlite', source], { DATABASE_URL: '' });
  assert.match(r.err, /DATABASE_URL is set but empty/);
  r = await cli(['import-sqlite', source, '--apply', '--preview'], env);
  assert.match(r.err, /--apply and --preview: pick one/);
  r = await cli(['import-sqlite', join(dir, 'nope.db')], env);
  assert.match(r.err, /no SQLite database at/);
  r = await cli(['import-sqlite', source], env);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /^preview of importing .* into PostgreSQL /);
  assert.match(r.out, /preview only: nothing imported/);
  r = await cli(['import-sqlite', source, '--apply'], env);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /imported: start the server with this DATABASE_URL/);
  r = await cli(['import-sqlite', source, '--apply'], env);
  assert.equal(r.code, 1);
  assert.match(r.err, /already has content[\s\S]*error: nothing imported: 1 problem to fix first/);
  for (const out of [r.out, r.err]) assert.doesNotMatch(out, /search_path|ak_|token_hash/); // no credentials, no tokens
});
