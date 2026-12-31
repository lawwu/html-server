#!/usr/bin/env node
// html-server: one command line for running the server and for using it.
//
// Server commands work on the database directly (no token needed; you need shell
// access to the machine). Client commands talk to a running server over HTTP.
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { userInfo } from 'node:os';
import { createInterface } from 'node:readline/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { ClientError, SERVER, api, creds, saveCredentials, setClient, token } from './client.js';
import { MAX_BUNDLE_FILES } from './bundle.js';
import { MAX_BODY_BYTES, VERSION, githubSignIn, isInstruction, publicOrigin, setGitHubSignIn, setPublicUrl, setSso, sso } from './config.js';
import { noteSlug } from './markdown.js';
import { encodePath } from './paths.js';
import { isBuiltInName } from './types.js';
import { kindLabel } from '../public/page-address.js';
import { readXlsx } from '../public/sheet-xlsx.js';
import { packTrace, traceFromFile } from './trace.js';
import { publisher } from './publish.js';
import {
  setMade, setCategory, siteCategories, listTrash, restorePage, sharePage, shareLinks, createShareLink, revokeShareLink, readPage,
  restoreVersion, diffVersions, listAssets, putAsset, deleteAsset, resolveComment, addComment,
  listCollaborators, setCollaborator, revokeCollaborator, markReviewed,
  listTypes, getType, pageContent, pageData, setPageData, deletePageData, openComments,
  addRun, listRuns, getRun, runFile, setRunVisibility, deleteRun,
} from './manage.js';
import { usage } from './usage.js';
import { BACKUP_DIR, CREDENTIALS_FILE, DEFAULT_DB, DEFAULT_HOST, DEFAULT_PORT, FALLBACK_URL, HOME_DIR } from './config.js';


function readBundle(root) {
  const files = [];
  let encodedSize = 0;
  function visit(dir, prefix) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
      const path = prefix + entry.name, full = join(dir, entry.name);
      if (entry.isDirectory()) visit(full, path + '/');
      if (!entry.isFile()) continue;
      encodedSize += 4 * Math.ceil(statSync(full).size / 3);
      if (files.length >= MAX_BUNDLE_FILES || encodedSize > MAX_BODY_BYTES) fail('folder exceeds the file count or upload size limit');
      files.push({ path, base64: readFileSync(full).toString('base64') });
    }
  }
  visit(root, '');
  return files;
}

const USAGE = usage({ backupDir: BACKUP_DIR, homeDir: HOME_DIR, server: SERVER });

const CliError = ClientError; // CLI mistakes and API errors print the same way
const fail = (msg) => { throw new CliError(msg); };

// --- server commands --------------------------------------------------------------
/**
 * The PostgreSQL URI when DATABASE_URL picks PostgreSQL, else null (SQLite, the file
 * --db names). Both at once is a mistake: which one was meant?
 */
async function postgresUrl(opts) {
  const { databaseUrl } = await import('./postgres.js'); // loads no driver: that waits until a connection
  let url;
  try { url = databaseUrl(process.env); } catch (e) { fail(e.message); }
  if (url && opts.dbGiven) fail('--db names a SQLite file, but DATABASE_URL picks PostgreSQL: give one or the other');
  return url;
}

/** The server's data: PostgreSQL if DATABASE_URL says so, else the SQLite file. Close it when done (it may hold a connection). */
async function openStore(opts) {
  const { Store } = await import('./store.js'); // loaded lazily: client commands don't need a database
  const url = await postgresUrl(opts);
  if (!url) {
    mkdirSync(dirname(opts.db), { recursive: true, mode: 0o700 });
    return new Store(opts.db);
  }
  const { PostgresDatabase } = await import('./postgres.js');
  let db;
  try { db = PostgresDatabase.open(url); } catch (e) { fail(/^PostgreSQL\b/.test(e.message) ? e.message : `PostgreSQL: ${e.message}`); }
  try {
    return new Store(db);
  } catch (e) {
    await db.close();
    throw e;
  }
}

/** Where the data is, for the startup line: the SQLite file, or PostgreSQL's host and database (never its user or password). */
async function describeStore(opts) {
  const url = await postgresUrl(opts);
  if (!url) return opts.db;
  const { describeUrl } = await import('./postgres.js');
  return describeUrl(url);
}

/** Run fn(store) on the server's data, closing it after. */
async function withStore(opts, fn) {
  const store = await openStore(opts);
  try { return await fn(store); } finally { await store.close(); }
}

/** --save: sign this CLI in as the user just made, on this machine's server. */
function saveForCli(tok, opts) {
  saveCredentials(creds.url || localUrl(opts), tok);
  console.error(`this CLI is now signed in as that user (${CREDENTIALS_FILE})`);
}
const localUrl = (opts) => `http://${opts.host === '0.0.0.0' ? '127.0.0.1' : opts.host}:${opts.port}`;

/** A local-account name that passes the default username rule, e.g. "Lawrence.Wu" → "lawrence-wu". */
export function defaultAdminName() {
  let n = '';
  try { n = userInfo().username; } catch { /* no OS user */ }
  n = n.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^[^a-z0-9]+|-+$/g, '').slice(0, 40);
  return n || 'admin';
}

/**
 * First run on an empty database: make an admin named after the OS account and,
 * if this CLI isn't signed in anywhere yet, sign it in. Nothing to set up by hand.
 */
function bootstrap(store, opts) {
  if (store.listUsers().length) return;
  if (store.db.backend === 'postgres') {
    // Not on PostgreSQL: an empty database there may be waiting for data to be moved in.
    console.error('no users yet: move a SQLite database in with `html-server import-sqlite PATH --apply`,'
      + ' or create the first admin with `html-server create-user NAME --admin --save`');
    return;
  }
  if (store.usernames !== 'name') {
    console.error('no users yet: create the first admin with `html-server create-user EMAIL --admin --save`');
    return;
  }
  const name = defaultAdminName();
  const tok = store.createUser(name, true);
  if (creds.token) {
    console.error(`first run: created admin '${name}'. Its token (shown once): ${tok}`);
  } else {
    saveCredentials(localUrl(opts), tok);
    console.error(`first run: created admin '${name}' and signed this CLI in (${CREDENTIALS_FILE})`);
  }
}

const serverCommands = {
  async serve(args, opts) {
    const sandboxAllow = opts['sandbox-allow'] ?? [];
    const { renderCsp } = await import('./config.js');
    let csp;
    try { csp = renderCsp(sandboxAllow); } catch (e) { fail(e.message); }
    if (sandboxAllow.includes('allow-same-origin')) {
      console.error('warning: allow-same-origin with allow-scripts lets every page\'s scripts act as this site:'
        + ' read the token a reviewer saved in the browser, call the API as them, and lift their own sandbox.'
        + ' Only use it if you trust every page on this server.');
    }
    if (sandboxAllow.length) console.error(`pages are served with: ${csp}`);
    try { setSso(process.env); setPublicUrl(process.env); } catch (e) { fail(e.message); }
    const store = await openStore(opts);
    const where = await describeStore(opts);
    bootstrap(store, opts);
    setGitHubSignIn(process.env);
    if (githubSignIn()) console.error('claim links: GitHub sign-in (GITHUB_CLIENT_ID is set)');
    if (sso()) console.error(`single sign-on: ${sso().issuer} (every page and API call needs a sign-in or a token)`);
    if (publicOrigin()) console.error(`public address: ${publicOrigin()}`);
    const { makeServer } = await import('./server.js');
    makeServer(store, { sandboxAllow, accessLog: (line) => process.stderr.write(line + '\n') }).listen(Number(opts.port), opts.host, () =>
      console.error(`html-server ${VERSION} on http://${opts.host}:${opts.port}  (db: ${where})`));
  },
  async 'create-user'([name], opts) {
    if (!name) fail('usage: create-user NAME [--admin | --claims-only] [--save]');
    const token = await withStore(opts, (store) => store.createUser(name, opts.admin, { claimsOnly: opts['claims-only'] }));
    console.log(token);
    if (opts.save) saveForCli(token, opts);
  },
  async 'reset-token'([name], opts) {
    if (!name) fail('usage: reset-token NAME [--save]');
    const token = await withStore(opts, (store) => store.resetToken(name));
    console.log(token);
    if (opts.save) saveForCli(token, opts);
  },
  /**
   * A consistent copy of the database, safe while the server is running: SQLite's
   * VACUUM INTO on a read-only connection, so the live file is never written. The
   * copy is checked before we report success. Restore: stop the server, copy the
   * backup over the database file, start it again.
   */
  async backup([target], opts) {
    if (await postgresUrl(opts)) {
      fail('backup copies a SQLite file. With PostgreSQL (DATABASE_URL), back up with pg_dump, e.g.'
        + ' `pg_dump --format=custom "$DATABASE_URL" > html-server.dump` (restore with pg_restore), or with your provider\'s snapshots');
    }
    if (!existsSync(opts.db)) fail(`no database at ${opts.db}`);
    const stamp = new Date().toLocaleString('sv-SE').replace(' ', 'T').replace(/:/g, ''); // 2026-10-20T121314, local time
    let out;
    if (!target || (existsSync(target) && statSync(target).isDirectory())) {
      const dir = target || BACKUP_DIR;
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      out = join(dir, `artifacts-${stamp}.db`);
      for (let i = 2; existsSync(out); i++) out = join(dir, `artifacts-${stamp}-${i}.db`);
    } else {
      out = target;
      if (existsSync(out)) fail(`${out} already exists; not overwriting it`);
      mkdirSync(dirname(out), { recursive: true, mode: 0o700 });
    }
    const { DatabaseSync } = await import('node:sqlite');
    const src = new DatabaseSync(opts.db, { readOnly: true });
    try { src.prepare('VACUUM INTO ?').run(out); } finally { src.close(); }
    chmodSync(out, 0o600);

    const copy = new DatabaseSync(out, { readOnly: true });
    let check, pages, versions;
    try {
      check = copy.prepare('PRAGMA integrity_check').get().integrity_check;
      pages = copy.prepare('SELECT COUNT(*) AS n FROM artifacts').get().n;
      versions = copy.prepare('SELECT COUNT(*) AS n FROM versions').get().n;
    } finally { copy.close(); }
    if (check !== 'ok') { rmSync(out); fail(`backup failed its integrity check (${check}); nothing kept`); }
    const kb = (statSync(out).size / 1024).toFixed(0);
    console.log(`backed up ${pages} pages, ${versions} versions → ${out} (${kb} KB)`);

    if (opts.keep != null) {
      if (!/^\d+$/.test(opts.keep) || Number(opts.keep) < 1) fail('--keep must be a number of backups, 1 or more');
      // Only touches our own timestamped files in the backup folder, never anything else.
      const dir = dirname(out);
      const ours = readdirSync(dir)
        .filter((f) => /^artifacts-\d{4}-\d{2}-\d{2}T\d{6}(-\d+)?\.db$/.test(f))
        .map((f) => ({ f, t: statSync(join(dir, f)).mtimeMs }))
        .sort((x, y) => y.t - x.t || (y.f > x.f ? 1 : -1))
        .map(({ f }) => f); // newest first
      for (const f of ours.slice(Number(opts.keep))) {
        rmSync(join(dir, f));
        console.log(`removed old backup ${f}`);
      }
    }
  },
  /**
   * Move a SQLite database into the PostgreSQL DATABASE_URL names: a preview unless
   * --apply (see src/import-sqlite.js). Never merges into a database already in use.
   */
  async 'import-sqlite'([path], opts) {
    if (!path) fail('usage: import-sqlite PATH [--apply] [--replace-telemetry]');
    if (opts.apply && opts.preview) fail('--apply and --preview: pick one (a preview is the default)');
    const url = await postgresUrl(opts);
    if (!url) fail('import-sqlite moves a SQLite database into PostgreSQL: set DATABASE_URL to the PostgreSQL to fill');
    if (!existsSync(path)) fail(`no SQLite database at ${path}`);
    const [{ importSqlite }, { describeUrl }] = await Promise.all([import('./import-sqlite.js'), import('./postgres.js')]);
    await withStore(opts, (store) => {
      console.log(`${opts.apply ? 'importing' : 'preview of importing'} ${path} into ${describeUrl(url)}`);
      const r = importSqlite(path, store, { apply: opts.apply, replaceTelemetry: opts['replace-telemetry'] });
      for (const line of r.report) console.log(line);
      if (r.problems.length) {
        for (const p of r.problems) console.error(`  - ${p}`);
        fail(`nothing imported: ${r.problems.length} problem${r.problems.length === 1 ? '' : 's'} to fix first (above)`);
      }
      console.log(opts.apply ? 'imported: start the server with this DATABASE_URL'
        : 'preview only: nothing imported. Run it again with --apply to import');
    });
  },
  async config([key, value], opts) {
    if (key && !(['usernames', 'editing', 'teams', 'email-domains', 'track-people', 'track-searches'].includes(key) && value)) fail('usage: config [usernames name|email] [editing owner|open] [teams anyone|admin] [email-domains DOMAIN,...|any] [track-people on|off] [track-searches on|off]');
    await withStore(opts, (store) => {
      if (key === 'usernames') store.setUsernames(value);
      else if (key === 'editing') store.setEditing(value);
      else if (key === 'teams') store.setTeamCreation(value);
      else if (key === 'email-domains') store.setEmailDomains(value === 'any' ? '' : value);
      else if (key === 'track-people') store.setTrackPeople(value);
      else if (key === 'track-searches') store.setTrackSearches(value);
      console.log(`usernames: ${store.usernames}`);
      console.log(`email-domains: ${store.emailDomains.join(', ') || 'any'}${store.usernames === 'email' ? '' : ' (applies with email usernames)'}`);
      console.log(`editing:   ${store.editing}${store.editing === 'open' ? ' (any signed-in user can add versions to public pages)' : ' (only a page\'s owner adds versions)'}`);
      console.log(`teams:     ${store.teamCreation}${store.teamCreation === 'anyone' ? ' (any signed-in user can make a team)' : ' (only admins make teams)'}`);
      console.log(`track-people: ${store.trackPeople ? 'on (admins see who viewed which pages while signed in, and so do readers in a page\'s Activity; kept as long as the views)' : 'off'}`);
      console.log(`track-searches: ${store.trackSearches ? 'on (admins see what was searched for and what found nothing, by day, never who searched; kept 90 days)' : 'off'}`);
    });
  },
};

// --- login ------------------------------------------------------------------------
async function ask(question, fallback = '') {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try { return (await rl.question(fallback ? `${question} [${fallback}]: ` : `${question}: `)).trim() || fallback; } finally { rl.close(); }
}

/** Read a line without echoing it (a pasted token shouldn't land in the scrollback). */
function askHidden(question) {
  return new Promise((resolve) => {
    const { stdin, stdout } = process;
    stdout.write(`${question}: `);
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding('utf8');
    let s = '';
    const onData = (chunk) => {
      for (const c of chunk) {
        if (c === '\r' || c === '\n') {
          stdin.setRawMode(false);
          stdin.pause();
          stdin.off('data', onData);
          stdout.write('\n');
          return resolve(s.trim());
        }
        if (c === '\u0003') { stdout.write('\n'); process.exit(130); } // Ctrl-C
        s = c === '\u007f' ? s.slice(0, -1) : s + c; // backspace
      }
    };
    stdin.on('data', onData);
  });
}

const deployCommands = {
  async deploy(args, opts) {
    if (args[0] !== 'cloudflare') fail('usage: html-server deploy cloudflare [--name NAME] [--user NAME]  (more targets may come; any machine with Node runs `serve`)');
    const { deployCloudflare } = await import('./deploy.js');
    await deployCloudflare({ name: opts.name, user: opts.user || defaultAdminName(), fail });
  },
};

const mcpCommands = {
  async mcp() {
    const { serveStdio } = await import('./mcp.js');
    serveStdio();
    await new Promise(() => {}); // runs until the app closes stdin
  },
};

/** What the server says about installing its command line (GET /api/cli), or null: servers before 0.17 don't. */
async function cliOn(url) {
  try {
    const r = await fetch(`${url}/api/cli`);
    return r.ok ? await r.json() : null;
  } catch { return null; }
}

const accountCommands = {
  async login(args, opts) {
    const tty = process.stdin.isTTY;
    let url = opts.url || (tty ? await ask('Server URL', creds.url || FALLBACK_URL) : creds.url || FALLBACK_URL);
    url = url.replace(/\/+$/, '');
    if (!/^https?:\/\//.test(url)) url = `http://${url}`;
    const tok = (opts.token || (tty ? await askHidden('Token (typing is hidden)') : '')).trim();
    if (!tok) fail('no token given: use --token TOKEN, or run login in a terminal to be asked');
    let r;
    try { r = await fetch(`${url}/api/me`, { headers: { Authorization: `Bearer ${tok}` } }); } catch { fail(`can't reach ${url}`); }
    if (r.status === 401) fail(`that token isn't valid on ${url}; nothing saved`);
    if (!r.ok) fail(`${url} answered ${r.status}; is it an html-server?`);
    const me = await r.json();
    saveCredentials(url, tok);
    console.log(`signed in as ${me.name}${me.is_admin ? ' (admin)' : ''} on ${url}`);
    console.log(`saved to ${CREDENTIALS_FILE} (only you can read it)`);
    const cli = await cliOn(url);
    if (cli?.version && cli.version !== VERSION) {
      console.log(`this command line is ${VERSION}, the server ${cli.version}; to match it: ${cli.install}`);
    }
  },
  async logout() {
    if (!existsSync(CREDENTIALS_FILE)) return console.log('not signed in');
    rmSync(CREDENTIALS_FILE);
    console.log(`signed out of ${creds.url || 'the server'}`);
  },
};

// --- client commands -------------------------------------------------------------

/** Call the API. Returns parsed JSON, or text for non-JSON responses. */
const enc = encodeURIComponent;
const day = (t) => new Date(t * 1000).toLocaleDateString('en-CA');
const oneLine = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();

function accessLabel(a) {
  return (kindLabel(a.kind) ? ` [${a.kind}]` : '')
    + (a.role && a.role !== 'owner' ? ` [${a.role}]${a.needs_review ? ' [needs review]' : ''}` : '');
}

function runInput(opts, files) {
  if (!opts.at) fail('runs add needs the exact version you used, e.g. --at 2');
  if (opts.shared && opts.private) fail('choose either --shared or --private');
  if (opts['share-trace'] && !opts.shared) fail('--share-trace also requires --shared');
  const data = {
    version: opts.at, sha256: opts.sha256, title: opts.title, agent: opts.agent, model: opts.model, note: opts.note,
    visibility: opts.shared ? 'shared' : 'private', share_trace: !!opts['share-trace'],
  };
  for (const key of ['skill', 'prompt', 'output-page']) {
    if (opts[key] == null) continue;
    if (Array.isArray(opts[key]) && opts[key].length !== 1) fail('pin just one skill per run');
    const pin = /^(.+)@([1-9]\d*)$/.exec(key === 'skill' ? opts.skill[0] : opts[key]);
    if (!pin) fail(`--${key} needs NAME@VERSION`);
    data[key.replace('-', '_')] = { name: pin[1], version: Number(pin[2]) };
  }
  let bytes = 0;
  const file = (path) => {
    if (!existsSync(path) || !statSync(path).isFile()) fail(`no such file: ${path}`);
    bytes += statSync(path).size;
    if (bytes > MAX_BODY_BYTES) fail('run files too large');
    return { name: basename(path), base64: readFileSync(path).toString('base64') };
  };
  if (opts.trace) data.trace = file(opts.trace);
  data.outputs = (opts.output ? [opts.output, ...files] : files).map(file);
  return data;
}

function printRun(run) {
  const pins = [run.skill, run.prompt, run.output_page].filter(Boolean).map((p) => `${p.slug}@${p.version}`).join(' · ');
  console.log(`${run.id}  ${run.title.replace(/[\x00-\x1f\x7f-\x9f]/g, ' ')}  [${run.visibility}]  ${run.author}`);
  console.log(`  ${pins} · ${run.outputs.length} output file(s)${run.trace ? ` · ${run.trace.shared ? 'shared' : 'private'} trace` : ''}`);
  console.log(`  ${SERVER}${run.url}`);
}

function printList(items) {
  if (!items.length) return console.log('(nothing)');
  for (const a of items) {
    const lock = `${a.pinned ? ' [featured]' : ''}${a.visibility === 'private' ? ' [private]' : ''}${a.team ? ` [${a.visibility === 'team' ? 'only ' : ''}team ${a.team}]` : ''}`;
    console.log(`${a.slug.padEnd(40)} v${String(a.latest_version).padEnd(3)} ${String(a.views).padStart(5)} views  ${day(a.updated_at)}  ${a.owner}${lock}${accessLabel(a)}  ${a.title}`);
    if (a.snippet) console.log(' '.repeat(42) + a.snippet);
  }
}

function openInBrowser(url) {
  const cmd = { darwin: 'open', win32: 'explorer' }[process.platform] || 'xdg-open';
  try { spawn(cmd, [url], { stdio: 'ignore', detached: true }).on('error', () => console.log(url)).unref(); } catch { console.log(url); }
}

const publish = publisher('cli', api);
const printJson = (value) => console.log(JSON.stringify(value, null, 2));
/** --private, --team NAME and --team-only, as an upload's `visibility` and `team` (undefined: not asked for). */
function accessOptions(opts) {
  if (opts.private && (opts.team || opts['team-only'])) fail('--private is for you alone: leave out --team and --team-only');
  return { visibility: opts.private ? 'private' : opts['team-only'] ? 'team' : undefined, team: opts.team || undefined };
}
const printTeam = (t) => {
  console.log(`${t.name}  ${t.pages} ${t.pages === 1 ? 'page' : 'pages'}`);
  for (const f of t.folders ?? []) console.log(`  ${f.path}/${f.team_only ? '  (new pages: the team only)' : ''}`);
  for (const m of t.members) console.log(`  ${m.name}${m.role === 'maintainer' ? '  (maintainer)' : ''}`);
  if (!t.members.length) console.log('  (no members yet: team add ' + t.name + ' USER)');
};
/** --prompt, --model, --tool, --skill (repeatable) and --trace: how a version was made. */
const madeOptions = (opts) => ({ prompt: opts.prompt, model: opts.model, tool: opts.tool, skills: opts.skill, trace: opts.trace });

/** `types put NAME TEMPLATE.html TYPE.json [NOTE]`: publish a page type of your own. */
async function putTypeCommand([name, template, file, note = '', ...extra], opts) {
  if (!name || !template || !file || extra.length || !existsSync(template) || !existsSync(file)) {
    fail('usage: types put NAME TEMPLATE.html TYPE.json [NOTE] [--private | [--team NAME] [--team-only]] [--base N]');
  }
  const type = { template: readFileSync(template, 'utf8'), definition: readJson(file) };
  const a = await publish.typePage(name, type, { note, history: opts.json, base: opts.base, ...accessOptions(opts) });
  if (opts.json) return printJson(a);
  console.log(`${SERVER}${a.url} (page type, v${a.latest_version})`);
  console.log(`make a page from it: html-server new ${a.slug} NAME CONTENT.json`);
}
/** `types get NAME`: a type's template.html and type.json, written into --output (default: here). */
async function getTypeCommand([name, ...extra], opts) {
  if (!name || extra.length) fail('usage: types get NAME [--output DIR] [--version N]');
  const { template, name: _, version, latest_version: _l, owner, builtin, url, ...definition } = await getType(name, { version: opts.version, template: true });
  const dir = opts.output ?? '.';
  const files = [[join(dir, 'template.html'), template], [join(dir, 'type.json'), `${JSON.stringify(definition, null, 2)}\n`]];
  for (const [f] of files) if (existsSync(f)) fail(`${f} exists already; pick another --output folder`);
  mkdirSync(dir, { recursive: true });
  for (const [f, text] of files) writeFileSync(f, text);
  if (opts.json) return printJson({ name, version, files: files.map(([f]) => f) });
  console.log(`${files.map(([f]) => f).join(' and ')} (v${version} of ${name})`);
}
function readJson(file) {
  try { return JSON.parse(readFileSync(file, 'utf8')); } catch (e) { return fail(`${file} is not JSON: ${e.message}`); }
}
const clientCommands = {
  async runs([op, target, ...extra], opts) {
    if (!target) fail(commandHelp('runs'));
    let result;
    if (op === 'add') result = await addRun(target, runInput(opts, extra));
    else if (op === 'ls' && !extra.length) {
      result = await listRuns(target, { version: opts.at, limit: opts.limit, offset: opts.offset });
      if (opts.json) return printJson(result);
      if (!result.length) return console.log('(no runs)');
      return result.forEach(printRun);
    } else if (op === 'get' && !extra.length) {
      if (opts.file || opts.output) {
        if (!opts.file || !opts.output) fail('to download a file use --file trace|N --output PATH');
        const bytes = await runFile(target, opts.file);
        writeFileSync(opts.output, bytes, { flag: 'wx', mode: 0o600 });
        return opts.json ? printJson({ output: opts.output, size: bytes.length }) : console.log(`saved ${opts.output}`);
      }
      result = await getRun(target);
    } else if (op === 'visibility' && extra.length === 1) {
      result = await setRunVisibility(target, extra[0], opts['share-trace']);
    } else if (op === 'rm' && !extra.length) {
      result = await deleteRun(target);
      return opts.json ? printJson(result) : console.log(`deleted ${target}`);
    } else fail(commandHelp('runs'));
    (opts.json ? printJson : printRun)(result);
  },
  async trash([op, name, ...extra], opts) {
    if (extra.length || !['ls', 'restore'].includes(op) || (op === 'ls' ? name : !name)) fail('usage: trash ls | trash restore NAME');
    const result = op === 'ls' ? await listTrash() : await restorePage(name);
    if (opts.json) return printJson(result);
    if (op === 'ls') printList(result); else console.log(`${result.slug} → ${result.state}`);
  },
  async share([name, ...extra], opts) {
    const usage = 'usage: share NAME [--rotate] | share NAME --expires 7d [--views N] [--password TEXT] [--pin VERSION] [--for WHOM] | share NAME --links | share --revoke ID   [--json]';
    const limited = opts.expires != null || opts.views != null || opts.password != null || opts.pin != null;
    if (opts.revoke != null) {
      if (name || limited || !/^\d+$/.test(opts.revoke)) fail(usage);
      const result = await revokeShareLink(opts.revoke);
      return opts.json ? printJson(result) : console.log(`revoked link ${result.revoked} to ${result.page}`);
    }
    if (!name || extra.length || (limited && (opts.rotate || opts.links))) fail(usage);
    const when = (t) => (t == null ? 'never' : new Date(t * 1000).toISOString().slice(0, 16).replace('T', ' ') + 'Z');
    if (opts.links) {
      const links = await shareLinks(name);
      if (opts.json) return printJson(links);
      if (!links.length) return console.log(`no limited links to ${name}`);
      for (const l of links) {
        console.log(`${l.id}  ${l.url}\n      ${l.active ? '' : 'ran out · '}expires ${when(l.expires_at)} · ${l.views}${l.max_views != null ? ` of ${l.max_views}` : ''} views`
          + `${l.has_password ? ' · password' : ''}${l.version != null ? ` · v${l.version} only` : ''}${l.note ? ` · ${l.note}` : ''}`);
      }
      return;
    }
    if (limited) {
      const number = (v, flag) => { if (v == null) return undefined; if (!/^\d+$/.test(v)) fail(`${flag} takes a whole number`); return Number(v); };
      const link = await createShareLink(name, {
        expires_in: opts.expires, max_views: number(opts.views, '--views'), password: opts.password, version: number(opts.pin, '--pin'), note: opts.for ?? '',
      });
      if (opts.json) return printJson(link);
      console.log(link.url);
      console.error(`link ${link.id}: expires ${when(link.expires_at)}${link.max_views != null ? `, ${link.max_views} views` : ''}${link.has_password ? ', asks the password' : ''}${link.version != null ? `, v${link.version} only` : ''}`);
      return;
    }
    const result = await sharePage(name, opts.rotate);
    if (opts.json) return printJson(result);
    console.log(result.share_url);
  },
  async get([name, ...extra], opts) {
    if (!name || extra.length) fail('usage: get NAME [--output FILE] [--version N] [--json]');
    const { page, version, source } = await readPage(name, opts.version);
    if (opts.output) writeFileSync(opts.output, source, { flag: 'wx', mode: 0o600 });
    if (opts.json) return printJson({ name: page.slug, version, source: source.toString('utf8'),
      ...(isInstruction(page.kind) ? { kind: page.kind, sha256: page.sha256, run_count: page.run_count } : {}) });
    if (!opts.output) process.stdout.write(source);
  },
  async assets([op, value, ...extra], opts) {
    if (extra.length || !['ls', 'put', 'rm'].includes(op) || (op === 'ls' ? value : !value)) fail('usage: assets ls | assets put FILE [--name NAME] | assets rm NAME');
    const result = op === 'ls' ? await listAssets() : op === 'put' ? await putAsset(opts.name || basename(value), readFileSync(value)) : await deleteAsset(value);
    if (opts.json) return printJson(result);
    if (op === 'ls') for (const a of result) console.log(`${a.name}  ${a.size} B`);
    else console.log(op === 'put' ? `uploaded ${result.name}` : `deleted ${value}`);
  },
  async collaborators([op, name, ...args], opts) {
    if (!name || args.length !== ({ ls: 0, set: 2, rm: 1 })[op]) {
      fail('usage: collaborators ls NAME | collaborators set NAME USER viewer|commenter|editor | collaborators rm NAME USER');
    }
    const result = op === 'ls' ? await listCollaborators(name)
      : op === 'set' ? await setCollaborator(name, ...args) : await revokeCollaborator(name, args[0]);
    if (opts.json) return printJson(result);
    if (op === 'rm') return console.log(`removed ${result.revoked} from ${name}`);
    for (const c of op === 'ls' ? result : [result]) console.log(`${c.name}  ${c.role}`);
  },
  async reviewed([name, n, ...extra], opts) {
    if (!name || !n || extra.length) fail('usage: reviewed NAME N');
    const result = await markReviewed(name, n);
    if (opts.json) return printJson(result);
    console.log(`reviewed ${result.slug} v${result.reviewed_version}`);
  },
  async comments([op, value, ...extra], opts) {
    if (op === 'add') {
      if (!value || !extra.length) fail('usage: comments add NAME TEXT [--at N] [--quote TEXT | --reply-to ID]');
      const result = await addComment(value, extra.join(' '), opts.at, opts['reply-to'], opts.quote);
      if (opts.json) return printJson(result);
      return console.log(`posted comment ${result.id} on v${result.version}`);
    }
    if (op === 'open' && !extra.length) {
      // What's waiting on you: open comments on your own pages, or on the one named.
      const waiting = await openComments({ page: value });
      if (opts.json) return printJson(waiting);
      if (!waiting.length) return console.log(value ? `no open comments on ${value}` : 'no open comments on your pages');
      for (const c of waiting) {
        console.log(`${c.id}  ${c.page} v${c.version}${c.stale ? ` (now v${c.latest_version})` : ''}  ${c.author}: ${c.body}`);
        if (c.quote) console.log(`      on “${oneLine(c.quote)}”`);
        for (const r of c.replies) console.log(`      ↳ ${r.author}: ${r.body}`);
      }
      return;
    }
    if (extra.length || !value || !['ls', 'resolve', 'reopen'].includes(op)) fail('usage: comments open [NAME] | comments ls NAME | comments resolve ID | comments reopen ID');
    const result = op === 'ls' ? await api('GET', `/api/artifacts/${enc(value)}/comments`) : await resolveComment(value, op === 'reopen');
    if (opts.json) return printJson(result);
    if (op === 'ls') for (const c of result) console.log(`${c.id}  ${c.author}${c.resolved_at ? ' [resolved]' : ''}: ${c.body}${c.anchor ? `\n      on “${oneLine(c.anchor.quote)}”` : ''}`);
    else console.log(`comment ${value} ${op === 'resolve' ? 'resolved' : 'reopened'}`);
  },
  async put([file, note = ''], opts) {
    if (!file || !existsSync(file)) fail('usage: put FILE_OR_DIR [NOTE] [--private | [--team NAME] [--team-only]] [--name PATH] [--folder FOLDER] [--base N] [--prompt TEXT] [--model NAME] [--tool NAME] [--skill NAME]... [--trace PAGE] [--category NAME]');
    const isFolder = statSync(file).isDirectory();
    const defaultName = isFolder ? (noteSlug(basename(resolve(file))) || 'site') + '.html' : basename(file);
    const name = [opts.folder?.replace(/^\/+|\/+$/g, ''), opts.name || defaultName].filter(Boolean).join('/'); // upload to the base name, so out/page.html works
    const access = accessOptions(opts);
    if (opts.base != null && !/^\d+$/.test(opts.base)) fail('--base must be a version number');
    const source = isFolder ? { files: readBundle(file) } : readFileSync(file);
    const fields = madeOptions(opts);
    const made = Object.values(fields).some((v) => v?.length) ? fields : undefined;
    const a = await publish.page(name, source, { note, ...access, kind: opts.kind, base: opts.base, made, category: opts.category });
    console.log(`published v${a.latest_version}: ${SERVER}${a.url}`);
    console.log(`review:       ${SERVER}/review/${encodePath(a.slug)}`);
    if (made) console.log('made:         recorded how this version was made');
    if (opts.category != null) console.log(`category:     ${a.category || '(none)'}`);
    if (a.team) {
      const access = { private: 'private', team: 'only its members and admins can read it', public: 'its members can edit it' };
      console.log(`team:         ${a.team} (${access[a.visibility]})`);
    }
    if (a.visibility !== 'public' && a.share_url) console.log(`share link:   ${SERVER}${a.share_url}`);
  },
  /**
   * Bring over an existing folder of pages, e.g. from a service this replaces.
   * Each file keeps its name, so /pages/<name> (with or without .html) keeps
   * working. Safe to re-run: a file identical to the page's latest version is
   * skipped, and a changed one becomes a new version.
   */
  async visibility([name, to, ...extra], opts) {
    if (!name || !['public', 'team', 'private'].includes(to) || extra.length) fail('usage: visibility NAME public|team|private [--team NAME]');
    const a = await api('POST', `/api/artifacts/${enc(name)}/visibility?to=${to}${opts.team ? `&team=${enc(opts.team)}` : ''}`, { auth: 'required' });
    console.log(`${a.slug} → ${a.visibility}${a.visibility === 'team' ? ` (${a.team})` : ''}: ${SERVER}${a.url}`);
    if (a.visibility !== 'public' && a.share_url) console.log(`share link: ${SERVER}${a.share_url}`);
  },
  /** Teams: groups of users a page can belong to (guide/teams.md). */
  async team([op, name, who, ...extra], opts) {
    const usage = 'usage: team ls | team show TEAM | team create TEAM | team add TEAM USER [--maintainer] | team remove TEAM USER | team delete TEAM'
      + ' | team page PAGE TEAM|none | team folder FOLDER TEAM|none [--team-only] | team adopt FOLDER';
    const takes = { ls: 0, show: 1, create: 1, delete: 1, adopt: 1, add: 2, remove: 2, page: 2, folder: 2 }[op];
    if (takes == null || extra.length || [name, who].filter((x) => x != null).length !== takes) fail(usage);
    const at = name != null ? `/api/teams/${enc(name)}` : '/api/teams';
    if (op === 'folder') {
      const q = new URLSearchParams({ folder: name, to: who === 'none' ? '' : who });
      if (opts['team-only']) q.set('team_only', '1');
      const f = await api('POST', `/api/folders/team?${q}`, { auth: 'required' });
      if (opts.json) return printJson(f);
      return console.log(f.team ? `${f.folder}/ → team ${f.team}: only its members add pages there${f.team_only ? ', and new pages are theirs alone to read' : ''}` : `${f.folder}/ → no team`);
    }
    if (op === 'adopt') {
      const r = await api('POST', `/api/folders/adopt?${new URLSearchParams({ folder: name })}`, { auth: 'required' });
      if (opts.json) return printJson(r);
      for (const p of r.pages) console.log(p);
      return console.log(`${r.pages.length} of your pages in ${r.folder}/ given to team ${r.team}`);
    }
    if (op === 'page') {
      const a = await api('POST', `/api/artifacts/${enc(name)}/team?to=${who === 'none' ? '' : enc(who)}`, { auth: 'required' });
      if (opts.json) return printJson(a);
      return console.log(a.team ? `${a.slug} → team ${a.team} (${a.visibility === 'team' ? 'only its members and admins can read it' : 'its members can edit it'})` : `${a.slug} → no team (${a.visibility})`);
    }
    const result = op === 'ls' ? await api('GET', at, { auth: 'required' })
      : op === 'show' ? await api('GET', at, { auth: 'required' })
        : op === 'create' ? await api('POST', '/api/teams', { body: JSON.stringify({ name }), json: true, auth: 'required' })
          : op === 'delete' ? await api('DELETE', at, { auth: 'required' })
            : op === 'add' ? await api('PUT', `${at}/members/${enc(who)}${opts.maintainer ? '?role=maintainer' : ''}`, { auth: 'required' })
              : await api('DELETE', `${at}/members/${enc(who)}`, { auth: 'required' });
    if (opts.json) return printJson(result);
    if (op === 'ls') {
      if (!result.length) return console.log('(no teams)');
      for (const t of result) console.log(`${t.name.padEnd(24)} ${String(t.members).padStart(3)} ${t.members === 1 ? 'member ' : 'members'} ${String(t.pages).padStart(4)} ${t.pages === 1 ? 'page ' : 'pages'}  ${t.role ?? '(not a member)'}`);
    } else if (op === 'delete') console.log(`deleted team ${result.deleted}`);
    else if (op === 'remove') console.log(`${result.removed} is no longer in ${result.team}`);
    else printTeam(result);
  },
  async teams(args, opts) { return clientCommands.team(['ls', ...args], opts); },
  async types([name, ...rest], opts) {
    if (name === 'put') return putTypeCommand(rest, opts);
    if (name === 'get') return getTypeCommand(rest, opts);
    if (rest.length) fail('usage: types [TYPE] [--json] | types put NAME TEMPLATE.html TYPE.json [NOTE] | types get NAME [--output DIR]');
    const all = await listTypes();
    const one = name ? all.find((t) => t.name === name) ?? await getType(name).catch(() => null) : null;
    if (name && !one) fail(`no page type is named '${name}'; there are: ${all.map((t) => t.name).join(', ')}`);
    if (opts.json) return printJson(one ?? all);
    // One type: its example, ready to save, change and publish with `new`.
    if (one) return printJson(one.example);
    const width = Math.max(12, ...all.map((t) => t.name.length + 2));
    for (const t of all) console.log(`${t.name.padEnd(width)}${t.builtin === false ? `${t.title} (${t.owner}, v${t.version})${t.description ? `: ${t.description}` : ''}` : t.description}`);
    console.log('\n`types TYPE` prints an example of its content; `types TYPE --json` adds the schema.');
  },
  async new([type, name, ...rest], opts) {
    // --from: content made from another file; for a trace, an agent's transcript.
    if (opts.from && type !== 'trace') fail('--from reads an agent\'s transcript (Claude Code or Codex), for `new trace NAME --from SESSION.jsonl`');
    const [file, note = ''] = opts.from ? [opts.from, ...rest.slice(0, 1)] : rest;
    if (!type || !name || !file || !existsSync(file) || rest.length > (opts.from ? 1 : 2)) {
      fail('usage: new TYPE NAME CONTENT.json [NOTE] | new sheet NAME FILE.xlsx [NOTE] | new trace NAME --from SESSION.jsonl [NOTE] [--private | [--team NAME] [--team-only]]');
    }
    let content, files;
    if (type === 'sheet' && /\.xls[xm]?$/i.test(file)) {
      const { sheets, notes } = await readXlsx(readFileSync(file)).catch((e) => fail(e.message));
      content = { title: opts.title ?? basename(file).replace(/\.[^.]*$/, ''), sheets };
      for (const n of notes) console.error(`note: ${n}`);
    } else content = opts.from ? traceFromFile(file, { title: opts.title }) : readJson(file);
    // A trace keeps its long fields, sub-agents and pictures in files beside the page.
    if (type === 'trace') ({ content, files } = packTrace(content));
    const a = await publish.fromType(name, type, content, { files, note, ...accessOptions(opts) });
    if (a.latest_version !== 1) console.log(`'${a.slug}' was there already: this is its v${a.latest_version}`);
    console.log(`${SERVER}${a.url} (${a.type}, v${a.latest_version})`);
    if (a.visibility !== 'public' && a.share_url) console.log(`share link: ${SERVER}${a.share_url}`);
    if (files?.length) console.log(`with ${files.length} file${files.length === 1 ? '' : 's'} of details beside it`);
  },
  /** `trace SESSION.jsonl`: a transcript's trace content, printed, to read (or trim) before publishing it. */
  async trace([file, ...extra], opts) {
    if (!file || !existsSync(file) || extra.length) fail('usage: trace SESSION.jsonl [--title TEXT]  (then: new trace NAME CONTENT.json, or new trace NAME --from SESSION.jsonl)');
    printJson(traceFromFile(file, { title: opts.title }));
  },
  async content([op, name, file, note = ''], opts) {
    if (!['get', 'put'].includes(op) || !name || (op === 'put' ? !file || !existsSync(file) : file)) {
      fail('usage: content get NAME [--json] | content put NAME CONTENT.json [NOTE] [--base N] [--upgrade]');
    }
    if (op === 'get') {
      const page = await pageContent(name);
      return printJson(opts.json ? page : page.content);
    }
    const a = await publish.updateContent(name, readJson(file), { note, base: opts.base, upgrade: opts.upgrade });
    console.log(`${SERVER}${a.url} (${a.type}${isBuiltInName(a.type) ? '' : ` v${a.type_version}`}, v${a.latest_version})`);
  },
  async cp([from, to]) {
    if (!from || !to) fail('usage: cp FROM TO (a full page path, or a folder ending in /)');
    if (to.endsWith('/')) to += from.split('/').at(-1);
    to = to.replace(/^\/+/, '');
    const a = await api('POST', `/api/artifacts/${encodeURIComponent(from)}/duplicate?summary=1`, { body: JSON.stringify({ to }), auth: 'required', json: true });
    console.log(`${from} → ${SERVER}${a.url} (your own private copy, at v1)`);
    console.log(`share link: ${SERVER}${a.share_url}`);
  },
  async mv([from, to]) {
    if (!from || !to) fail('usage: mv FROM TO (a full page path, or a folder ending in /)');
    if (to.endsWith('/')) to += from.split('/').at(-1);
    to = to.replace(/^\/+/, '');
    const { results } = await api('POST', '/api/moves', { body: JSON.stringify({ moves: [{ from, to }] }), auth: 'required', json: true });
    console.log(`${from} → ${SERVER}${results[0].url} (old links still work)`);
  },

  async import([dir], opts) {
    if (!dir || !existsSync(dir) || !statSync(dir).isDirectory()) fail('usage: import DIR [--private | --team NAME [--team-only]]');
    const access = accessOptions(opts);
    const files = readdirSync(dir).filter((f) => /\.html$/i.test(f) && statSync(join(dir, f)).isFile()).sort();
    if (!files.length) fail(`no .html files in ${dir}`);
    const count = { imported: 0, updated: 0, unchanged: 0, failed: 0 };
    for (const f of files) {
      const body = readFileSync(join(dir, f));
      const sha = createHash('sha256').update(body).digest('hex');
      try {
        let latest = null;
        try { latest = (await api('GET', `/api/artifacts/${enc(f)}`)).versions.at(-1); } catch (e) {
          if (e.message !== 'no such artifact') throw e;
        }
        if (latest?.sha256 === sha) { count.unchanged++; continue; }
        // Who reads a page is set when it is made: a page that exists keeps its own (as sync does).
        const a = await publish.page(f, body, latest ? { note: 'imported (changed)' } : { note: 'imported', ...access });
        count[latest ? 'updated' : 'imported']++;
        console.log(`${latest ? 'updated ' : 'imported'}  ${SERVER}${a.url}`);
      } catch (e) {
        count.failed++;
        console.error(`failed    ${f}: ${e.message}`);
      }
    }
    console.log(Object.entries(count).filter(([, n]) => n).map(([k, n]) => `${n} ${k}`).join(', '));
    if (count.failed) process.exitCode = 1;
  },
  /** How a page's latest version was made: show it, or set it from the options. */
  async made([name, ...extra], opts) {
    if (!name || extra.length) fail('usage: made NAME [--prompt TEXT] [--model NAME] [--tool NAME] [--skill NAME]... [--trace PAGE]');
    const set = await setMade(name, madeOptions(opts));
    const made = set ? set.made : (await api('GET', `/api/artifacts/${enc(name)}`)).made;
    if (!made) return console.log(`nobody has said how ${name} was made`);
    for (const k of ['model', 'tool', 'skills', 'trace', 'prompt']) {
      if (made[k]) console.log(k === 'prompt' ? `prompt:\n${made[k]}` : `${`${k}:`.padEnd(8)}${[].concat(made[k]).join(', ')}`);
    }
  },
  async pin([name]) {
    if (!name) fail('usage: pin NAME');
    const a = await api('POST', `/api/artifacts/${enc(name)}/pin`, { auth: 'required' });
    console.log(`${a.slug} is featured at the top of ${SERVER}/`);
  },
  async unpin([name]) {
    if (!name) fail('usage: unpin NAME');
    const a = await api('DELETE', `/api/artifacts/${enc(name)}/pin`, { auth: 'required' });
    console.log(`${a.slug} is no longer featured`);
  },
  async tag([op, tag, ...names]) {
    if (!['add', 'rm'].includes(op) || !tag || !names.length) fail('usage: tag add|rm TAG NAME...');
    const body = JSON.stringify({ pages: names, [op === 'add' ? 'add' : 'remove']: [tag] });
    const { results } = await api('POST', '/api/tags', { body, auth: 'required', json: true });
    let failed = 0;
    for (const r of results) {
      if (r.error) { failed++; console.error(`failed  ${r.slug}: ${r.error}`); } else console.log(`${r.slug.padEnd(40)} ${r.tags.join(', ') || '(no tags)'}`);
    }
    if (failed) process.exitCode = 1;
  },
  /** The site's webhooks (an admin's): what is told to Slack, Discord, ntfy or any address when pages are published, commented on or opened by a limited link. */
  async webhooks([op = 'ls', value, ...extra], opts) {
    const usage = 'usage: webhooks [ls] | webhooks add URL [--events page.published,comment.added,link.opened] [--all-pages] [--format json|slack|discord|text] [--secret TEXT] | webhooks test ID | webhooks rm ID   [--json]';
    if (extra.length || !['ls', 'add', 'rm', 'test'].includes(op) || (op === 'ls') === (value != null)) fail(usage);
    const send = (method, path, body) => api(method, path, { auth: 'required', ...(body ? { body: JSON.stringify(body), json: true } : {}) });
    const line = (h) => `${h.id}  ${h.url}\n          ${h.events.join(', ')} · ${h.scope === 'all' ? 'every page' : 'public pages'} · ${h.format}${h.signed ? ' · signed' : ''}`
      + (h.last ? `\n          last: ${h.last.event} at ${h.last.at} → ${h.last.error ?? h.last.status}` : '');
    if (op === 'ls') {
      const hooks = await send('GET', '/api/webhooks');
      if (opts.json) return printJson(hooks);
      return console.log(hooks.length ? hooks.map(line).join('\n') : 'no webhooks: add one with `html-server webhooks add URL`');
    }
    const result = op === 'add' ? await send('POST', '/api/webhooks', {
      url: value, ...(opts.events ? { events: opts.events.split(',').map((e) => e.trim()).filter(Boolean) } : {}),
      ...(opts['all-pages'] ? { scope: 'all' } : {}), ...(opts.format ? { format: opts.format } : {}), ...(opts.secret ? { secret: opts.secret } : {}),
    }) : await send(op === 'rm' ? 'DELETE' : 'POST', `/api/webhooks/${enc(value)}${op === 'test' ? '/test' : ''}`);
    if (opts.json) return printJson(result);
    if (op === 'add') console.log(`added\n${line(result)}`);
    else if (op === 'rm') console.log(`removed webhook ${result.deleted}`);
    else if (result.error) fail(`the webhook did not take it: ${result.error}`);
    else console.log(`sent: answered ${result.status}`);
  },
  /**
   * The site's categories: list them; `add NAME [DESCRIPTION]` and `rm NAME` change the
   * list (an admin); `set PAGE [NAME]` puts a page in one, or in none.
   */
  async categories([op, name, ...rest], opts) {
    if (op === 'set') {
      if (!name || rest.length > 1) fail('usage: categories set PAGE [CATEGORY]');
      const r = await setCategory(name, rest[0] ?? '');
      return console.log(`${r.slug}: ${r.category || '(no category)'}`);
    }
    if (op === 'add' || op === 'rm') {
      if (!name || (op === 'rm' && rest.length)) fail('usage: categories add NAME [DESCRIPTION] | categories rm NAME');
      const list = (await siteCategories()).map(({ name: n, description }) => ({ name: n, description })).filter((c) => c.name !== name.toLowerCase());
      if (op === 'add') list.push({ name, description: rest.join(' ') });
      await api('PUT', '/api/categories', { body: JSON.stringify({ categories: list }), json: true, auth: 'required' });
    } else if (op) fail('usage: categories [add NAME [DESCRIPTION] | rm NAME | set PAGE [CATEGORY]]');
    const list = await siteCategories();
    if (opts.json) return printJson(list);
    if (!list.length) return console.log('(no categories listed: an admin adds one with `categories add NAME "what belongs in it"`)');
    for (const c of list) console.log(`${c.name.padEnd(22)} ${String(c.pages).padStart(4)}  ${c.description}`);
  },
  async tags(args, opts) {
    const tags = await api('GET', '/api/tags');
    if (opts.json) return printJson(tags);
    if (!tags.length) return console.log('(no tags)');
    for (const t of tags) console.log(`${t.tag.padEnd(30)} ${t.count}`);
  },
  async history([name], opts) {
    if (!name) fail('usage: history NAME');
    const a = await api('GET', `/api/artifacts/${enc(name)}`);
    if (opts.json) return printJson(a);
    console.log(`${a.slug} — ${a.title} (owner: ${a.owner})`);
    for (const v of a.versions.slice().reverse()) {
      const when = new Date(v.created_at * 1000).toLocaleString('en-CA', { dateStyle: 'short', timeStyle: 'short' });
      const cur = v.n === a.latest_version ? ' (current)' : '';
      console.log(`  v${String(v.n).padEnd(4)} ${when}  ${v.author.padEnd(16)} ${v.note}${cur}`);
    }
    console.log(`changes: html-server diff ${a.slug} FROM TO   ·   ${SERVER}/history/${encodePath(a.slug)}`);
  },
  /**
   * Bring a Markdown knowledge base in, one way: Quartz, Obsidian, or any folder of
   * notes. Every .md, .ipynb (and .html) file under DIR becomes a page named after its file the
   * way Quartz does it, so [[wikilinks]] resolve; images and PDFs become assets that
   * notes embed. Unchanged files are skipped and changed ones become new versions, so
   * it's safe to re-run after every edit. Drafts (draft: true / publish: false) are left
   * out. In a git checkout, each new version's note is the last commit to touch it.
   *
   * Given a Quartz repo (a quartz.config.* next to content/), it syncs content/ and
   * honours the config's ignorePatterns. A folder's index.md is that folder's page.
   * A knowledge bundle (Open Knowledge Format: its root index.md declares okf_version, or
   * --okf) is synced as one: index.md and log.md are its listings and history, not concepts.
   * --prune trashes pages that came from this folder but whose file is gone (only
   * those: pages uploaded any other way are never touched). --install-hook adds git
   * hooks so every commit and pull re-syncs in the background.
   */
  async sync([dir], opts) {
    const { FolderSync, SyncError } = await import('./sync.js');
    const { syncRemote } = await import('./sync-remote.js');
    try {
      const sync = new FolderSync(dir, { remote: syncRemote(api), onEvent: printSyncEvent, cacheDir: join(HOME_DIR, 'sync-cache') });
      if (opts['install-hook']) return installHook(resolve(dir), opts);
      const { counts, flat, dryRun } = await sync.run({
        ...accessOptions(opts), folder: opts.folder, prune: opts.prune,
        dryRun: opts['dry-run'], migratePaths: opts['migrate-paths'], okf: opts.okf || undefined,
      });
      console.log(`${dryRun ? '(dry run) ' : ''}${Object.entries(counts).filter(([, n]) => n).map(([k, n]) => `${n} ${k}`).join(', ') || 'nothing to do'}`);
      if (flat.length) {
        const one = flat.length === 1;
        console.log(`${flat.length} ${one ? 'page has a flat address' : 'pages have flat addresses'} from before folders (${one ? '' : 'e.g. '}${flat[0][0]}, for ${flat[0][1]}): `
          + `sync --migrate-paths moves ${one ? 'it' : 'them'}; old links keep working`);
      }
      if (counts.failed) process.exitCode = 1;
    } catch (e) { if (e instanceof SyncError) fail(e.message); throw e; }
  },
  async ls(args, opts) {
    const q = new URLSearchParams({ limit: '500' });
    for (const key of ['folder', 'team', 'scope', 'kind', 'sort']) if (opts[key]) q.set(key, opts[key]);
    (opts.json ? printJson : printList)(await api('GET', `/api/artifacts?${q}`));
  },
  async search(words, opts) {
    if (!words.length) fail('usage: search WORDS... [--scope shared|review] [--folder FOLDER] [--tag TAG] [--concept-type TYPE] [--owner USER] [--team NAME] [--sort S] [--any] [--limit N] [--offset N] [--excerpts N] [--json]');
    const q = new URLSearchParams({ q: words.join(' ') });
    for (const k of ['tag', 'folder', 'sort', 'owner', 'team', 'scope', 'kind', 'limit', 'offset', 'excerpts']) if (opts[k]) q.set(k, opts[k]);
    if (opts.any) q.set('match', 'any');
    if (opts['concept-type']) q.set('concept_type', opts['concept-type']);
    const r = await api('GET', `/api/search?${q}`);
    if (opts.json) return console.log(JSON.stringify(r, null, 2));
    if (!r.results.length) return console.log(r.total ? `no matches on this page (${r.total} total)` : 'no matches');
    for (const a of r.results) {
      console.log(`${a.title_highlight || a.title}${accessLabel(a)}`);
      console.log(`  ${SERVER}${a.url}  ·  ${a.concept_type ? `${a.concept_type}  ·  ` : ''}v${a.latest_version}${a.tags.length ? `  ·  ${a.tags.join(', ')}` : ''}`);
      if (a.excerpts?.length) for (const e of a.excerpts) console.log(`  ${e}`);
      else if (a.snippet) console.log(`  ${a.snippet}`);
    }
    for (const e of r.expanded ?? []) console.log(`"${e.word}" also matched: ${e.matched.join(', ')}`);
    if (r.match === 'any' && !opts.any) console.log('no page has every word; these have some of them');
    const last = r.offset + r.count;
    console.log(r.total > r.count ? `${r.offset + 1}-${last} of ${r.total} matches${last < r.total ? ` (--offset ${last} for more)` : ''}` : `${r.count} match${r.count === 1 ? '' : 'es'}`);
  },
  async find(words, opts) {
    if (!words.length) fail('usage: find WORDS... [--scope shared|review]');
    const q = new URLSearchParams({ q: words.join(' ') });
    if (opts.scope) q.set('scope', opts.scope);
    if (opts.kind) q.set('kind', opts.kind);
    (opts.json ? printJson : printList)(await api('GET', `/api/artifacts?${q}`));
  },
  async open([name]) { if (!name) fail('usage: open NAME'); openInBrowser(`${SERVER}/pages/${encodePath(name)}`); },
  async review([name]) { if (!name) fail('usage: review NAME'); openInBrowser(`${SERVER}/review/${encodePath(name)}`); },
  async diff([name, from, to, ...extra], opts) {
    if (!name || extra.length || (from != null && to == null)) fail('usage: diff NAME [FROM TO] [--source | --claims | --files | --file PATH]');
    const diff = await diffVersions(name, { from, to, source: opts.source, claims: opts.claims, files: opts.files, file: opts.file });
    if (opts.claims) {
      if (opts.json) return printJson(diff);
      console.log('v' + diff.from + ' → v' + diff.to + '  ' + diff.review_url);
      if (diff.root.before !== diff.root.after) console.log('Main claim', diff.root.before, '→', diff.root.after);
      else if (!diff.changes.length) console.log('No claim changes.');
      for (const change of diff.changes) {
        console.log(change.status, change.id, '·', change.title);
        for (const field of change.fields) console.log('  ', field.field, field.before ?? '—', '→', field.after ?? '—');
        if (change.unchanged != null) console.log('   Unchanged result', change.unchanged);
        if (change.files.length) console.log('   Updated files', change.files.join(', '));
        if (change.inputs.length) console.log('   Changed inputs', change.inputs.join(', '));
      }
      if (diff.run.length) console.log('Run metadata changed for', diff.run.length, 'claims.');
      return;
    }
    if (opts.files) {
      if (opts.json) return printJson(diff);
      console.log(`v${diff.from} → v${diff.to}  ${diff.visual_url}`);
      if (!diff.files.length) return console.log(diff.bundled ? 'No files changed.' : 'No bundled files.');
      for (const f of diff.files) console.log(`${f.status.padEnd(10)}${f.path}`);
      return;
    }
    if (opts.json) return printJson({ name, diff });
    process.stdout.write(diff || '(no differences)\n');
  },
  async restore([name, n]) {
    if (!name || !n) fail('usage: restore NAME N');
    const a = await restoreVersion(name, n);
    console.log(`v${a.latest_version} is now a copy of v${n}`);
  },
  async data([op, name, key, json, ...extra], opts) {
    const scope = opts.scope || 'shared';
    const usage = 'usage: data ls NAME | data get NAME KEY | data set NAME KEY JSON | data rm NAME [KEY]   [--scope shared|each|mine] [--json]';
    if (extra.length || !name || !['ls', 'get', 'set', 'rm'].includes(op) || (op === 'ls' && key) || (['get', 'set'].includes(op) && !key) || (op === 'set') !== (json != null)) fail(usage);
    if (op === 'set') {
      let value;
      try { value = JSON.parse(json); } catch { fail(`the value must be JSON, e.g. '"text"', 12 or '{"a": 1}'`); }
      const item = await setPageData(name, key, value, { scope, ifRev: opts.base != null ? Number(opts.base) : undefined });
      return opts.json ? printJson(item) : console.log(`${key} set (rev ${item.rev})`);
    }
    if (op === 'rm') {
      const r = await deletePageData(name, key, { scope });
      return opts.json ? printJson(r) : console.log(`deleted ${r.deleted} ${r.deleted === 1 ? 'value' : 'values'}`);
    }
    const items = await pageData(name, { scope, key });
    if (opts.json || op === 'get') return printJson(op === 'get' && scope !== 'each' ? items[0]?.value ?? null : items);
    for (const i of items) console.log(`${i.key}${i.by ? `  [${i.by}]` : ''}  ${JSON.stringify(i.value)}`);
  },
  async views([name]) {
    if (!name) fail('usage: views NAME');
    console.log(JSON.stringify(await api('GET', `/api/artifacts/${enc(name)}/views`, { auth: 'required' }), null, 2));
  },
  async rm([name], opts) {
    if (!name) fail('usage: rm NAME [--purge]');
    const a = await api('DELETE', `/api/artifacts/${enc(name)}${opts.purge ? '?purge=1' : ''}`, { auth: 'required' });
    console.log(`${a.slug} → ${a.state}`);
  },
  async 'claim-link'([name]) {
    if (!name) fail('usage: claim-link NAME');
    const c = await api('POST', `/api/users/${encodeURIComponent(name)}/claim`, { auth: 'required' });
    if (c.created) console.error(`made user '${c.name}'`);
    console.log(`${SERVER}${c.claim_path}`);
    console.error(`works once, until ${new Date(c.expires_at * 1000).toLocaleTimeString()}; it shows ${c.name} a new token, which replaces any old one`);
  },
  async whoami(args, opts) {
    const me = await api('GET', '/api/me', { auth: 'required' });
    if (opts.json) return printJson({ ...me, server: SERVER });
    console.log(`${me.name}${me.is_admin ? ' (admin)' : ''} on ${SERVER}`);
  },
};

// --- sync helpers -----------------------------------------------------------------------
/** Translate workflow events into the CLI's existing output. */
function printSyncEvent(e) {
  if (e.type === 'quartz') return console.log(`Quartz repo: syncing content/${e.ignore.length ? `, ignoring ${e.ignore.join(', ')}` : ''}`);
  if (e.type === 'okf') return console.log(`Knowledge bundle (OKF${e.version ? ` ${e.version}` : ''}): index.md and log.md are listings and history, not concepts`);
  if (e.type === 'symlink') return console.log(`skipped   ${e.path} (symlink)`);
  if (e.type === 'duplicate') return console.error(`skipped   ${e.path}: same page name as ${e.previous} (${e.name}); rename one`);
  if (e.type === 'failure') return console.error(`failed    ${e.trashing ? 'trashing ' : ''}${e.path}: ${e.error.message}`);
  const planned = { new: 'would add', updated: 'would update', renamed: 'would rename', moved: 'would move', trashed: 'would trash' };
  const what = e.dryRun ? planned[e.action] || e.action : e.action;
  const extra = e.url ? ` → ${SERVER}${e.url}${e.renamedFrom ? ` (was ${e.renamedFrom})` : ''}`
    : e.target ? ` → ${e.target}` : e.action === 'trashed' && !e.dryRun ? ' (its file is gone; restorable)' : '';
  console.log(`${what.padEnd(9)} ${e.path}${extra}`);
}

/** Git hooks in the repo holding DIR, so each commit and pull re-syncs it (in the background). */
function installHook(root, opts) {
  let hooks;
  try { hooks = execFileSync('git', ['-C', root, 'rev-parse', '--path-format=absolute', '--git-path', 'hooks'], { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim(); } catch {
    fail(`${root} isn't in a git repository`);
  }
  const MARK = '# html-server sync hook';
  const quote = (arg) => `'${arg.replace(/'/g, `'\\''`)}'`;
  const log = resolve(HOME_DIR, 'sync.log');
  const cmd = [process.execPath, fileURLToPath(import.meta.url), 'sync', root, '--prune', ...(opts.private ? ['--private'] : []), ...(opts.team ? ['--team', opts.team] : []), ...(opts['team-only'] ? ['--team-only'] : []), ...(opts.folder ? ['--folder', opts.folder] : []), ...(opts.okf ? ['--okf'] : [])]
    .map(quote).join(' ');
  const script = `#!/bin/sh\n${MARK} (installed by html-server ${VERSION}; delete this file to stop)\n(${cmd} >> ${quote(log)} 2>&1 &)\n`;
  mkdirSync(dirname(log), { recursive: true, mode: 0o700 });
  mkdirSync(hooks, { recursive: true });
  for (const name of ['post-commit', 'post-merge']) {
    const f = join(hooks, name);
    if (existsSync(f) && !readFileSync(f, 'utf8').includes(MARK)) {
      console.error(`${f} already exists and isn't ours; add this line to it yourself:\n  ${cmd} &`);
      process.exitCode = 1;
      continue;
    }
    writeFileSync(f, script, { mode: 0o755 });
    chmodSync(f, 0o755);
    console.log(`installed ${f}`);
  }
  console.log(`Each commit and pull now runs: html-server sync ${root} --prune (log: ${log})`);
}

export async function main(argv) {
  // A flag given without its value (`--sandbox-allow` alone): say what it takes.
  const bare = argv.findIndex((a, i) => a === '--sandbox-allow' && (i === argv.length - 1 || argv[i + 1].startsWith('-')));
  if (bare !== -1) {
    const { SANDBOX_TOKENS } = await import('./config.js');
    fail(`--sandbox-allow needs a permission, e.g. --sandbox-allow allow-downloads. Valid: ${SANDBOX_TOKENS.join(', ')}.`
      + ' (Links pages open in a new tab, such as Jira, already work without it.)');
  }
  const options = {
    db: { type: 'string' }, // DEFAULT_DB unless given: given, it can't go with DATABASE_URL
    host: { type: 'string', default: DEFAULT_HOST },
    'sandbox-allow': { type: 'string', multiple: true },
    sort: { type: 'string' },
    port: { type: 'string', default: String(DEFAULT_PORT) },
    admin: { type: 'boolean', default: false },
    'claims-only': { type: 'boolean', default: false },
    save: { type: 'boolean', default: false },
    private: { type: 'boolean', default: false },
    team: { type: 'string' },
    'team-only': { type: 'boolean', default: false },
    maintainer: { type: 'boolean', default: false },
    purge: { type: 'boolean', default: false },
    source: { type: 'boolean', default: false },
    claims: { type: 'boolean', default: false },
    files: { type: 'boolean', default: false },
    file: { type: 'string' },
    name: { type: 'string' },
    folder: { type: 'string' },
    scope: { type: 'string' },
    kind: { type: 'string' },
    agent: { type: 'string' },
    note: { type: 'string' },
    'output-page': { type: 'string' },
    sha256: { type: 'string' },
    shared: { type: 'boolean' },
    'share-trace': { type: 'boolean' },
    at: { type: 'string' },
    quote: { type: 'string' },
    'reply-to': { type: 'string' },
    'migrate-paths': { type: 'boolean', default: false },
    okf: { type: 'boolean', default: false },
    'concept-type': { type: 'string' },
    base: { type: 'string' },
    category: { type: 'string' }, //        put: one of the site's categories
    prompt: { type: 'string' }, //          how a version was made: put and made
    model: { type: 'string' },
    tool: { type: 'string' },
    skill: { type: 'string', multiple: true },
    trace: { type: 'string' },
    keep: { type: 'string' },
    tag: { type: 'string' },
    owner: { type: 'string' },
    limit: { type: 'string' },
    offset: { type: 'string' },
    excerpts: { type: 'string' },
    any: { type: 'boolean', default: false },
    'dry-run': { type: 'boolean', default: false },
    prune: { type: 'boolean', default: false },
    'install-hook': { type: 'boolean', default: false },
    apply: { type: 'boolean', default: false },
    preview: { type: 'boolean', default: false },
    'replace-telemetry': { type: 'boolean', default: false },
    output: { type: 'string' },
    from: { type: 'string' },
    title: { type: 'string' },
    rotate: { type: 'boolean', default: false },
    expires: { type: 'string' }, //         share: a limited link
    views: { type: 'string' },
    password: { type: 'string' },
    pin: { type: 'string' },
    for: { type: 'string' },
    links: { type: 'boolean', default: false },
    events: { type: 'string' }, //          webhooks add
    'all-pages': { type: 'boolean', default: false },
    format: { type: 'string' },
    secret: { type: 'string' },
    revoke: { type: 'string' },
    upgrade: { type: 'boolean', default: false },
    json: { type: 'boolean', default: false },
    url: { type: 'string' },
    token: { type: 'string' },
    user: { type: 'string' },
    help: { type: 'boolean', short: 'h', default: false },
    version: { type: 'boolean', short: 'v', default: false },
  };
  // Read the command while respecting preceding global option values. Only get
  // interprets --version/-v as a source version; elsewhere it prints our version.
  let command;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--') { command = argv[i + 1]; break; }
    if (!arg.startsWith('-')) { command = arg; break; }
    const key = arg.replace(/^-+/, '').split('=')[0];
    if (options[key]?.type === 'string' && !arg.includes('=')) i++;
  }
  // `types get NAME --version N` reads one too.
  const sub = command === 'types' ? argv.slice(argv.indexOf('types') + 1).find((x) => !x.startsWith('-')) : null;
  if (command === 'get' || sub === 'get') options.version = { type: 'string', short: 'v' };
  const { values: opts, positionals } = parseArgs({ args: argv, allowPositionals: true, options });
  opts.dbGiven = opts.db != null;
  opts.db ??= DEFAULT_DB;
  const [cmd, ...args] = positionals;
  if ((opts.version && cmd !== 'get' && !(cmd === 'types' && args[0] === 'get')) || cmd === 'version') return console.log(VERSION);
  const run = serverCommands[cmd] || deployCommands[cmd] || accountCommands[cmd] || mcpCommands[cmd] || clientCommands[cmd];
  if (cmd === 'help' && args[0]) return console.log(commandHelp(args[0]));
  if (run && opts.help) return console.log(commandHelp(cmd));
  if (!run || opts.help) {
    console.log(USAGE);
    if (cmd && !run && cmd !== 'help') process.exitCode = 2;
    return;
  }
  setClient(`cli/${cmd}`); // labels this run's requests for the server's usage stats
  await run(args, opts);
}

/**
 * One command's lines from USAGE (`html-server help sync`, `html-server sync --help`):
 * its usage line, the lines continuing it, and the footer. Unknown: the whole usage.
 */
export function commandHelp(name) {
  const lines = USAGE.split('\n');
  const starts = (l) => new RegExp(`^  (\\S+ \\S+ \\| )?${name.replace(/[^\w-]/g, '')}( |$)`).test(l) || l.includes(`| ${name} `);
  const at = lines.findIndex(starts);
  if (at === -1) return USAGE;
  const out = [`html-server ${lines[at].trim()}`];
  for (let i = at + 1; i < lines.length && /^ {10,}\S/.test(lines[i]); i++) out.push(`  ${lines[i].trim()}`);
  return `${out.join('\n')}\n\nAll commands: html-server --help`;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === (await import('node:fs')).realpathSync(process.argv[1])) {
  main(process.argv.slice(2)).catch((e) => {
    // CLI mistakes and server errors get one line, not a stack trace.
    console.error(`error: ${e instanceof CliError || e.status || e.code?.startsWith('ERR_PARSE_ARGS_') ? e.message : e.stack}`);
    process.exit(1);
  });
}
