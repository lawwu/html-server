// The CLI, run as a real separate process against a real server, the way a person
// (or an agent) uses it. HTML_SERVER_HOME points at a temp folder, so the user's
// own ~/.html-server is never touched.
import { fromContent } from '../public/sheet-book.js';
import { writeXlsx } from '../public/sheet-xlsx.js';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { createServer as httpServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { after, before, test } from 'node:test';
import { createServer } from 'node:net';
import { defaultAdminName } from '../src/cli.js';
import { makeServer } from '../src/server.js';
import { Store } from '../src/store.js';
import { onPostgres, sqliteOnly, testDatabase } from './fixture.js';

const CLI = new URL('../src/cli.js', import.meta.url).pathname;
// Git as if freshly installed: the developer's global and system config (a core.hooksPath,
// commit signing, an init template) neither runs in the test repos nor receives their hooks.
const GIT_ENV = { GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
let dir, home, db, server, url, store, serverDb, homeDb;

/**
 * Run the CLI; resolves { code, out, err }. Asynchronous on purpose: the server
 * under test runs in this process, so a blocking spawnSync would deadlock it.
 */
function cli(args, env = {}, { timeout, encoding = 'utf8' } = {}) {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [CLI, ...args], {
      timeout,
      env: { ...process.env, ...GIT_ENV, ...homeDb.env, HTML_SERVER_HOME: home, HTML_SERVER_URL: url, HTML_SERVER_TOKEN: '', ...env },
    });
    const chunks = [];
    let err = '';
    p.stdout.on('data', (d) => { chunks.push(d); });
    p.stderr.on('data', (d) => { err += d; });
    p.on('close', (code) => {
      const bytes = Buffer.concat(chunks);
      resolve({ code, out: encoding === null ? bytes : bytes.toString(encoding), err });
    });
  });
}

before(async () => {
  dir = mkdtempSync(join(tmpdir(), 'html-server-cli-'));
  home = join(dir, 'home');
  db = join(home, 'artifacts.db');
  serverDb = await testDatabase(dir, 'server'); // the running server's
  homeDb = await testDatabase(home, 'artifacts'); // what the CLI's server commands open: on SQLite, HTML_SERVER_HOME/artifacts.db
  server = makeServer(store = serverDb.open());
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  url = `http://127.0.0.1:${server.address().port}`;
});
after(async () => {
  await new Promise((r) => server.close(r));
  await store.close();
  await serverDb.drop();
  await homeDb.drop();
  rmSync(dir, { recursive: true, force: true });
});

test('server commands default to the home folder and keep the token private', async () => {
  const r = (await cli(['config'])); // no --db: opens HTML_SERVER_HOME/artifacts.db (or DATABASE_URL)
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /usernames: name/);
  if (!onPostgres) {
    assert.ok(existsSync(db));
    assert.equal(statSync(home).mode & 0o777, 0o700);
  }

  const made = (await cli(['create-user', 'alice', '--admin', '--save']));
  assert.equal(made.code, 0, made.err);
  const saved = JSON.parse(readFileSync(join(home, 'credentials.json'), 'utf8'));
  assert.deepEqual(saved, { url: 'http://127.0.0.1:8765', token: made.out.trim() });
  assert.equal(statSync(join(home, 'credentials.json')).mode & 0o777, 0o600);
});

test('client commands: put, ls, find, diff, restore, views, rm, whoami', async () => {
  const token = store.createUser('bob'); // a user on the running server
  const env = { HTML_SERVER_TOKEN: token };
  const page = join(dir, 'notes.html');
  writeFileSync(page, '<title>Notes</title><p>first draft</p>');

  let r = (await cli(['put', page, 'café ✓ first', '--private'], env)); // non-ASCII note
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /published v1: .*\/notes\.html/);
  assert.match(r.out, /share link: +http.*\/v\//);
  writeFileSync(page, '<title>Notes</title><p>second draft</p>');
  assert.match((await cli(['put', page, 'second'], env)).out, /published v2/);
  assert.equal(store.describe('notes.html', store.userForToken(token).id).versions[0].note, 'café ✓ first');

  assert.match((await cli(['ls'], env)).out, /notes\.html +v2 .*\[private\]/);

  // How a version was made: said with put, or afterwards with made, which also shows it.
  assert.match((await cli(['made', 'notes.html'], env)).out, /nobody has said how notes\.html was made/);
  r = await cli(['made', 'notes.html', '--prompt', 'Notes for the week', '--model', 'Claude Opus 4.5', '--tool', 'Claude Code', '--skill', 'dataviz', '--skill', 'docs'], env);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /model:  Claude Opus 4\.5\ntool:   Claude Code\nskills: dataviz, docs\nprompt:\nNotes for the week/);
  assert.match((await cli(['made', 'notes.html'], env)).out, /skills: dataviz, docs/);
  const made = join(dir, 'made.html');
  writeFileSync(made, '<title>Made</title><p>x</p>');
  assert.match((await cli(['put', made, '--model', 'Claude Haiku 4.5'], env)).out, /made: +recorded how this version was made/);
  assert.deepEqual(store.describe('made.html', store.userForToken(token).id).made, { model: 'Claude Haiku 4.5' });

  const first = join(dir, 'first.html');
  writeFileSync(first, Buffer.from([60, 112, 62, 255, 0, 97]));
  const userId = store.userForToken(token).id;
  const afterWrite = (req, res) => {
    if (req.method === 'PUT' && req.url === '/api/publish/first.html?summary=1') {
      res.once('finish', () => store.putVersion(userId, 'first.html', Buffer.from('second publisher')));
    }
  };
  server.prependListener('request', afterWrite);
  try {
    const result = await cli(['put', first, '--prompt', 'first publisher'], env);
    assert.equal(result.code, 0, result.err);
  } finally { server.off('request', afterWrite); }
  assert.deepEqual(store.describe('first.html', userId).versions.map((v) => v.made?.prompt), ['first publisher', undefined]);
  assert.deepEqual(store.readVersion(store.find('first.html'), 1).source, readFileSync(first));

  // The site's categories: an admin keeps the list; anyone puts their own page in one.
  assert.match((await cli(['categories'], env)).out, /no categories listed/);
  assert.match((await cli(['categories', 'add', 'reports', 'Figures and findings.'], env)).err, /admin only/);
  const boss = { HTML_SERVER_TOKEN: store.createUser('cat-boss', true) };
  assert.match((await cli(['categories', 'add', 'Reports', 'Figures', 'and findings.'], boss)).out, /^reports +0  Figures and findings\.$/m);
  await cli(['categories', 'add', 'guides', 'How to do something.'], boss);
  const failed = await cli(['put', made, '--category', 'unknown', '--prompt', 'wrong'], env);
  assert.notEqual(failed.code, 0);
  assert.doesNotMatch(failed.out, /published/);
  assert.equal(store.find('made.html').latest_version, 1);
  assert.match((await cli(['put', made, '--category', 'reports'], env)).out, /category: +reports/);
  assert.match((await cli(['categories', 'set', 'made.html', 'guides'], env)).out, /^made\.html: guides$/m);
  assert.match((await cli(['categories'], env)).out, /^reports +0  Figures and findings\.\nguides +1  How to do something\.$/m);
  assert.match((await cli(['categories', 'set', 'made.html', 'memes'], env)).err, /isn't one of this site's categories/);
  assert.match((await cli(['categories', 'set', 'made.html'], env)).out, /^made\.html: \(no category\)$/m);
  await cli(['categories', 'rm', 'reports'], boss);
  assert.match((await cli(['categories', 'rm', 'guides'], boss)).out, /no categories listed/);
  assert.doesNotMatch((await cli(['ls'])).out, /notes\.html/); // private: not listed anonymously
  assert.match((await cli(['find', 'secnd'], env)).out, /notes\.html/); // typo-tolerant
  assert.match((await cli(['diff', 'notes.html'], env)).out, /-first draft\n\+second draft/);
  assert.match((await cli(['restore', 'notes.html', '1'], env)).out, /v3 is now a copy of v1/);
  assert.match((await cli(['views', 'notes.html'], env)).out, /"views": 0/);
  assert.match((await cli(['whoami'], env)).out, /^bob on http/);
  assert.match((await cli(['put', page, 'x', '--name', 'other.html'], env)).out, /\/other\.html/);
  assert.match((await cli(['rm', 'notes.html'], env)).out, /notes\.html → trashed/);
  assert.match((await cli(['rm', 'notes.html', '--purge'], env)).out, /notes\.html → purged/);
});

test('page types: types, new, content get and content put', async () => {
  const env = { HTML_SERVER_TOKEN: store.createUser('presenter') };
  let r = await cli(['types'], env);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /^dashboard\s+A dashboard:[^]*\nslides\s+A slide deck:/);
  r = await cli(['types', 'slides'], env); // an example, ready to save and change
  const example = JSON.parse(r.out);
  assert.equal(example.title, 'Churn model v3');
  assert.equal(JSON.parse((await cli(['types', 'slides', '--json'], env)).out).schema.required.includes('slides'), true);
  assert.match((await cli(['types', 'poster'], env)).err, /no page type is named 'poster'; there are: dashboard, sheet, slides/);
  const file = join(dir, 'deck.json');
  writeFileSync(file, JSON.stringify(example));
  r = await cli(['new', 'slides', 'talks/churn.html', file, 'first cut', '--private'], env);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /\/talks\/churn\.html \(slides, v1\)\nshare link: \S+\/v\//);
  assert.deepEqual(JSON.parse((await cli(['content', 'get', 'talks/churn.html'], env)).out), example);
  writeFileSync(file, JSON.stringify({ ...example, title: 'Churn model v3.1' }));
  r = await cli(['content', 'put', 'talks/churn.html', file, 'retitle', '--base', '1'], env);
  assert.match(r.out, /\(slides, v2\)/, r.err);
  assert.equal(store.find('talks/churn.html').title, 'Churn model v3.1');
  assert.match((await cli(['content', 'put', 'talks/churn.html', file, '--base', '1'], env)).err, /is at v2 now/);
  assert.equal(JSON.parse((await cli(['content', 'get', 'talks/churn.html', '--json'], env)).out).version, 2);
  const xlsx = join(dir, 'Team costs.xlsx');
  writeFileSync(xlsx, await writeXlsx(fromContent({ title: 'x', sheets: [{ name: 'Items', cells: { A1: 2, A2: '=A1*21' } }] })));
  r = await cli(['new', 'sheet', 'costs.html', xlsx, '--private'], env);
  assert.match(r.out, /\/costs\.html \(sheet, v1\)/, r.err);
  assert.deepEqual(JSON.parse((await cli(['content', 'get', 'costs.html'], env)).out), { title: 'Team costs', sheets: [{ name: 'Items', cells: { A1: 2, A2: '=A1*21' } }] });
  r = await cli(['new', 'slides', 'talks/churn.html', file], env);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /was there already: this is its v3/);
  assert.equal(store.find('talks/churn.html').visibility, 'private');
  writeFileSync(file, '{ not json');
  assert.match((await cli(['new', 'slides', 'talks/broken.html', file], env)).err, /is not JSON/);
});

test('new trace requires a fresh name and never inherits team visibility by accident', async () => {
  const token = store.createUser('trace-owner', true);
  const who = store.userForToken(token), env = { HTML_SERVER_TOKEN: token };
  store.createTeam(who, 'trace-readers');
  store.setTeamMember(who, 'trace-readers', 'trace-owner');
  store.setFolderTeam(who, 'cli-traces', 'trace-readers', { teamOnly: true });
  const path = join(dir, 'sample.jsonl');
  writeFileSync(path, JSON.stringify({ type: 'user', timestamp: '2026-01-01T00:00:00Z', message: { role: 'user', content: 'A sample' } }) + '\n');
  const publish = (file, ...options) => cli(['new', 'trace', 'cli-traces/' + file + '.html', '--from', path, ...options], env);
  const result = await publish('example');
  assert.equal(result.code, 0, result.err);
  assert.equal(store.find('cli-traces/example.html').visibility, 'private');
  assert.equal((await publish('group', '--team', 'trace-readers')).code, 0);
  assert.equal(store.find('cli-traces/group.html').visibility, 'team');
  store.setVisibility(who.id, 'cli-traces/example.html', 'public');
  const again = await publish('example', '--private');
  assert.equal(again.code, 1);
  assert.match(again.err, /already exists/);
  assert.equal(store.find('cli-traces/example.html').latest_version, 1);
  assert.equal(store.find('cli-traces/example.html').visibility, 'public');
  store.deleteTeam(who, 'trace-readers');
});

test('comments open: what is waiting on your pages', async () => {
  const owner = store.createUser('author'), reader = store.userForToken(store.createUser('critic')).id;
  const env = { HTML_SERVER_TOKEN: owner };
  assert.equal((await cli(['comments', 'open'], env)).out, 'no open comments on your pages\n');
  const id = store.userForToken(owner).id;
  store.putVersion(id, 'essay.html', Buffer.from('<title>Essay</title><p>one</p>'));
  const c = store.addComment(reader, 'essay.html', 'Cut the second paragraph');
  store.addComment(id, 'essay.html', 'Will do', null, c.id);
  store.putVersion(id, 'essay.html', Buffer.from('<title>Essay</title><p>two</p>'));
  const r = await cli(['comments', 'open'], env);
  assert.equal(r.out, `${c.id}  essay.html v1 (now v2)  critic: Cut the second paragraph\n      ↳ author: Will do\n`, r.err);
  assert.equal(JSON.parse((await cli(['comments', 'open', 'essay.html', '--json'], env)).out)[0].stale, true);
  assert.equal((await cli(['comments', 'resolve', String(c.id)], env)).code, 0);
  assert.equal((await cli(['comments', 'open', 'essay.html'], env)).out, 'no open comments on essay.html\n');
});

test('data: read and write what a page keeps', async () => {
  const env = { HTML_SERVER_TOKEN: store.createUser('pollster') };
  const page = join(dir, 'poll.html');
  writeFileSync(page, '<title>Poll</title><meta name="html-server-data" content=""><p>poll</p>');
  assert.equal((await cli(['put', page], env)).code, 0);
  let r = await cli(['data', 'set', 'poll.html', 'options', '["pizza","sushi"]'], env);
  assert.equal(r.out, 'options set (rev 1)\n', r.err);
  assert.match((await cli(['data', 'set', 'poll.html', 'options', '[]', '--base', '0'], env)).err, /is at rev 1 now/);
  assert.match((await cli(['data', 'set', 'poll.html', 'options', 'not json'], env)).err, /the value must be JSON/);
  await cli(['data', 'set', 'poll.html', 'vote', '"pizza"', '--scope', 'each'], env);
  assert.deepEqual(JSON.parse((await cli(['data', 'get', 'poll.html', 'options'], env)).out), ['pizza', 'sushi']);
  assert.equal((await cli(['data', 'ls', 'poll.html', '--scope', 'each'], env)).out, 'vote  [pollster]  "pizza"\n');
  assert.equal(JSON.parse((await cli(['data', 'ls', 'poll.html', '--json'], env)).out)[0].rev, 1);
  assert.equal((await cli(['data', 'rm', 'poll.html', '--scope', 'each'], env)).out, 'deleted 1 value\n');
  assert.match((await cli(['data', 'set', 'poll.html', 'k'], env)).err, /usage: data ls NAME/);
});

test('--version prints the package.json version', async () => {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  for (const flag of ['--version', '-v', 'version']) {
    assert.equal((await cli([flag])).out.trim(), pkg.version, flag);
  }
  assert.match((await cli(['help'])).out, new RegExp(`^html-server ${pkg.version.replace(/\./g, '\\.')} — `));
});

test('errors are one line with a non-zero exit', async () => {
  let r = (await cli(['put', '/nope.html']));
  assert.deepEqual([r.code, r.err.trim()], [1, 'error: usage: put FILE_OR_DIR [NOTE] [--private | [--team NAME] [--team-only]] [--name PATH] [--folder FOLDER] [--base N] [--prompt TEXT] [--model NAME] [--tool NAME] [--skill NAME]... [--trace PAGE] [--category NAME]']);
  r = (await cli(['whoami'], { HTML_SERVER_HOME: join(dir, 'empty-home') })); // no token anywhere
  assert.equal(r.code, 1);
  assert.match(r.err, /^error: not signed in: run `html-server login`/);
  r = (await cli(['ls'], { HTML_SERVER_URL: 'http://127.0.0.1:1' }));
  assert.match(r.err, /^error: can't reach http:\/\/127\.0\.0\.1:1/);
  r = (await cli(['rm', 'missing.html'], { HTML_SERVER_TOKEN: store.createUser('carol') }));
  assert.deepEqual([r.code, r.err.trim()], [1, 'error: no such artifact']);
  r = (await cli(['frobnicate']));
  assert.equal(r.code, 2);
  assert.match(r.out, /^html-server \S+ — host, version, search and link HTML pages and Markdown notes/);
  assert.match((await cli(['--bogus'])).err, /^error: Unknown option/);
});

test('login checks the token before saving it; logout forgets it', async () => {
  const h = { HTML_SERVER_HOME: join(dir, 'login-home'), HTML_SERVER_URL: '' };
  const file = join(dir, 'login-home', 'credentials.json');
  let r = await cli(['login', '--url', url, '--token', 'ak_wrong'], h);
  assert.equal(r.code, 1);
  assert.match(r.err, /isn't valid.*nothing saved/);
  assert.ok(!existsSync(file));

  const tok = store.createUser('dora');
  r = await cli(['login', '--url', `${url}/`, '--token', tok], h); // trailing slash tolerated
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /signed in as dora on http/);
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { url, token: tok });
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.match((await cli(['whoami'], h)).out, /^dora on /); // no env vars: uses the saved login

  assert.match((await cli(['logout'], h)).out, /signed out/);
  assert.ok(!existsSync(file));
  assert.match((await cli(['whoami'], h)).err, /not signed in/);
  assert.match((await cli(['login', '--url', url], { ...h })).err, /no token given/); // not a terminal: no prompt
});

test('first serve on an empty database makes an admin and signs the CLI in (SQLite); PostgreSQL waits for one', async () => {
  const h = join(dir, 'fresh-home');
  const fresh = await testDatabase(h, 'artifacts');
  const port = await new Promise((resolve) => {
    const probe = createServer().listen(0, '127.0.0.1', () => { const p = probe.address().port; probe.close(() => resolve(p)); });
  });
  const child = spawn(process.execPath, [CLI, 'serve', '--port', String(port)], {
    env: { ...process.env, ...fresh.env, HTML_SERVER_HOME: h, HTML_SERVER_URL: '', HTML_SERVER_TOKEN: '' },
  });
  let err = '';
  child.stderr.on('data', (d) => { err += d; });
  try {
    for (let i = 0; i < 100 && !/html-server \S+ on http/.test(err); i++) await new Promise((r) => setTimeout(r, 50));
    if (onPostgres) {
      // An empty PostgreSQL database may be waiting for an import: no admin is made for it.
      assert.match(err, /no users yet: move a SQLite database in with `html-server import-sqlite PATH --apply`, or create the first admin/);
      assert.match(err, /\(db: PostgreSQL [^)]*\)/); // where, but never who or how
      assert.doesNotMatch(err, /options=|search_path|password|@/);
      assert.ok(!existsSync(join(h, 'credentials.json')));
      assert.deepEqual((await fetch(`http://127.0.0.1:${port}/healthz`).then((r) => r.json())), { status: 'ok' });
      return;
    }
    assert.match(err, new RegExp(`first run: created admin '${defaultAdminName()}' and signed this CLI in`));
    const saved = JSON.parse(readFileSync(join(h, 'credentials.json'), 'utf8'));
    assert.equal(saved.url, `http://127.0.0.1:${port}`);
    const r = await cli(['whoami'], { HTML_SERVER_HOME: h, HTML_SERVER_URL: '' });
    assert.equal(r.out.trim(), `${defaultAdminName()} (admin) on http://127.0.0.1:${port}`);
  } finally {
    child.kill();
    await new Promise((r) => (child.exitCode != null ? r() : child.on('exit', r)));
    await fresh.drop();
  }
});

test('DATABASE_URL picks PostgreSQL: checked before it is used, and never printed', async () => {
  const secret = 'postgres://someone:hunter2@db.invalid:5432/app';
  let r = await cli(['config'], { DATABASE_URL: '' });
  assert.deepEqual([r.code, r.err.trim()], [1, 'error: DATABASE_URL is set but empty: unset it to use SQLite, or give a postgres:// URI']);
  r = await cli(['config'], { DATABASE_URL: 'mysql://someone:hunter2@db.invalid/app' });
  assert.deepEqual([r.code, r.err.trim()], [1, 'error: DATABASE_URL must be a postgres:// or postgresql:// URI']);
  r = await cli(['config', '--db', join(dir, 'x.db')], { DATABASE_URL: secret });
  assert.match(r.err, /^error: --db names a SQLite file, but DATABASE_URL picks PostgreSQL/);
  r = await cli(['backup'], { DATABASE_URL: secret });
  assert.equal(r.code, 1);
  assert.match(r.err, /backup copies a SQLite file\. With PostgreSQL \(DATABASE_URL\), back up with pg_dump/);
  for (const out of [r.out, r.err]) assert.doesNotMatch(out, /hunter2/);
});

test('import: a folder of existing pages is served at /pages/{slug}; re-running is safe', async () => {
  const env = { HTML_SERVER_TOKEN: store.createUser('importer') };
  const src = join(dir, 'old-pages');
  mkdirSync(src);
  writeFileSync(join(src, 'showstopper-timeline.html'), '<title>Showstopper</title><p>from the old service</p>');
  writeFileSync(join(src, 'launch-notes.html'), '<p>launch</p>');
  writeFileSync(join(src, 'README.txt'), 'not a page'); // ignored

  let r = await cli(['import', src], env);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /imported +http.*\/pages\/showstopper-timeline\.html/);
  assert.match(r.out, /2 imported$/m);
  const page = await fetch(`${url}/pages/showstopper-timeline`, { headers: { 'User-Agent': 'Mozilla/5.0 test' } });
  assert.equal(page.status, 200);
  assert.match(await page.text(), /from the old service/);

  r = await cli(['import', src], env); // nothing changed
  assert.match(r.out, /^2 unchanged$/m);
  writeFileSync(join(src, 'launch-notes.html'), '<p>launch, revised</p>');
  r = await cli(['import', src], env);
  assert.match(r.out, /updated +http.*launch-notes\.html/);
  assert.match(r.out, /1 updated, 1 unchanged/);
  assert.equal(store.describe('launch-notes.html', null).latest_version, 2);

  assert.match((await cli(['import', join(dir, 'missing')], env)).err, /usage: import DIR/);
});

test('config editing, history, and put --base', async () => {
  const h = { HTML_SERVER_HOME: join(dir, 'cfg-home') };
  assert.match((await cli(['config', 'editing', 'open'], h)).out, /editing: +open/);
  assert.match((await cli(['config'], h)).out, /editing: +open/);
  assert.match((await cli(['config', 'editing', 'wiki'], h)).err, /editing must be one of owner, open/);
  assert.match((await cli(['config'], h)).out, /track-people: off/);
  assert.match((await cli(['config', 'track-people', 'on'], h)).out, /track-people: on \(admins see who viewed/);
  assert.match((await cli(['config', 'track-people', 'yes'], h)).err, /track-people must be on or off/);
  assert.match((await cli(['config'], h)).out, /track-searches: off/);
  assert.match((await cli(['config', 'track-searches', 'on'], h)).out, /track-searches: on \(admins see what was searched for/);
  assert.match((await cli(['config', 'track-searches', 'yes'], h)).err, /track-searches must be on or off/);

  const env = { HTML_SERVER_TOKEN: store.createUser('eve') };
  const page = join(dir, 'hist.html');
  writeFileSync(page, '<p>one</p>');
  await cli(['put', page, 'first'], env);
  writeFileSync(page, '<p>two</p>');
  await cli(['put', page, 'second'], env);
  const r = await cli(['history', 'hist.html'], env);
  assert.match(r.out, /v2 .* eve +second \(current\)/);
  assert.match(r.out, /v1 .* eve +first/);
  assert.match((await cli(['put', page, 'stale', '--base', '1'], env)).err, /at v2 now, but you started from v1/);
  assert.match((await cli(['put', page, 'fresh', '--base', '2'], env)).out, /published v3/);
});

test('backup: a checked, private snapshot, safe while the server is serving', { skip: sqliteOnly }, async () => {
  const h = { HTML_SERVER_HOME: join(dir, 'backup-home') };
  const live = join(dir, 'backup-home', 'artifacts.db');
  await cli(['create-user', 'zed'], h); // creates the database
  // Keep a connection open and write through it, like a running server would.
  const running = new Store(live);
  running.putVersion(running.userForToken(running.resetToken('zed')).id, 'a.html', Buffer.from('<p>a</p>'));

  let r = await cli(['backup'], h);
  assert.equal(r.code, 0, r.err);
  const [, file] = r.out.match(/→ (\S+) \(/);
  assert.match(r.out, /^backed up 1 pages, 1 versions → .*\/backups\/artifacts-\d{4}-\d{2}-\d{2}T\d{6}\.db/);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  const copy = new Store(file);
  assert.match(copy.versionFor('a.html', 1, null).source.toString(), /<p>a<\/p>/); // real, readable data
  copy.close();

  const explicit = join(dir, 'elsewhere', 'snap.db');
  assert.match((await cli(['backup', explicit], h)).out, /→ .*elsewhere\/snap\.db/);
  r = await cli(['backup', explicit], h);
  assert.deepEqual([r.code, r.err.trim()], [1, `error: ${explicit} already exists; not overwriting it`]);

  // --keep prunes only our own timestamped files, oldest first.
  const bdir = join(dir, 'backup-home', 'backups');
  writeFileSync(join(bdir, 'artifacts-2020-01-01T000000.db'), 'old');
  writeFileSync(join(bdir, 'artifacts-before-upgrade.db'), 'mine'); // not ours: never touched
  utimesSync(join(bdir, 'artifacts-2020-01-01T000000.db'), new Date(2020, 0, 1), new Date(2020, 0, 1));
  r = await cli(['backup', '--keep', '2'], h);
  assert.match(r.out, /removed old backup artifacts-2020-01-01T000000\.db/);
  assert.equal(readdirSync(bdir).filter((f) => /T\d{6}/.test(f)).length, 2);
  assert.ok(existsSync(join(bdir, 'artifacts-before-upgrade.db')));
  assert.match((await cli(['backup', '--keep', '0'], h)).err, /--keep must be/);
  running.close();
  assert.match((await cli(['backup', '--db', join(dir, 'nope.db')], h)).err, /no database at/);
});

test('pin, unpin, tag add/rm and tags from the CLI', async () => {
  const env = { HTML_SERVER_TOKEN: store.createUser('tagger') };
  const admin = { HTML_SERVER_TOKEN: store.createUser('curator', true) };
  const page = join(dir, 'tagme.html');
  writeFileSync(page, '<title>Tag me</title>');
  await cli(['put', page], env);
  await cli(['put', page, 'x', '--name', 'tagme2.html'], env);
  assert.match((await cli(['pin', 'tagme.html'], env)).err, /admin only/);
  assert.match((await cli(['pin', 'tagme.html'], admin)).out, /tagme\.html is featured/);
  assert.match((await cli(['unpin', 'tagme.html'], env)).err, /admin only/);
  assert.match((await cli(['unpin', 'tagme.html'], admin)).out, /no longer featured/);
  let r = await cli(['tag', 'add', 'Road Trips', 'tagme.html', 'tagme2.html', 'missing.html', 'tagme2'], env);
  assert.match(r.out, /tagme\.html +road-trips/);
  assert.match(r.out, /tagme2\.html +road-trips/);
  assert.match(r.err, /failed  missing\.html: no such artifact/);
  assert.match(r.err, /failed  tagme2: no page is named 'tagme2'; did you mean 'tagme2\.html'\?/); // changes take exact names
  assert.equal(r.code, 1);
  assert.match((await cli(['tags'], env)).out, /road-trips +2/);
  r = await cli(['tag', 'rm', 'road-trips', 'tagme.html'], env);
  assert.match(r.out, /tagme\.html +\(no tags\)/);
  assert.match((await cli(['tag', 'add', 'x'], env)).err, /usage: tag add\|rm TAG NAME/);
});

test('search prints results from servers that predate paging and expansions', async (t) => {
  const oldServer = httpServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ query: 'trip', tag: null, count: 1, results: [{ title: 'Trip', url: '/trip', latest_version: 1, tags: [] }] }));
  });
  await new Promise((resolve) => oldServer.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => oldServer.close(resolve)));
  const r = await cli(['search', 'trip'], { HTML_SERVER_URL: `http://127.0.0.1:${oldServer.address().port}` });
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /Trip[\s\S]*1 match$/m);
});

test('search: ranked results with highlighted titles, tag filter, JSON', async () => {
  const env = { HTML_SERVER_TOKEN: store.createUser('searcher') };
  const a = join(dir, 'gardening.html'), b = join(dir, 'recipes.html');
  writeFileSync(a, '<title>Gardening notes</title><p>tomatoes and basil</p>');
  writeFileSync(b, '<title>Recipes</title><p>basil pesto, garden tomatoes</p>');
  await cli(['put', a], env);
  await cli(['put', b], env);
  await cli(['tag', 'add', 'kitchen', 'recipes.html'], env);
  let r = await cli(['search', 'gardn'], env); // typo
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /^\[Gardening\] notes\n/); // the title match first, highlighted
  assert.match(r.out, /2 matches$/m);
  r = await cli(['search', 'basil', '--tag', 'kitchen'], env);
  assert.match(r.out, /^Recipes\n.*kitchen/s);
  assert.match(r.out, /1 match$/m);
  const j = JSON.parse((await cli(['search', 'pesto', '--json'], env)).out);
  assert.deepEqual([j.count, j.results[0].slug], [1, 'recipes.html']);
  r = await cli(['search', 'basil -gardening', '--excerpts', '1'], env); // a word to leave out, inside the quotes a shell needs
  assert.match(r.out, /^Recipes\n.*\n  Recipes \[basil\] pesto, garden tomatoes\n1 match$/m);
  assert.match((await cli(['search', 'gardn', '--limit', '1'], env)).out, /"gardn" also matched: garden.*\n1-1 of 2 matches \(--offset 1 for more\)$/m);
  assert.match((await cli(['search', 'gardening', 'quokka'], env)).out, /no page has every word; these have some of them/);
  assert.doesNotMatch((await cli(['search', 'gardening', 'quokka', '--any'], env)).out, /no page has every word/);
  assert.match((await cli(['search'], env)).err, /usage: search WORDS/);
});

test('sync: a Quartz repo — content/, ignorePatterns, Quartz paths, index pages, images, aliases, drafts, git notes, prune, hooks', async (t) => {
  const env = { HTML_SERVER_TOKEN: store.createUser('syncer') };
  const repo = join(dir, 'garden');
  const c = join(repo, 'content');
  for (const d of ['daily', 'features', 'plugins', 'private', 'img', '.obsidian']) mkdirSync(join(c, d), { recursive: true });
  writeFileSync(join(repo, 'quartz.config.yaml'), 'configuration:\n  pageTitle: Garden\n  ignorePatterns:\n    - private\n    - "*.tmp.md"\n');
  writeFileSync(join(repo, 'README.md'), '# Repo readme, not a note');
  writeFileSync(join(c, 'index.md'), '# Home\n\nStart at [[Reading List]], see [[plugins/Backlinks]] and [[WR]].\n\n![[chart.png|300]]\n');
  writeFileSync(join(c, 'daily', 'Reading List.md'), '---\ntags: [books]\naliases: [WR]\n---\n# Reading list\n');
  writeFileSync(join(c, 'daily', 'Secret.md'), '---\ndraft: true\n---\nnot yet');
  writeFileSync(join(c, 'features', 'index.md'), '# Features\n');
  writeFileSync(join(c, 'features', 'Backlinks.md'), '# Backlinks (feature)'); // same file name as plugins/Backlinks.md
  writeFileSync(join(c, 'plugins', 'Backlinks.md'), '# Backlinks (plugin)');
  writeFileSync(join(c, 'private', 'diary.md'), '# Private');
  writeFileSync(join(c, 'scratch.tmp.md'), 'ignored by glob');
  writeFileSync(join(c, '.obsidian', 'workspace.md'), 'ignored');
  writeFileSync(join(c, 'img', 'chart.png'), Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d4944415478da63f8ffff3f0005fe02fea7d6a4a00000000049454e44ae426082', 'hex'));
  const git = (...a) => spawnGit(repo, a);
  await git('init', '-q'); await git('add', '.'); await git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'Plant the garden');

  let r = await cli(['sync', repo], env);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /^Quartz repo: syncing content\/, ignoring private, \*\.tmp\.md/);
  assert.match(r.out, /new +daily\/Reading List\.md → .*\/daily\/Reading-List\.md/);
  assert.match(r.out, /new +features\/index\.md → .*\/features\/index\.md/); // a folder's index is the folder's page
  assert.match(r.out, /new +plugins\/Backlinks\.md → .*\/plugins\/Backlinks\.md/); // no clash with features/Backlinks
  assert.match(r.out, /new +img\/chart\.png/);
  assert.match(r.out, /draft +daily\/Secret\.md/);
  assert.doesNotMatch(r.out, /diary|scratch|workspace|README/); // ignorePatterns, hidden folders, outside content/
  assert.match(r.out, /6 new, 1 skipped/);
  assert.equal(store.describe('index.md', null).versions[0].note, 'Plant the garden'); // the git commit message

  const home = await (await fetch(`${url}/pages/index`, { headers: { 'User-Agent': 'Mozilla/5.0 test' } })).text();
  assert.match(home, /href="\/daily\/Reading-List.md">Reading List</); // [[Reading List]] by file name
  assert.match(home, /href="\/plugins\/Backlinks.md">Backlinks</); // [[folder/name]] goes exactly there, labelled by name
  assert.match(home, /href="\/daily\/Reading-List.md">WR</); // an alias
  assert.match(home, /<img src="data:image\/png;base64,[^"]+" alt="chart.png" width="300"/); // embedded image, inlined
  const again = await cli(['sync', repo], env);
  assert.match(again.out, /6 unchanged, 1 skipped/, again.err); // re-run: nothing to do (5 notes + 1 image; the draft)

  rmSync(join(c, 'features', 'Backlinks.md'));
  writeFileSync(join(c, 'index.md'), '# Home\n\nPruned.\n');
  await git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qam', 'Tidy up');
  r = await cli(['sync', repo, '--prune'], env);
  assert.match(r.out, /updated +index\.md/);
  assert.match(r.out, /trashed +features\/Backlinks\.md \(its file is gone; restorable\)/);
  assert.equal(store.describe('index.md', null).versions[1].note, 'Tidy up');
  assert.equal(store.find('features/Backlinks.md').state, 'trashed');
  assert.equal(store.find('plugins/Backlinks.md').state, 'active');

  const hookHome = join(dir, "Sam's settings");
  const hookEnv = { ...env, HTML_SERVER_HOME: hookHome, HTML_SERVER_URL: url };
  r = await cli(['sync', relative(process.cwd(), repo), '--install-hook'], hookEnv);
  assert.match(r.out, /installed .*\.git\/hooks\/post-commit/);
  assert.match(r.out, /installed .*\.git\/hooks\/post-merge/);
  const hook = readFileSync(join(repo, '.git', 'hooks', 'post-commit'), 'utf8');
  assert.match(hook, /# html-server sync hook/);
  assert.equal(statSync(join(repo, '.git', 'hooks', 'post-commit')).mode & 0o111, 0o111);

  writeFileSync(join(c, 'index.md'), '# From the hook');
  await spawnGit(repo, ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qam', 'Run the installed hook'], hookEnv);
  await t.waitFor(() => assert.match(readFileSync(join(hookHome, 'sync.log'), 'utf8'), /^\d+ .*updated/m), { timeout: 10000 });
  assert.equal(store.describe('index.md', null).versions.at(-1).note, 'Run the installed hook');
  assert.equal((await fetch(url + '/pages/scratch.tmp.md')).status, 404);
});

test('sync checks unchanged files against the folder listing without fetching individual histories', async (t) => {
  const token = store.createUser('repeat-sync');
  const owner = store.userForToken(token).id;
  const root = join(dir, 'repeat-sync');
  mkdirSync(root);
  for (const path of ['daily.md', 'report.html']) {
    const slug = 'archive/' + path; // the published page moved, the local file did not
    store.syncVersion(owner, slug, Buffer.from('first'), { source: root, path }, { visibility: 'private' });
    store.putVersion(owner, slug, Buffer.from('latest'));
    writeFileSync(join(root, path), 'latest');
  }
  const requests = [];
  const record = (req) => requests.push(req.method + ' ' + req.url.split('?')[0]);
  server.on('request', record);
  t.after(() => server.off('request', record));
  const run = () => cli(['sync', root, '--prune'], { HTML_SERVER_TOKEN: token });
  const first = await run();
  assert.equal(first.code, 0, first.err);
  assert.match(first.out, /2 unchanged/);
  assert.deepEqual(requests, ['GET /api/artifacts']); // no local assets to compare
  requests.length = 0;

  // Matching an older version still requires an upload to the moved address.
  writeFileSync(join(root, 'daily.md'), 'first');
  const next = await run();
  assert.equal(next.code, 0, next.err);
  assert.match(next.out, /1 updated, 1 unchanged/);
  assert.deepEqual(requests, ['GET /api/artifacts', 'PUT /api/artifacts/archive%2Fdaily.md']);
  assert.equal(store.find('archive/daily.md').latest_version, 3);
  assert.equal(store.find('archive/report.html').latest_version, 2);
});

test('sync --prune and trash ls find every page past the first 500', async () => {
  const env = { HTML_SERVER_TOKEN: store.createUser('pruner') };
  const me = store.userForToken(env.HTML_SERVER_TOKEN).id;
  const folder = join(dir, 'big-folder');
  mkdirSync(folder);
  writeFileSync(join(folder, 'kept.md'), '# Kept');
  // Seed more than one API batch of previously synced pages whose files are gone.
  const missing = Array.from({ length: 510 }, (_, i) => `gone-${i}.md`);
  for (const [i, slug] of missing.entries()) {
    store.syncVersion(me, slug, Buffer.from(`# Gone ${i}`), { source: folder, path: slug });
  }
  const r = await cli(['sync', folder, '--prune'], env);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /1 new, 510 trashed/);
  assert.equal(store.one("SELECT COUNT(*) AS n FROM artifacts WHERE source = ? AND state = 'active'", folder).n, 1);

  const trash = await cli(['trash', 'ls', '--json'], env);
  assert.equal(trash.code, 0, trash.err);
  assert.deepEqual(JSON.parse(trash.out).map((p) => p.slug).sort(), missing.sort());
});

test('sync refuses colliding asset names before uploading, moving or pruning anything, including dry runs', async () => {
  const token = store.createUser('asset-collision-sync');
  const env = { HTML_SERVER_TOKEN: token };
  const owner = store.userForToken(token).id;
  const root = join(dir, 'asset-collisions');
  for (const part of ['a', 'b']) mkdirSync(join(root, part), { recursive: true });
  store.syncVersion(owner, 'collision-kept.md', Buffer.from('# Keep me'), { source: root, path: 'gone.md' });
  store.syncVersion(owner, 'a-note.md', Buffer.from('# Before migration'), { source: root, path: 'a/note.md' });
  const original = Buffer.from('original asset');
  store.putAsset(owner, 'collision-chart.png', original);
  writeFileSync(join(root, '0-new.md'), '# New page');
  writeFileSync(join(root, 'a', 'note.md'), '# New note');
  writeFileSync(join(root, 'a', 'collision-chart.png'), 'first image');
  // Case and spaces are folded before upload, so these collide too.
  for (const second of ['collision-chart.png', 'COLLISION-CHART.PNG', 'collision chart.png']) {
    const path = join(root, 'b', second);
    writeFileSync(path, 'second image');
    for (const args of [[], ['--dry-run']]) {
      const r = await cli(['sync', root, '--prune', '--migrate-paths', ...args], env);
      assert.equal(r.code, 1, r.out);
      assert.match(r.err, /asset.*collision|same asset name/i);
      assert.ok(r.err.includes('a/collision-chart.png') && r.err.includes(`b/${second}`), r.err);
      assert.equal(store.find('0-new.md'), undefined);
      assert.equal(store.one('SELECT 1 FROM artifacts WHERE slug = ?', 'a/note.md'), undefined);
      assert.deepEqual([store.find('a-note.md').slug, store.find('a-note.md').latest_version], ['a-note.md', 1]); // no migration or update
      assert.equal(store.find('collision-kept.md').state, 'active');
      assert.deepEqual(Buffer.from(store.asset('collision-chart.png').data), original);
    }
    rmSync(path);
  }
});

test('serve refuses partial SSO configuration before opening a database or listening', async () => {
  const fresh = join(dir, 'incomplete-sso');
  const r = await cli(['serve', '--port', '0'], { HTML_SERVER_HOME: fresh, OIDC_ISSUER: 'https://id.example', OIDC_CLIENT_ID: 'client', OIDC_CLIENT_SECRET: '' }, { timeout: 10000 });
  assert.equal(r.code, 1);
  assert.match(r.err, /OIDC_CLIENT_SECRET/);
  assert.doesNotMatch(r.err, /first run:|html-server .* on http|\n\s+at /);
  assert.equal(existsSync(fresh), false);
});

test('sync preserves identity through filename and directory changes and prunes only missing files', async () => {
  const token = store.createUser('source-moves');
  const root = join(dir, 'local-renames');
  const run = (...flags) => cli(['sync', root, '--folder', 'vault', ...flags], { HTML_SERVER_TOKEN: token });
  mkdirSync(join(root, 'first'), { recursive: true });
  const file = join(root, 'first/start.md');
  writeFileSync(file, '# Version one');
  writeFileSync(join(root, 'removed.md'), '# Will be gone');
  assert.equal((await run()).code, 0);
  writeFileSync(file, '# Version two');
  assert.equal((await run()).code, 0);
  const original = store.find('vault/first/start.md');
  const check = (slug, path, n) => {
    const page = store.find(slug);
    assert.equal(page.id, original.id);
    assert.equal(page.slug, slug);
    assert.equal(page.share_id, original.share_id);
    assert.equal(page.source, root);
    assert.equal(page.path, path);
    assert.equal(page.latest_version, n);
    assert.equal(page.state, 'active');
  };
  renameSync(file, join(root, 'first/finish.md'));
  const dry = await run('--dry-run', '--prune');
  assert.match(dry.out, /would rename +first\/start.md → vault\/first\/finish.md/);
  check('vault/first/start.md', 'first/start.md', 2);
  assert.ok(!store.find('vault/first/finish.md'));
  const renamed = await run(); // a move also works without --prune
  assert.equal(renamed.code, 0, renamed.err);
  assert.match(renamed.out, /1 renamed, 1 unchanged/);
  check('vault/first/finish.md', 'first/finish.md', 2);
  renameSync(join(root, 'first'), join(root, 'second'));
  rmSync(join(root, 'removed.md'));
  const moved = await run('--prune');
  assert.equal(moved.code, 0, moved.err);
  assert.match(moved.out, /1 renamed, 1 trashed/);
  check('vault/second/finish.md', 'second/finish.md', 2);
  assert.equal(store.find('vault/removed.md').state, 'trashed');
  assert.match((await run('--prune')).out, /1 unchanged/);
  for (const old of ['start', 'finish']) {
    const response = await fetch(url + '/vault/first/' + old + '.md?v=1', { redirect: 'manual' });
    assert.equal(response.status, 302);
    assert.equal(response.headers.get('location'), '/vault/second/finish.md?v=1');
  }
  writeFileSync(join(root, 'second/finish.md'), '# Three\n\n[New neighbor](neighbor.md)');
  assert.match((await run('--prune')).out, /1 updated/);
  check('vault/second/finish.md', 'second/finish.md', 3);
  const latest = store.find('vault/second/finish.md');
  assert.equal(store.readVersion(latest, 1).source.toString(), '# Version one');
  assert.equal(store.readVersion(latest, 2).source.toString(), '# Version two');
  assert.equal(store.readVersion(latest, 2).basePath, 'vault/first/start.md');
  assert.equal(store.readVersion(latest, 3).basePath, 'vault/second/finish.md');
});

test('sync isolates reserved move destinations and holds pruning on both dry and real runs', async () => {
  const token = store.createUser('move-conflict'), id = store.userForToken(token).id;
  const root = join(dir, 'conflicted');
  mkdirSync(root);
  const run = (...flags) => cli(['sync', root, '--folder', 'conflict', '--prune', ...flags], { HTML_SERVER_TOKEN: token });
  store.putVersion(id, 'conflict/reserved.md', '# Prior');
  store.movePages(id, [{ from: 'conflict/reserved.md', to: 'conflict/archive.md' }]);
  for (const name of ['left', 'right', 'gone']) writeFileSync(join(root, name + '.md'), name);
  assert.equal((await run()).code, 0);
  const right = store.find('conflict/right.md');
  renameSync(join(root, 'left.md'), join(root, 'reserved.md'));
  renameSync(join(root, 'right.md'), join(root, 'free.md'));
  rmSync(join(root, 'gone.md'));
  for (const flags of [['--dry-run'], []]) {
    const r = await run(...flags);
    assert.equal(r.code, 1);
    assert.match(r.err, /reserved.md: .*destination is already in use/);
    assert.match(r.out, /1 renamed, 1 failed/);
    assert.equal(store.find('conflict/left.md').path, 'left.md');
    assert.equal(store.find('conflict/gone.md').state, 'active');
    assert.equal(store.find('conflict/right.md').slug, flags.length ? right.slug : 'conflict/free.md');
  }
  assert.equal(store.find('conflict/free.md').id, right.id);
});

test('sync reports both files and preserves a moved page when a new file takes its address', async () => {
  const token = store.createUser('sync-collision'), env = { HTML_SERVER_TOKEN: token };
  const root = join(dir, 'sync-collision'), original = 'sync-z.md', destination = 'sync-a.md';
  mkdirSync(root);
  writeFileSync(join(root, original), '# Original');
  assert.equal((await cli(['sync', root], env)).code, 0);
  assert.equal((await cli(['mv', original, destination], env)).code, 0);
  writeFileSync(join(root, original), '# Revised');
  writeFileSync(join(root, destination), '# Unrelated');
  for (const flags of [['--dry-run'], [], ['--migrate-paths']]) {
    const r = await cli(['sync', root, '--prune', ...flags], env);
    assert.equal(r.code, 1, r.out);
    assert.ok(r.err.includes(original) && r.err.includes(destination), r.err);
    const page = store.describe(destination, store.userForToken(token).id);
    assert.deepEqual([page.source_path, page.latest_version, page.state], [original, 1, 'active']);
    assert.equal(store.versionFor(destination, 1, null).source.toString(), '# Original');
  }
});

test('sync: a file renamed in case only renames its page, rather than making a second one', async () => {
  const env = { HTML_SERVER_TOKEN: store.createUser('renamer') };
  const folder = join(dir, 'case-folder');
  mkdirSync(folder);
  writeFileSync(join(folder, 'Groceries.md'), '# Groceries\n\nmilk');
  await cli(['sync', folder], env);
  assert.equal(store.find('Groceries.md').slug, 'Groceries.md');
  renameSync(join(folder, 'Groceries.md'), join(folder, 'groceries.md')); // same content, new case
  let r = await cli(['sync', folder, '--prune'], env);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /renamed +groceries\.md → .*\/pages\/groceries\.md \(was Groceries\.md\)/);
  assert.match(r.out, /1 renamed$/m); // nothing trashed: it's the same page
  assert.deepEqual(store.all('SELECT slug, path, latest_version FROM artifacts WHERE source = ?', folder).map((x) => ({ ...x })),
    [{ slug: 'groceries.md', path: 'groceries.md', latest_version: 2 }]);
  r = await cli(['sync', folder, '--prune'], env);
  assert.match(r.out, /1 unchanged/); // and settled
});

function spawnGit(cwd, args, env = {}) {
  return new Promise((resolve, reject) => {
    const p = spawn('git', args, { cwd, stdio: 'ignore', env: { ...process.env, ...GIT_ENV, ...env } });
    p.on('close', (code) => (code ? reject(new Error(`git ${args.join(' ')} → ${code}`)) : resolve()));
  });
}

test('the CLI labels its requests with the command, for the usage stats', async () => {
  store.run('DELETE FROM api_calls');
  await cli(['search', 'anything']);
  await cli(['ls', '--sort', 'views']);
  assert.deepEqual(store.all('SELECT client, name FROM api_calls ORDER BY id').map((r) => `${r.client}/${r.name}`), ['cli/search', 'cli/ls']);
});

test('folder publishing, mv, sync after moving, and explicit legacy path migration', async () => {
  const token = store.createUser('folder-sync');
  const env = { HTML_SERVER_TOKEN: token };
  const user = store.userForToken(token).id;
  const root = join(dir, 'folder-sync');
  mkdirSync(join(root, 'source'), { recursive: true });
  const file = join(root, 'source', 'note.md');
  writeFileSync(file, '# Note\n\n[Sibling](sibling.md)');
  writeFileSync(join(root, 'source', 'sibling.md'), '# Sibling');
  let r = await cli(['sync', root], env);
  assert.equal(r.code, 0, r.err);
  const id = store.find('source/note.md').id;
  r = await cli(['mv', 'source/note.md', 'destination/'], env);
  assert.equal(r.code, 0, r.err);
  assert.equal(store.find('destination/note.md').id, id);
  r = await cli(['cp', 'destination/note.md', 'copies/'], env);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /destination\/note\.md → \S+\/copies\/note\.md \(your own private copy, at v1\)/);
  assert.equal(store.find('copies/note.md').visibility, 'private');
  r = await cli(['sync', root, '--prune'], env);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /2 unchanged/);
  assert.equal(store.find('destination/note.md').state, 'active');
  writeFileSync(file, '# Updated note\n\n[Sibling](sibling.md)');
  r = await cli(['sync', root, '--prune'], env);
  assert.equal(r.code, 0, r.err);
  assert.equal(store.find('destination/note.md').latest_version, 2);
  assert.equal(store.readVersion(store.find('destination/note.md')).basePath, 'source/note.md');
  assert.equal(store.all('SELECT id FROM artifacts WHERE id = ?', id).length, 1);
  const html = await (await fetch(url + '/destination/note.md')).text();
  assert.match(html, /href="\/source\/sibling.md"/);

  // Seed a page as an older version of sync would, with a flat URL and source provenance.
  writeFileSync(join(root, 'source', 'legacy.md'), '# Legacy');
  store.syncVersion(user, 'source-legacy.md', Buffer.from('# Legacy'), { source: root, path: 'source/legacy.md' });
  const oldId = store.find('source-legacy.md').id;
  r = await cli(['sync', root], env);
  assert.equal(r.code, 0, r.err);
  assert.equal(store.find('source-legacy.md').slug, 'source-legacy.md');
  assert.match(r.out, /^1 page has a flat address from before folders \(source-legacy.md, for source\/legacy.md\): sync --migrate-paths moves it/m);
  assert.doesNotMatch(r.out, /destination/); // a page moved on purpose isn't nagged about
  r = await cli(['sync', root, '--migrate-paths', '--dry-run', '--prune'], env);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /would move source-legacy.md → source\/legacy.md/);
  assert.doesNotMatch(r.out, /would (trash|add|update)/); // what moves is the page that's there, unchanged
  assert.match(r.out, /\(dry run\) 2 moved, 3 unchanged$/m);
  assert.equal(store.find('source-legacy.md').slug, 'source-legacy.md');
  r = await cli(['sync', root, '--migrate-paths', '--prune'], env);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /^moved +source-legacy.md → source\/legacy.md$/m);
  assert.match(r.out, /^2 moved, 3 unchanged$/m);
  assert.equal(store.find('source/legacy.md').id, oldId);
  assert.equal(store.find('source-legacy.md').id, oldId);
  assert.equal(store.find('source/legacy.md').latest_version, 1);
  assert.equal(store.find('source/note.md').id, id);
  assert.equal(store.find('source/note.md').state, 'active');

  r = await cli(['put', file, '--folder', 'published', '--name', 'report.md'], env);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /\/published\/report.md/);
  assert.match(r.out, /review: +\S+\/review\/published\/report.md\n/); // a path, not published%2Freport.md
});

test("sync from another checkout of a vault keeps the pages a sync before folders made, when they're the file's and yours", async () => {
  const token = store.createUser('two-checkouts');
  const env = { HTML_SERVER_TOKEN: token };
  const user = store.userForToken(token).id;
  const [first, second] = [join(dir, 'checkout-one'), join(dir, 'checkout-two')];
  for (const root of [first, second]) {
    for (const d of ['notes', 'topics']) mkdirSync(join(root, d), { recursive: true });
    for (const f of ['notes/plan.md', 'notes/stranger.md', 'notes/theirs.md', 'topics/index.md']) writeFileSync(join(root, f), `# ${f}`);
  }
  // As sync named them before folders, from the first checkout: flat names, each with its file's path.
  store.syncVersion(user, 'notes-plan.md', Buffer.from('# notes/plan.md'), { source: first, path: 'notes/plan.md' });
  store.syncVersion(user, 'topics.md', Buffer.from('# topics/index.md'), { source: first, path: 'topics/index.md' });
  const ids = ['notes-plan.md', 'topics.md'].map((n) => store.find(n).id);
  // Pages with a name like that which aren't: made from another file, or someone else's.
  store.syncVersion(user, 'notes-stranger.md', Buffer.from('# Stranger'), { source: first, path: 'elsewhere/stranger.md' });
  store.syncVersion(store.userForToken(store.createUser('someone-else')).id, 'notes-theirs.md', Buffer.from('# Theirs'), { source: first, path: 'notes/theirs.md' });

  let r = await cli(['sync', second], env);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /^2 new, 2 unchanged$/m);
  assert.ok(!store.find('notes/plan.md', { exact: true }));
  assert.ok(!store.find('topics/index.md', { exact: true }));
  assert.match(r.out, /^2 pages have flat addresses from before folders \(e\.g\. notes-plan\.md, for notes\/plan\.md\): sync --migrate-paths moves them/m);
  for (const name of ['notes/stranger.md', 'notes/theirs.md']) assert.ok(store.find(name, { exact: true }), name); // pages of their own
  assert.equal(store.find('notes-theirs.md').latest_version, 1);

  writeFileSync(join(second, 'notes', 'plan.md'), '# Plan, revised');
  r = await cli(['sync', second], env);
  assert.equal(r.code, 0, r.err);
  assert.equal(store.find('notes-plan.md').id, ids[0]);
  assert.equal(store.find('notes-plan.md').latest_version, 2);
  r = await cli(['sync', second, '--migrate-paths'], env);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /^2 moved, 4 unchanged$/m);
  assert.deepEqual(['notes/plan.md', 'topics/index.md'].map((n) => store.find(n, { exact: true })?.id), ids);
});

test('sync honors inline YAML exclusions and refuses uninterpretable privacy rules', async () => {
  const env = { HTML_SERVER_TOKEN: store.createUser('inline-ignore') };
  const repo = join(dir, 'inline-vault');
  mkdirSync(join(repo, 'content', 'private'), { recursive: true });
  writeFileSync(join(repo, 'content', 'public.md'), '# Public inline');
  writeFileSync(join(repo, 'content', 'private', 'secret.md'), '# Excluded secret');
  const config = join(repo, 'quartz.config.yaml');
  writeFileSync(config, 'configuration:\n  ignorePatterns: [private, "*.tmp.md"]\n');
  let r = await cli(['sync', repo, '--folder', 'inline'], env);
  assert.equal(r.code, 0, r.err);
  assert.equal((await fetch(url + '/inline/public.md')).status, 200);
  assert.equal((await fetch(url + '/inline/private/secret.md')).status, 404);
  for (const bad of ['ignorePatterns: private', 'ignorePatterns: null', 'ignorePatterns: [42]', 'ignorePatterns: [broken']) {
    writeFileSync(config, bad);
    r = await cli(['sync', repo, '--prune'], env);
    assert.equal(r.code, 1);
    assert.match(r.err, /cannot read exclusions/);
    assert.equal((await fetch(url + '/inline/public.md')).status, 200); // no partial prune
  }
  rmSync(config);
  const ts = join(repo, 'quartz.config.ts');
  writeFileSync(ts, 'export default { configuration: { ignorePatterns: ["private", "*.tmp.md"] } }');
  r = await cli(['sync', repo], env);
  assert.equal(r.code, 0, r.err);
  assert.equal((await fetch(url + '/inline/private/secret.md')).status, 404);
  for (const rule of ['[...secrets]', '["public"].concat(secrets)', 'readRules()']) {
    writeFileSync(ts, '// ignorePatterns: []\nexport default { configuration: { ignorePatterns: ' + rule + ' } }');
    r = await cli(['sync', repo], env);
    assert.equal(r.code, 1);
    assert.match(r.err, /literal list/);
  }
});

test('sync skips file and directory symlinks, including cycles', async () => {
  const env = { HTML_SERVER_TOKEN: store.createUser('symlinks') };
  const root = join(dir, 'symlink-vault'), outside = join(dir, 'outside-vault');
  mkdirSync(root); mkdirSync(outside);
  writeFileSync(join(root, 'safe.md'), '# Safe');
  writeFileSync(join(outside, 'secret.md'), '# Outside secret');
  symlinkSync(join(outside, 'secret.md'), join(root, 'linked.md'));
  symlinkSync(outside, join(root, 'linked-dir'));
  symlinkSync(root, join(root, 'cycle'));
  const r = await cli(['sync', root, '--folder', 'safe-root'], env);
  assert.equal(r.code, 0, r.err);
  assert.equal((await fetch(url + '/safe-root/safe.md')).status, 200);
  for (const path of ['linked.md', 'linked-dir/secret.md', 'cycle/safe.md']) assert.equal((await fetch(url + '/safe-root/' + path)).status, 404);
});

test('sync reports a reappearing file whose page is still in the trash and holds off pruning', async () => {
  const env = { HTML_SERVER_TOKEN: store.createUser('sync-reappeared') };
  const root = join(dir, 'reappeared');
  mkdirSync(root);
  const sync = (...flags) => cli(['sync', root, '--prune', ...flags], env);
  const reappeared = join(root, 'sync-reappeared.md');
  const missing = join(root, 'sync-other.md');
  writeFileSync(reappeared, '# Original');
  writeFileSync(missing, '# Other');
  assert.equal((await sync()).code, 0);
  rmSync(reappeared);
  assert.match((await sync()).out, /1 trashed/);

  writeFileSync(reappeared, '# Original');
  rmSync(missing);
  for (const flags of [['--dry-run'], []]) {
    const r = await sync(...flags);
    assert.equal(r.code, 1, r.out);
    assert.match(r.err, /failed +sync-reappeared\.md: .*html-server trash restore sync-reappeared\.md/);
    assert.match(r.out, /1 failed/);
    assert.doesNotMatch(r.out, /unchanged|would trash|trashed/);
    assert.equal((await fetch(url + '/pages/sync-other.md')).status, 200);
    assert.equal((await fetch(url + '/pages/sync-reappeared.md')).status, 404);
  }

  assert.equal((await cli(['trash', 'restore', 'sync-reappeared.md'], env)).code, 0);
  assert.match((await sync()).out, /1 unchanged, 1 trashed/);
});

test('a reappearing source file identifies its moved page in the trash by its current address', async () => {
  const env = { HTML_SERVER_TOKEN: store.createUser('moved-sync') };
  const root = join(dir, 'moved-sync');
  mkdirSync(join(root, 'notes'), { recursive: true });
  const sync = (...flags) => cli(['sync', root, '--prune', ...flags], env);
  const local = join(root, 'notes', 'a.md');
  const body = '---\naliases: [moved-sync-alias.md]\n---\n# Note';
  const spare = join(root, 'moved-sync-spare.md');
  writeFileSync(local, body);
  writeFileSync(spare, '# Spare');
  assert.equal((await sync()).code, 0);
  assert.equal((await cli(['mv', 'notes/a.md', 'archive/a.md'], env)).code, 0);
  rmSync(local);
  assert.match((await sync()).out, /1 trashed/);

  writeFileSync(local, body);
  rmSync(spare);
  const otherFolder = ['--folder', 'different', '--migrate-paths'];
  for (const flags of [['--dry-run'], [], ['--dry-run', ...otherFolder], otherFolder]) {
    const r = await sync(...flags);
    assert.equal(r.code, 1, r.out);
    assert.match(r.err, /failed +notes\/a\.md: .*html-server trash restore archive\/a\.md/);
    assert.doesNotMatch(r.out, /would (?:add|trash|move)|trashed/);
  }
  assert.equal((await fetch(url + '/pages/moved-sync-spare.md')).status, 200);
  assert.equal((await fetch(url + '/different/notes/a.md')).status, 404);

  // An unrelated local file can still publish under an alias of the trashed page.
  rmSync(local);
  writeFileSync(join(root, 'moved-sync-alias.md'), '# Separate page');
  const separate = await cli(['sync', root], env);
  assert.equal(separate.code, 0, separate.err);
  assert.equal((await fetch(url + '/pages/moved-sync-alias.md')).status, 200);
  assert.equal((await fetch(url + '/archive/a.md')).status, 404);
});

test('sync --prune trashes the last removed file from an existing empty root', async () => {
  const env = { HTML_SERVER_TOKEN: store.createUser('empty-prune') };
  const root = join(dir, 'empty-vault'); mkdirSync(root);
  writeFileSync(join(root, 'last.md'), '# Last');
  assert.equal((await cli(['sync', root, '--folder', 'empty'], env)).code, 0);
  rmSync(join(root, 'last.md'));
  const dry = await cli(['sync', root, '--prune', '--dry-run'], env);
  assert.equal(dry.code, 0, dry.err);
  assert.match(dry.out, /would trash/);
  assert.equal((await fetch(url + '/empty/last.md')).status, 200);
  const r = await cli(['sync', root, '--prune'], env);
  assert.equal(r.code, 0, r.err);
  assert.equal((await fetch(url + '/empty/last.md')).status, 404);
});

test('visibility changes access without a new version and enforces ownership', async () => {
  const token = store.createUser('visibility-owner');
  const owner = store.userForToken(token).id;
  const name = 'visibility/cli.md';
  store.putVersion(owner, name, Buffer.from('# Private'), { visibility: 'private' });
  const share = store.describe(name, owner).share_url;
  const env = { HTML_SERVER_TOKEN: token };
  assert.equal((await fetch(url + '/pages/' + name)).status, 404);
  const published = await cli(['visibility', name, 'public'], env);
  assert.equal(published.code, 0, published.err);
  assert.match(published.out, /→ public:/);
  assert.equal((await fetch(url + '/pages/' + name)).status, 200);
  assert.equal(store.describe(name, owner).versions.length, 1);
  const other = store.createUser('visibility-other');
  assert.notEqual((await cli(['visibility', name, 'private'], { HTML_SERVER_TOKEN: other })).code, 0);
  assert.equal(store.describe(name, owner).visibility, 'public');
  assert.equal((await cli(['visibility', name, 'private'], env)).code, 0);
  assert.equal((await fetch(url + share)).status, 404);
  const privatePage = store.describe(name, owner);
  assert.equal(privatePage.versions.length, 1);
  assert.equal((await cli(['visibility', name, 'private'], env)).code, 0);
  assert.equal(store.describe(name, owner).share_url, privatePage.share_url);
  assert.notEqual((await cli(['visibility', name, 'invalid'], env)).code, 0);
  assert.notEqual((await cli(['visibility'], env)).code, 0);
});

test('management commands: exact downloads, JSON reads, share rotation, assets, comments and trash recovery', async () => {
  const token = store.createUser('management-cli');
  const owner = store.userForToken(token).id;
  const name = 'management/日本.md', source = '\uFEFF# 日本\r\n\r\nOriginal ✓\n';
  store.putVersion(owner, name, Buffer.from(source), { visibility: 'private' });
  store.putVersion(owner, name, Buffer.from('# Changed'));
  const env = { HTML_SERVER_TOKEN: token };
  const run = (args) => cli(args, env);
  const json = async (args) => { const r = await run([...args, '--json']); assert.equal(r.code, 0, r.err); return JSON.parse(r.out); };
  const output = join(dir, 'download.md');
  assert.deepEqual(await json(['get', name, '--version', '1', '--output', output]), { name, version: 1, source });
  assert.equal(readFileSync(output, 'utf8'), source);
  assert.notEqual((await run(['get', name, '--output', output])).code, 0);
  assert.equal(readFileSync(output, 'utf8'), source);
  assert.notEqual((await run(['get', name, '--version', '0'])).code, 0);
  assert.notEqual((await run(['restore', name, '0'])).code, 0);
  assert.equal(store.describe(name, owner).latest_version, 2);
  assert.notEqual((await run(['get', name, '--version', '999'])).code, 0);
  assert.equal((await run(['get', name, '--version=1'])).out, source);
  assert.equal((await json(['get', name])).source, '# Changed');
  assert.equal((await run(['--json', 'get', name, '--version', '1'])).code, 0);
  assert.equal((await run(['get', name, '--version'])).code, 1);
  for (const args of [['ls'], ['find', 'Changed'], ['search', 'Changed'], ['history', name], ['tags'], ['diff', name], ['views', name], ['whoami']]) await json(args);
  const shared = await json(['share', name]);
  assert.equal((await fetch(shared.share_url)).status, 200);
  const rotated = await json(['share', name, '--rotate']);
  assert.notEqual(shared.share_url, rotated.share_url);
  assert.equal((await fetch(shared.share_url)).status, 404);
  assert.equal((await fetch(rotated.share_url)).status, 200);
  const file = join(dir, 'cli-asset.png'), bytes = Buffer.from([137, 80, 78, 71, 0, 255]);
  writeFileSync(file, bytes);
  await json(['assets', 'put', file]);
  assert.ok((await json(['assets', 'ls'])).some((a) => a.name === 'cli-asset.png'));
  assert.deepEqual(Buffer.from(store.asset('cli-asset.png').data), bytes);
  const response = await fetch(`${url}/api/artifacts/${encodeURIComponent(name)}/comments`, { method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: JSON.stringify({ body: 'Review' }) });
  const comment = await response.json();
  await json(['comments', 'resolve', String(comment.id)]);
  assert.ok((await json(['comments', 'ls', name]))[0].resolved_at);
  await json(['comments', 'reopen', String(comment.id)]);
  assert.equal((await json(['comments', 'ls', name]))[0].resolved_at, null);
  assert.notEqual((await run(['comments', 'resolve', 'bad'])).code, 0);
  const stranger = { HTML_SERVER_TOKEN: store.createUser('management-cli-other') };
  for (const args of [['share', name], ['share', name, '--rotate'], ['assets', 'rm', 'cli-asset.png'], ['comments', 'resolve', String(comment.id)]]) assert.notEqual((await cli(args, stranger)).code, 0);
  await json(['assets', 'rm', 'cli-asset.png']);
  assert.equal(store.asset('cli-asset.png'), null);
  assert.equal((await run(['rm', name])).code, 0);
  assert.ok((await json(['trash', 'ls'])).some((p) => p.slug === name));
  assert.notEqual((await cli(['trash', 'restore', name], stranger)).code, 0);
  assert.equal((await json(['trash', 'restore', name])).state, 'active');
  assert.equal(store.describe(name, owner).versions.length, 2);
  assert.equal(store.describe(name, owner).visibility, 'private');
  assert.deepEqual(await json(['trash', 'ls']), []);
  for (const args of [['trash'], ['assets', 'ls', 'unexpected'], ['comments', 'unknown', '1'], ['share']]) assert.notEqual((await run(args)).code, 0);
});

test('get preserves source bytes in file and stdout for a legacy-encoded HTML page', async () => {
  const token = store.createUser('download-owner');
  const name = 'latin1.html';
  const bytes = Buffer.from('<meta charset="windows-1252"><p>café</p>', 'latin1');
  store.putVersion(store.userForToken(token).id, name, bytes);
  const result = await cli(['get', name], { HTML_SERVER_TOKEN: token }, { encoding: null });
  assert.equal(result.code, 0, result.err);
  assert.deepEqual(result.out, bytes);
  const output = join(dir, name);
  const saved = await cli(['get', name, '--output', output, '--json'], { HTML_SERVER_TOKEN: token });
  assert.equal(saved.code, 0, saved.err);
  assert.deepEqual(readFileSync(output), bytes);
});

test('put publishes a directory under one page name and skips hidden files and symlinks', async () => {
  const folder = join(dir, 'sample-site');
  mkdirSync(join(folder, 'assets'), { recursive: true });
  writeFileSync(join(folder, 'index.html'), '<title>Example</title>');
  writeFileSync(join(folder, 'assets', 'style.css'), 'body { color: green; }');
  writeFileSync(join(folder, '.env'), 'excluded');
  symlinkSync(join(folder, '.env'), join(folder, 'link.txt'));
  const auth = { HTML_SERVER_TOKEN: store.createUser('folder-publisher') };
  const result = await cli(['put', folder, '--folder', 'reports', '--private'], auth);
  assert.equal(result.code, 0, result.err);
  assert.match(result.out, /published v1: .*\/reports\/sample-site.html/);
  const page = store.find('reports/sample-site.html');
  assert.equal(page.visibility, 'private');
  assert.deepEqual(store.all('SELECT path FROM bundle_files WHERE artifact_id = ? ORDER BY path', page.id).map((x) => x.path), ['assets/style.css', 'index.html']);
  writeFileSync(join(folder, 'assets', 'style.css'), 'body { color: blue; }');
  assert.equal((await cli(['put', folder, '--folder', 'reports'], auth)).code, 0);
  const diff = ['diff', 'reports/sample-site.html', '1', '2'];
  const summary = JSON.parse((await cli([...diff, '--files', '--json'], auth)).out);
  assert.equal(summary.visual_url, url + '/review/reports/sample-site.html?of=visual&from=1&to=2');
  assert.deepEqual(summary.files.map((f) => [f.status, f.path]), [['modified', 'assets/style.css']]);
  assert.match((await cli([...diff, '--files'], auth)).out, /modified +assets\/style.css/);
  assert.match((await cli([...diff, '--file', 'assets/style.css'], auth)).out, /-body { color: green; }\n\+body { color: blue; }/);
  assert.notEqual((await cli([...diff, '--files'])).code, 0);
  assert.notEqual((await cli([...diff, '--files', '--file', 'index.html'], auth)).code, 0);
});

test('team: make one, add members, publish to it', async () => {
  const boss = { HTML_SERVER_TOKEN: store.createUser('team-admin', true) };
  const ann = { HTML_SERVER_TOKEN: store.createUser('team-ann') }, ben = { HTML_SERVER_TOKEN: store.createUser('team-ben') };
  const ok = async (args, env) => { const r = await cli(args, env); assert.equal(r.code, 0, r.err); return r.out; };
  // Anyone makes a team, and is its first maintainer, unless the server keeps that to admins.
  assert.match(await ok(['team', 'create', 'cli-own'], ann), /^cli-own {2}0 pages\n {2}team-ann {2}\(maintainer\)$/m);
  assert.match(await ok(['team', 'delete', 'cli-own'], ann), /deleted team cli-own/);
  assert.match((await cli(['config', 'teams', 'admin'])).out, /^teams: {5}admin \(only admins make teams\)$/m);
  store.setTeamCreation('admin'); // the same setting, on the server under test (config wrote the CLI's own database)
  assert.equal((await ok(['teams'], ann)).trim(), '(no teams)');
  assert.match((await cli(['team', 'create', 'cli-docs'], ann)).err, /only an admin makes teams on this server/);
  assert.match(await ok(['team', 'create', 'cli-docs'], boss), /no members yet/);
  await ok(['team', 'add', 'cli-docs', 'team-ann', '--maintainer'], boss);
  assert.match(await ok(['team', 'add', 'cli-docs', 'team-ben'], ann), /team-ann {2}\(maintainer\)\n {2}team-ben\n/); // a maintainer adds members
  assert.match(await ok(['teams'], ben), /^cli-docs\s+2 members\s+0 pages\s+member$/m);
  assert.deepEqual(JSON.parse(await ok(['team', 'show', 'cli-docs', '--json'], ben)).members.map((m) => m.name), ['team-ann', 'team-ben']);

  const file = join(dir, 'team-page.html');
  writeFileSync(file, '<title>Team page</title><p>v1</p>');
  assert.match((await cli(['put', file, '--team-only'], ann)).err, /say which team may read/); // outside a team's folder
  assert.match((await cli(['put', file, '--team', 'cli-docs', '--private'], ann)).err, /leave out --team/);
  const out = await ok(['put', file, '--team', 'cli-docs', '--team-only'], ann);
  assert.match(out, /team: {9}cli-docs \(only its members and admins can read it\)/);
  assert.match(out, /share link: {3}http/);
  assert.equal((await fetch(`${url}/api/artifacts/team-page.html`)).status, 404);
  assert.match(await ok(['ls', '--team', 'cli-docs'], ben), /team-page\.html.*\[only team cli-docs\]/);
  writeFileSync(file, '<title>Team page</title><p>v2, by ben</p>');
  assert.match(await ok(['put', file], ben), /published v2/); // a member adds a version
  assert.notEqual((await cli(['visibility', 'team-page.html', 'public'], ben)).code, 0); // the owner's to change

  assert.match(await ok(['visibility', 'team-page.html', 'public'], ann), /→ public/);
  assert.match(await ok(['team', 'page', 'team-page.html', 'none'], ann), /→ no team \(public\)/);
  assert.match(await ok(['visibility', 'team-page.html', 'team', '--team', 'cli-docs'], ann), /→ team \(cli-docs\)/);
  // import gives its options to the pages it makes; one that exists keeps who reads it.
  const pages = join(dir, 'team-import');
  mkdirSync(pages);
  writeFileSync(join(pages, 'kept-private.html'), '<p>v1</p>');
  writeFileSync(join(pages, 'made-for-team.html'), '<p>v1</p>');
  store.putVersion(store.userForToken(ann.HTML_SERVER_TOKEN).id, 'kept-private.html', Buffer.from('<p>v0</p>'), { visibility: 'private' });
  await ok(['import', pages, '--team', 'cli-docs', '--team-only'], ann);
  assert.deepEqual(['kept-private.html', 'made-for-team.html'].map((n) => { const a = store.find(n); return [a.latest_version, a.visibility, a.team]; }),
    [[2, 'private', null], [1, 'team', 'cli-docs']]);
  // A folder of the team's: its members make pages there, which start as the team's.
  assert.notEqual((await cli(['team', 'folder', 'cli-handbook', 'cli-docs'], ben)).code, 0); // a maintainer's to give
  assert.match(await ok(['team', 'folder', 'cli-handbook', 'cli-docs', '--team-only'], ann), /cli-handbook\/ → team cli-docs: only its members add pages there, and new pages are theirs alone to read/);
  assert.match(await ok(['team', 'show', 'cli-docs'], ben), /^ {2}cli-handbook\/ {2}\(new pages: the team only\)$/m);
  assert.match(await ok(['put', file, '--folder', 'cli-handbook'], ben), /team: {9}cli-docs \(only its members and admins can read it\)/);
  const outsider = { HTML_SERVER_TOKEN: store.createUser('team-cy') };
  assert.match((await cli(['put', file, '--folder', 'cli-handbook', '--name', 'theirs.html'], outsider)).err, /is the cli-docs team's folder/);
  store.putVersion(store.userForToken(ann.HTML_SERVER_TOKEN).id, 'cli-handbook/older.html', Buffer.from('<p>from before</p>'), { team: '' });
  assert.match(await ok(['team', 'adopt', 'cli-handbook'], ann), /^cli-handbook\/older\.html\n1 of your pages in cli-handbook\/ given to team cli-docs$/m);
  assert.match(await ok(['team', 'folder', 'cli-handbook', 'none'], ann), /cli-handbook\/ → no team/);
  assert.match(await ok(['team', 'remove', 'cli-docs', 'team-ben'], ben), /team-ben is no longer in cli-docs/); // leaving
  assert.notEqual((await cli(['put', file], ben)).code, 0);
  assert.match(await ok(['team', 'delete', 'cli-docs'], boss), /deleted team cli-docs/);
  assert.equal(store.find('team-page.html').visibility, 'private');
  assert.match((await cli(['team', 'bogus'], ann)).err, /usage: team ls/);
});

test('page types of your own: types put, types get, new and content put --upgrade', async () => {
  const { REPORT_DEFINITION, REPORT_DEFINITION_V2, REPORT_TEMPLATE, REPORT_TEMPLATE_V2 } = await import('./type-fixture.js');
  const env = { HTML_SERVER_TOKEN: store.createUser('editor') };
  const files = (name, template, definition) => {
    const t = join(dir, `${name}.html`), d = join(dir, `${name}.json`);
    writeFileSync(t, template); writeFileSync(d, JSON.stringify(definition));
    return [t, d];
  };
  let r = await cli(['types', 'put', 'templates/report.html', ...files('v1', REPORT_TEMPLATE, REPORT_DEFINITION), 'first', '--private'], env);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /\/templates\/report\.html \(page type, v1\)\nmake a page from it: html-server new templates\/report\.html NAME CONTENT\.json/);
  r = await cli(['types'], env);
  assert.match(r.out, /\ntemplates\/report\.html\s+Weekly report \(editor, v1\): What shipped/);
  assert.deepEqual(JSON.parse((await cli(['types', 'templates/report.html'], env)).out), REPORT_DEFINITION.example);
  const out = join(dir, 'got');
  r = await cli(['types', 'get', 'templates/report.html', '--output', out], env);
  assert.equal(r.code, 0, r.err);
  assert.equal(readFileSync(join(out, 'template.html'), 'utf8'), REPORT_TEMPLATE);
  assert.deepEqual(JSON.parse(readFileSync(join(out, 'type.json'), 'utf8')), REPORT_DEFINITION);
  assert.match((await cli(['types', 'get', 'templates/report.html', '--output', out], env)).err, /exists already/);

  const content = join(dir, 'week.json');
  writeFileSync(content, JSON.stringify(REPORT_DEFINITION.example));
  r = await cli(['new', 'templates/report.html', 'w47.html', content], env);
  assert.match(r.out, /\/w47\.html \(templates\/report\.html, v1\)/, r.err);
  r = await cli(['types', 'put', 'templates/report.html', ...files('v2', REPORT_TEMPLATE_V2, REPORT_DEFINITION_V2), '--base', '1'], env);
  assert.match(r.out, /\(page type, v2\)/, r.err);
  assert.match((await cli(['types', 'get', 'templates/report.html', '--output', join(dir, 'old'), '--version', '1'], env)).out, /v1 of templates\/report\.html/);
  writeFileSync(content, JSON.stringify(REPORT_DEFINITION_V2.example));
  assert.match((await cli(['content', 'put', 'w47.html', content], env)).err, /content\.items\[0\] must be string/); // still v1 of the type
  writeFileSync(content, JSON.stringify({ title: 'Week 47', items: ['one more'] }));
  assert.match((await cli(['content', 'put', 'w47.html', content], env)).out, /\(templates\/report\.html v1, v2\)/);
  writeFileSync(content, JSON.stringify(REPORT_DEFINITION_V2.example));
  assert.match((await cli(['content', 'put', 'w47.html', content, '--upgrade'], env)).out, /\(templates\/report\.html v2, v3\)/);
});

test('named collaborators use the CLI for private reviews, edits and independent revocation', async () => {
  const owner = { HTML_SERVER_TOKEN: store.createUser('cli-owner') };
  const user = 'cli-guest', guest = { HTML_SERVER_TOKEN: store.createUser(user) };
  const name = 'team/proposal.md', file = join(dir, 'proposal.md');
  writeFileSync(file, '# Proposal\nLighthouse');
  const run = async (env, ...args) => {
    const r = await cli(args, env);
    assert.equal(r.code, 0, r.err);
    return args.includes('--json') ? JSON.parse(r.out) : r.out;
  };
  const set = (role) => run(owner, 'collaborators', 'set', name, user, role, '--json');
  const original = await run(owner, 'put', file, '--name', name, '--private');
  assert.deepEqual(await set('viewer'), { name: user, role: 'viewer' });
  assert.deepEqual(await run(owner, 'collaborators', 'ls', name, '--json'), [{ name: user, role: 'viewer' }]);
  assert.match(await run(guest, 'ls', '--scope', 'shared'), /team\/proposal.md.*viewer/);
  assert.equal((await run(guest, 'find', 'Lighthouse', '--scope', 'shared', '--json'))[0].role, 'viewer');
  assert.match(await run(guest, 'get', name), /Lighthouse/);
  for (const args of [['comments', 'add', name, 'No'], ['collaborators', 'ls', name], ['share', name], ['put', file, '--name', name]]) {
    assert.notEqual((await cli(args, guest)).code, 0, args.join(' '));
  }
  await set('commenter');
  assert.equal((await run(guest, 'search', 'Lighthouse', '--scope', 'review', '--json')).results[0].needs_review, true);
  const c = await run(guest, 'comments', 'add', name, 'Ready?', '--json');
  assert.equal(c.author, user);
  assert.equal((await run(owner, 'comments', 'add', name, 'Yes', '--reply-to', String(c.id), '--json')).parent, c.id);
  assert.deepEqual(await run(guest, 'ls', '--scope', 'review', '--json'), []);
  await run(owner, 'put', file, '--name', name);
  assert.equal((await run(guest, 'reviewed', name, '2', '--json')).reviewed_version, 2);
  await set('editor');
  const published = await run(guest, 'put', file, '--name', name, '--base', '2');
  assert.match(published, /published v3/);
  assert.doesNotMatch(published, /share link|undefined|\/v\//);
  const comparison = await run(guest, 'diff', name, '2', '3', '--files', '--json');
  assert.equal(new URL(comparison.visual_url).pathname, '/review/' + name);
  assert.deepEqual([comparison.from, comparison.to], [2, 3]);
  assert.deepEqual(await run(owner, 'collaborators', 'rm', name, user, '--json'), { revoked: user });
  assert.notEqual((await cli(['get', name], guest)).code, 0);
  assert.notEqual((await cli(['diff', name, '--files'], guest)).code, 0);
  assert.ok(original.includes((await run(owner, 'share', name)).trim()));
});

test('diff --claims describes results, separates changed files, and links to Review', async () => {
  const token = store.createUser('diff-reviewer'), id = store.userForToken(token).id;
  const name = 'claim-report.html', env = { HTML_SERVER_TOKEN: token };
  for (const n of [749, 553]) {
    const manifest = { version: 1, root: 'pilot',
      defaults: { artifacts: [{ label: 'Model', file: 'model.py' }] },
      files: { 'model.py': n === 749 ? 'cutoff = 0.25' : 'cutoff = 0.30' },
      claims: {
        pilot: { title: 'Pilot', definition: 'Outreach', result: { total: 12480, n } },
        rate: { title: 'Overall', definition: '30 day risk', value: '6.9%' },
      } };
    store.putVersion(id, name, Buffer.from('<script type="application/json" id="show-work">' + JSON.stringify(manifest) + '</script>'), { visibility: 'private' });
  }
  const args = ['diff', name, '1', '2', '--claims'];
  const result = await cli(args, env);
  assert.equal(result.code, 0, result.err);
  assert.match(result.out, /result\.n 749 → 553/);
  assert.match(result.out, /Unchanged result 6.9%/);
  const data = JSON.parse((await cli([...args, '--json'], env)).out);
  assert.deepEqual(data.changes[0].fields, [{ field: 'result.n', before: '749', after: '553', delta: -196 }]);
  assert.deepEqual(data.changes[1].files, ['model.py']);
  assert.equal(data.changes[1].status, 'input changed');
  assert.match(data.review_url, /claim-report.html\?of=claims&from=1&to=2/);
  assert.notEqual((await cli([...args, '--source'], env)).code, 0);
  assert.notEqual((await cli(args)).code, 0);
});

test('runs CLI publishes instructions and exchanges versioned files without overwriting local data', async () => {
  const owner = { HTML_SERVER_TOKEN: store.createUser('runner-cli') };
  const run = async (...args) => {
    const r = await cli(args, owner);
    assert.equal(r.code, 0, r.err);
    return r.out;
  };
  const md = join(dir, 'instruction.md'), output = join(dir, 'report.dat'), trace = join(dir, 'events.jsonl');
  writeFileSync(md, '# Launch readout');
  writeFileSync(output, Buffer.from([0, 127, 255]));
  writeFileSync(trace, '{"action":"launch"}\n');
  await run('put', md, '--kind', 'skill', '--name', 'cli/skill.md');
  await run('put', md, '--kind', 'prompt', '--name', 'cli/decide.md');
  await run('put', md, '--name', 'cli/decide.md');
  assert.deepEqual(JSON.parse(await run('ls', '--kind', 'prompt', '--folder', 'cli', '--json')).map((p) => p.slug), ['cli/decide.md']);
  assert.equal(JSON.parse(await run('search', 'readout', '--kind', 'skill', '--json')).results[0].kind, 'skill');
  assert.notEqual((await cli(['runs', 'add', 'cli/decide.md', '--trace', trace], owner)).code, 0);
  const r = JSON.parse(await run('runs', 'add', 'cli/decide.md', '--at', '1', '--trace', trace,
    '--output', output, '--skill', 'cli/skill.md@1', '--agent', 'cli', '--json'));
  assert.equal(r.visibility, 'private');
  assert.equal(r.prompt.version, 1);
  assert.equal(r.skill.version, 1);
  assert.deepEqual(JSON.parse(await run('runs', 'ls', 'cli/decide.md', '--at', '2', '--json')), []);
  assert.equal(JSON.parse(await run('runs', 'ls', 'cli/skill.md', '--json'))[0].id, r.id);
  const dest = join(dir, 'result.dat');
  await run('runs', 'get', r.id, '--file', '1', '--output', dest);
  assert.deepEqual(readFileSync(dest), readFileSync(output));
  assert.notEqual((await cli(['runs', 'get', r.id, '--file', 'trace', '--output', dest], owner)).code, 0);
  assert.deepEqual(readFileSync(dest), readFileSync(output));
  await run('runs', 'visibility', r.id, 'shared', '--share-trace');
  assert.equal(JSON.parse(await run('runs', 'get', r.id, '--json')).trace.shared, true);
  await run('runs', 'rm', r.id);
  assert.deepEqual(JSON.parse(await run('runs', 'ls', 'cli/skill.md', '--json')), []);
});
