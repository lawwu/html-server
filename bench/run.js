// npm run --silent bench -- --sizes=100,1000,10000 --iterations=11 > timings.json
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir, cpus } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { Store } from '../src/store.js';
import { makeServer } from '../src/server.js';
import { discussion, seed } from './dataset.js';
import { measure, mixedLoad, retained, separateLoad, workloads } from './http.js';
import { rebuild } from './rebuild.js';

const string = { type: 'string' };
const flag = { type: 'boolean' };
const { values } = parseArgs({ options: { sizes: string, backend: string, iterations: string, cases: string,
  encoding: string, viewers: string, concurrency: string, rate: string, rebuild: string, browser: flag, settle: flag, trace: flag,
  interactions: flag, 'reduced-motion': flag, threads: string, import: flag, 'separate-client': flag, 'private-viewers': flag } });
const { backend = 'sqlite', browser = false, encoding = 'gzip' } = values;
const motion = { settle: !!values.settle || !!values.interactions,
  interactions: !!values.interactions, reducedMotion: !!values['reduced-motion'] };
assert.ok(browser || (!motion.settle && !motion.reducedMotion), '--settle, --interactions and --reduced-motion require --browser');
const sizes = (values.sizes ?? '100,1000,10000').split(',').map(Number);
const iterations = Number(values.iterations ?? (browser ? 3 : 11));
const cases = values.cases?.split(',');
const threads = Number(values.threads ?? 0);
assert.ok(Number.isSafeInteger(threads) && threads >= 0 && (!threads || (browser && (!cases || cases.includes('browser-review')))),
  '--threads sets the number of extra root/reply pairs in browser-review');
const viewers = Number(values.viewers ?? 0);
const privateReaders = !!values['private-viewers'];
assert.ok(!privateReaders || viewers, '--private-viewers requires --viewers');
const migrations = values.rebuild?.split(',');
const concurrency = Number(values.concurrency ?? 0);
const rate = Number(values.rate ?? 0);
assert.ok(values.rate === undefined || (values['separate-client'] && Number.isSafeInteger(rate) && rate > 0),
  '--rate requires --separate-client and a positive integer target in requests per second');
assert.ok(!values.trace || (!browser && !values.import && !viewers && !migrations && !concurrency),
  '--trace applies to individual HTTP cases');
assert.ok(!values['separate-client'] || concurrency, '--separate-client requires --concurrency');
assert.ok(!values.import || (backend === 'postgres' && !concurrency && !migrations && !browser && !cases && !viewers),
  '--import requires --backend=postgres and runs separately from other modes');
assert.ok(Number.isSafeInteger(concurrency) && concurrency >= 0 && concurrency <= 128
  && (!concurrency || (!browser && !cases && !viewers && !migrations)),
  '--concurrency=1..128 runs the mixed workload separately from other modes');
assert.ok(!migrations || (!browser && !cases && !viewers && migrations.every(k => ['search', 'links', 'grants'].includes(k))),
  '--rebuild=search,links,grants runs separately from other modes');
assert.ok(Number.isSafeInteger(viewers) && viewers >= 0 && (!viewers || (!browser && !cases && global.gc)),
  '--viewers requires node --expose-gc and runs separately from --cases and --browser');
const selected = name => !cases || cases.includes(name);
assert.ok(['sqlite', 'postgres', 'durable'].includes(backend));
assert.ok(['identity', 'gzip'].includes(encoding));
assert.ok(sizes.every(n => Number.isSafeInteger(n) && n >= 100), 'sizes must be integers >= 100');
assert.ok(Number.isSafeInteger(iterations) && iterations > 0);
const choices = browser ? (await import('./browser.js')).browserCases : Object.keys(workloads);
for (const name of cases ?? []) assert.ok(choices.includes(name), 'unknown case ' + name + ', choose from ' + choices.join(', '));

async function database(dir) {
  if (backend === 'postgres') {
    assert.ok(process.env.TEST_DATABASE_URL, 'set TEST_DATABASE_URL to an expendable PostgreSQL test database');
    const { testDatabase } = await import('../test/fixture.js');
    return testDatabase(dir);
  }
  if (backend === 'durable') {
    const { DurableSqlite } = await import('../cloudflare/sqlite.js');
    const { fakeStorage } = await import('../test/durable-storage.js');
    return { open: () => new Store(new DurableSqlite(fakeStorage())) };
  }
  return { open: () => new Store(join(dir, 'fixture.db')) };
}

async function benchmark(size) {
  const dir = mkdtempSync(join(tmpdir(), 'html-bench-'));
  let db, store, server;
  try {
    db = await database(dir);
    const file = join(dir, 'fixture.db');
    store = values.import ? new Store(file) : db.open();
    const start = performance.now();
    if (backend === 'sqlite' || values.import) store.db.exec('PRAGMA synchronous=OFF');
    const tokens = seed(store, size);
    if (backend === 'sqlite' || values.import) store.db.exec('PRAGMA synchronous=FULL');
    if (backend === 'postgres' && !values.import) {
      for (const table of ['artifacts', 'versions', 'views', 'tags', 'link_targets', 'artifacts_fts', 'collaborators', 'moves', 'agent_runs']) store.db.raw('ANALYZE ' + table);
    }
    const counts = {};
    for (const table of ['artifacts', 'versions', 'views', 'tags', 'link_targets', 'collaborators', 'comments', 'agent_runs']) {
      counts[table] = store.one(`SELECT COUNT(*) AS n FROM ${table}`).n;
    }
    assert.equal(counts.artifacts, size);
    assert.equal(counts.versions, size + Math.ceil(size / 5) + Math.ceil(size / 10));
    assert.ok(counts.link_targets >= 3 * size && counts.tags > size && counts.views > size);
    assert.ok(counts.collaborators > 0 && counts.comments > 0 && counts.agent_runs > 0);
    const seedMs = Math.round(performance.now() - start);
    console.error(backend, size, 'seeded in', seedMs, 'ms');
    if (values.import) {
      const { measureImport } = await import('./import.js');
      store.close();
      store = db.open();
      return { size, counts, seedMs, migration: measureImport(file, store) };
    }
    if (migrations) return { size, counts, seedMs, rebuild: migrations.map(kind => rebuild(store, kind)) };
    server = makeServer(store, { accessLog() {} });
    await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${server.address().port}`;
    // Trigger the hourly usage roll-up before timing a request.
    const me = await fetch(base + '/api/me', { headers: { Authorization: 'Bearer ' + tokens.reviewer } });
    assert.equal((await me.json()).name, 'reviewer');
    if (concurrency) {
      const load = values['separate-client'] ? separateLoad : mixedLoad;
      const mixed = await load(base, tokens, size, concurrency, iterations, encoding, rate);
      console.error(mixed.rps, 'req/s, p95', mixed.p95, 'ms, event loop p99', mixed.eventLoopP99, 'ms');
      return { size, counts, seedMs, mixed };
    }
    if (viewers) return { size, counts, seedMs, memory: await retained(base, store, viewers, privateReaders) };
    if (browser) {
      const { browserTimings } = await import('./browser.js');
      const review = () => discussion(store, tokens.owner, threads || Math.ceil(size / 20));
      return { size, counts, seedMs, ...await browserTimings(base, selected, iterations, { ...motion, review }) };
    }
    const results = {};
    for (const [name, workload] of Object.entries(workloads)) {
      if (!selected(name)) continue;
      const r = results[name] = await measure(base, store, tokens, workload, iterations, encoding, name, size, values.trace);
      console.error(`${name.padEnd(14)} ${r.p50} ms p50   ${r.p95} ms p95   ${r.rps} req/s   ${r.sql} SQL   ${r.wireBytes} B`);
    }
    return { size, counts, seedMs, results };
  } finally {
    if (server) await new Promise(resolve => server.close(resolve));
    await store?.close();
    await db?.drop?.();
    rmSync(dir, { recursive: true, force: true });
  }
}

const report = { node: process.version, sqlite: process.versions.sqlite, cpu: cpus()[0]?.model, platform: process.platform,
  arch: process.arch, backend, browser, ...(browser && motion), ...(viewers && { privateReaders }),
  iterations: values.import || migrations || viewers ? 1 : iterations,
  encoding: browser ? 'browser' : values.import || migrations || viewers ? 'none' : encoding, sizes: [] };
for (const size of sizes) report.sizes.push(await benchmark(size));
console.log(JSON.stringify(report, null, 2));
