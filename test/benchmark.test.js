import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { separateLoad } from '../bench/http.js';
import { metricsCsv } from '../bench/analysis.js';
import { readDataset } from '../public/dataset.js';
import { createProfile } from '../public/profile.js';

test('local analysis fixtures exercise complete, mixed and sparse numeric pairs', async () => {
  for (const [gaps, incomplete] of [['none', 0], ['some', 2], ['each', 8]]) {
    const { csv, selected } = metricsCsv(100, 8, gaps);
    const profile = createProfile(await readDataset(new File([csv], 'metrics.csv')));
    const { columns, pairs } = profile.select();
    assert.equal(columns.filter(column => column.missing > 0).length, incomplete);
    assert.equal(pairs.length, 28);
    assert.equal(profile.select({ search: 'east' }).count, selected);
  }
});

test('a fixed arrival schedule includes backlog and respects the in-flight cap', async t => {
  let pending = 0, peak = 0, requests = 0;
  const server = createServer((req, res) => {
    requests++;
    peak = Math.max(peak, ++pending);
    setTimeout(() => { pending--; res.end('ok'); }, 4);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = 'http://127.0.0.1:' + server.address().port;
  const r = await separateLoad(base, { reviewer: 'fixture' }, 100, 1, 2, 'gzip', 1000);
  assert.equal(requests, 8 + 16); // Warm each route once.
  assert.equal(peak, 1);
  assert.equal(r.requests, 16);
  assert.equal(r.rate, 1000);
  assert.equal(r.peakInFlight, 1);
  assert.ok(r.dispatchLag.p95 > 0);
  assert.ok(r.p95 >= r.dispatchLag.p95);
  assert.ok(r.p99 >= r.p95);
  assert.equal(r.timeline[0].atMs, 0);
  assert.ok(r.timeline.at(-1).atMs > 0);
  assert.ok(r.timeline.every(v => v.rssMiB <= r.peakRssMiB));
});

test('the benchmark CLI emits one JSON report with checked interactions and a complete SQL trace', () => {
  const report = JSON.parse(execFileSync(process.execPath, [
    '--expose-gc', 'bench/run.js', '--trace', '--sizes=100', '--iterations=1', '--cases=list,inventory,local,edit-open',
  ], { cwd: new URL('../', import.meta.url), stdio: ['ignore', 'pipe', 'pipe'] }));
  const [{ counts, results }] = report.sizes;
  assert.equal(counts.artifacts, 100);
  assert.equal(counts.versions, 130);
  assert.equal(results['edit-open'].requests, 2);
  assert.deepEqual(Object.keys(results), ['list', 'inventory', 'local', 'edit-open']);
  for (const result of Object.values(results)) {
    assert.ok(result.sql > 0);
    assert.equal(result.trace.order.length, result.sql);
    assert.equal(result.sampleMs.length, 1);
  }
});

test('the comparison CLI pairs CSV shapes and browser actions at the same delay', t => {
  const dir = mkdtempSync(join(tmpdir(), 'benchmark-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const compare = (a, b) => {
    const files = [a, b].map((run, i) => {
      const dest = join(dir, i + '.json');
      writeFileSync(dest, JSON.stringify(run));
      return dest;
    });
    return execFileSync(process.execPath, ['bench/compare.js', ...files, '1000'],
      { cwd: new URL('../', import.meta.url), encoding: 'utf8', stdio: 'pipe' });
  };
  const csv = (openMs, selected = 750) => ({ gaps: 'none', results: [
    { rows: 1000, columns: 8, selected, bytes: 123, openMs, filterMs: 1 },
  ] });
  assert.match(compare(csv(14), csv(7)), /1000 \| 8 \| 14 → 7 \| 2×/);
  assert.throws(() => compare(csv(14), csv(7, 1)), /different selected row counts/);
  const button = (delay, readyMs) => ({ action: 'pin', delay, readyMs, probe: { fetches: 2, sql: 9, encodedBytes: 720 } });
  const actions = result => ({ backend: 'sqlite', sizes: [{ size: 1000, result }] });
  const out = compare(actions([button(0, 5), button(40, 800)]), actions([button(40, 100)]));
  assert.match(out, /pin \| 40 \| 800 → 100 \| 8×/);
  assert.doesNotMatch(out, /pin \| 0/);
});
