// node scripts/bench-sync.js [file count] [--git] [--no-delay]
// Real files, adapter and loopback HTTP server with disposable in-memory SQLite.
// Add one simulated 50 ms round trip per request unless measuring counts only.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { makeServer } from '../src/server.js';
import { Store } from '../src/store.js';
import { FolderSync } from '../src/sync.js';
import { syncRemote } from '../src/sync-remote.js';

const n = Number(process.argv.slice(2).find((a) => !a.startsWith('--')) ?? 10_000);
assert.ok(Number.isSafeInteger(n) && n >= 100);
const latency = process.argv.includes('--no-delay') ? 0 : 50;
const git = process.argv.includes('--git');
const dir = mkdtempSync(join(tmpdir(), 'bench-sync-'));
const root = join(dir, 'notes'), cacheDir = join(dir, 'cache');
const file = (i) => `group-${Math.floor(i / 100)}/Note-${i}.md`;
const renamed = (i) => file(i).replace('Note-', 'Report-');
const moved = (i) => renamed(i).replace('group-', 'archive-');
const store = new Store(':memory:'), server = makeServer(store, { accessLog() {} });
const token = store.createUser('bench');

async function run(scenario, expected) {
  let requests = 0, individual = 0, bulk = 0, puts = 0, moves = 0, deletes = 0, active = 0, peak = 0;
  const trace = join(dir, scenario + '.trace');
  if (git) process.env.GIT_TRACE2_EVENT = trace;
  async function api(method, path, { body, json } = {}) {
    requests++;
    if (method === 'PUT') puts++;
    if (method === 'DELETE') deletes++;
    if (path === '/api/sync/moves') moves++;
    if (method === 'GET' && path.startsWith('/api/artifacts/')) individual++;
    if (path === '/api/sync/lookup') bulk++;
    peak = Math.max(peak, ++active);
    try {
      if (latency) await delay(latency);
      const headers = { Authorization: 'Bearer ' + token };
      if (json) headers['Content-Type'] = 'application/json';
      const response = await fetch(`http://127.0.0.1:${server.address().port}${path}`, { method, body, headers });
      const result = await response.json();
      if (!response.ok) throw Object.assign(new Error(result.error), { status: response.status });
      return result;
    } finally { active--; }
  }
  const start = performance.now();
  const { counts } = await new FolderSync(root, { remote: syncRemote(api), cacheDir,
    onEvent(e) { if (e.type === 'failure') throw e.error; } }).run({ prune: true });
  const elapsed_ms = Math.round(performance.now() - start);
  assert.deepEqual(counts, { new: 0, updated: 0, renamed: 0, moved: 0, unchanged: 0, skipped: 0, failed: 0, trashed: 0, ...expected });
  assert.equal(store.one("SELECT COUNT(*) AS n FROM artifacts WHERE state = 'active'").n, n - (expected.trashed ?? 0));
  const row = { scenario, requests, individual, bulk, puts, moves, deletes, peak, elapsed_ms };
  if (git) {
    let events = '';
    try { events = readFileSync(trace, 'utf8'); } catch { /* no git calls */ }
    row.git = (events.match(/"event":"start"/g) ?? []).length;
  }
  console.log(JSON.stringify(row));
  return row;
}

const pages = () => new Map(store.all('SELECT slug, id, path, share_id, latest_version FROM artifacts').map((p) => [p.slug, p]));
const history = () => store.all('SELECT artifact_id, n, sha256, base_path, note FROM versions ORDER BY artifact_id, n');

// Verify every binding and historical version outside the timer. Also exercise
// the HTTP redirect, including version selection, through each old address.
async function verifyMoves(before, versions, current, old, stats) {
  assert.equal(stats.puts + stats.deletes + stats.individual, 0);
  assert.equal(stats.moves, Math.ceil(n / 500));
  if (git) assert.equal(stats.git, 0);
  const after = pages();
  assert.equal(after.size, n);
  assert.deepEqual(history(), versions);
  const redirects = new Map(store.all('SELECT path, artifact_id FROM page_addresses').map((p) => [p.path, p.artifact_id]));
  assert.equal(redirects.size, old.length * n);
  assert.equal(store.one('SELECT COUNT(*) AS n FROM moves').n, old.length * n);
  for (let i = 0; i < n; i++) {
    const original = before.get(file(i)), page = after.get(current(i));
    assert.equal(page.id, original.id);
    assert.equal(page.path, current(i));
    assert.equal(page.share_id, original.share_id);
    assert.equal(page.latest_version, original.latest_version);
    for (const path of old) assert.equal(redirects.get(path(i)), page.id);
  }
  for (const i of [0, Math.floor(n / 2), n - 1]) {
    for (const path of old) {
      const response = await fetch(`http://127.0.0.1:${server.address().port}/${path(i)}?v=1`, { redirect: 'manual' });
      assert.equal(response.status, 302);
      assert.equal(response.headers.get('location'), '/' + current(i) + '?v=1');
      await response.arrayBuffer();
    }
  }
}

try {
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  console.log(JSON.stringify({ files: n, latency_ms: latency, git, node: process.version, sqlite: process.versions.sqlite }));
  for (let i = 0; i < n; i++) {
    if (i % 100 === 0) mkdirSync(join(root, 'group-' + i / 100), { recursive: true });
    writeFileSync(join(root, file(i)), '# Note ' + i + '\n');
  }
  if (git) {
    process.env.GIT_CONFIG_GLOBAL = '/dev/null';
    process.env.GIT_CONFIG_NOSYSTEM = '1';
    const cmd = (...args) => execFileSync('git', ['-C', root, ...args]);
    cmd('init', '-q');
    cmd('add', '.');
    cmd('-c', 'user.name=Benchmark', '-c', 'user.email=bench@example.com', 'commit', '-qm', 'Initial import');
  }
  await run('initial', { new: n });
  await run('no-op', { unchanged: n });
  const changed = Math.round(n / 100);
  for (let i = 0; i < changed; i++) writeFileSync(join(root, file(i)), '# Edit ' + i + '\n');
  await run('1% changed', { updated: changed, unchanged: n - changed });
  const before = pages(), versions = history();
  for (let i = 0; i < n; i++) renameSync(join(root, file(i)), join(root, renamed(i)));
  await verifyMoves(before, versions, renamed, [file], await run('filename changes', { renamed: n }));
  for (let g = 0; g < Math.ceil(n / 100); g++) renameSync(join(root, 'group-' + g), join(root, 'archive-' + g));
  await verifyMoves(before, versions, moved, [file, renamed], await run('directory moves', { renamed: n }));
  const repeat = await run('no-op after moves', { unchanged: n });
  assert.equal(repeat.requests, Math.floor(n / 500) + 1);
  for (let i = 0; i < n; i++) renameSync(join(root, moved(i)), join(root, moved(i).toLowerCase()));
  await run('mass case rename', { renamed: n });
  assert.equal(store.one('SELECT COUNT(*) AS n FROM versions').n, 2 * n + changed);
  rmSync(join(root, moved(0).toLowerCase()));
  const prune = await run('remove one file', { unchanged: n - 1, trashed: 1 });
  assert.equal(prune.deletes, 1);
  assert.equal(store.one("SELECT id FROM artifacts WHERE state = 'trashed'").id, before.get(file(0)).id);
} finally {
  await new Promise(resolve => server.close(resolve));
  await store.close();
  rmSync(dir, { recursive: true, force: true });
}
