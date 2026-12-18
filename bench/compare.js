// node bench/compare.js before.json after.json [10000] > comparison.md
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const [file1, file2, filter] = process.argv.slice(2);
assert.ok(file1 && file2, 'usage: node bench/compare.js before.json after.json [size]');
const [before, after] = [file1, file2].map(f => JSON.parse(readFileSync(f, 'utf8')));
for (const key of ['backend', 'encoding', 'browser']) assert.equal(before[key], after[key], 'different ' + key);
for (const key of ['settle', 'reducedMotion', 'interactions', 'privateReaders']) assert.equal(!!before[key], !!after[key], 'different ' + key);
for (const key of ['cpu', 'platform', 'arch', 'node', 'sqlite', 'iterations', 'chromium', 'repeats']) {
  if (before[key] !== after[key]) console.error('Warning, different', key, before[key], after[key]);
}
const round = x => Math.round(x * 100) / 100;
const ratio = (a, b) => b > 0 ? round(a / b) + '×' : '—';
const change = (a, b) => `${a} → ${b}`;
const line = cells => console.log('| ' + cells.join(' | ') + ' |');
function table(header, rows) {
  assert.ok(rows.length, 'no cases in common');
  line(header);
  line(header.map((_, i) => i ? '---:' : '---'));
  for (const row of rows) line(row);
  console.log('');
}
function median(xs) {
  xs.sort((x, y) => x - y);
  const mid = Math.floor(xs.length / 2);
  return round(xs.length % 2 ? xs[mid] : (xs[mid - 1] + xs[mid]) / 2);
}

const matchesSize = size => !filter || size === Number(filter);
const sizes = (after.sizes ?? []).filter(x => matchesSize(x.size) && before.sizes?.some(y => y.size === x.size));
if (after.gaps != null) {
  assert.equal(before.gaps, after.gaps, 'different missing-value distributions');
  assert.equal(!!before.chromium, !!after.chromium, 'different CSV runtimes');
  console.log(`## Local CSV · ${after.chromium ? 'Chromium' : 'Node'} · gaps ${after.gaps}\n`);
  table(['Rows', 'Measures', 'Open ms', 'Open speedup', 'Filter ms', 'Filter speedup'],
    after.results.filter(y => matchesSize(y.rows)).flatMap(y => {
      const x = before.results.find(r => r.rows === y.rows && r.columns === y.columns);
      if (!x) return [];
      assert.equal(x.bytes, y.bytes, 'different CSV sizes');
      assert.equal(x.selected, y.selected, 'different selected row counts');
      return [[y.rows, y.columns, change(x.openMs, y.openMs), ratio(x.openMs, y.openMs),
        change(x.filterMs, y.filterMs), ratio(x.filterMs, y.filterMs)]];
    }));
} else assert.ok(sizes.length, 'no matching dataset size');
if (after.backend === 'workerd') {
  // This fixture grows in place. Earlier edits stay in the next size.
  assert.equal(before.iterations, after.iterations, 'different number of Worker edits');
  assert.deepEqual(before.sizes.map(s => s.size), after.sizes.map(s => s.size), 'different Worker size sequence');
}
for (const b of sizes) {
  const a = before.sizes.find(s => s.size === b.size);
  assert.deepEqual(a.counts, b.counts, 'different data populations');
  if (after.backend === 'workerd') {
    for (const key of ['publicPages', 'grants', 'seededVersions', 'comments']) {
      assert.equal(a[key], b[key], 'different Worker population for ' + key);
    }
    console.log(`## workerd · ${b.size} artifacts · local HTTP\n`);
    const names = Object.keys(b.cases).filter(name => a.cases[name]);
    table(['Interaction', 'p50 ms', 'Saved ms', 'Speedup', 'p95 ms', 'HTTP calls'], names.map(name => {
      const x = a.cases[name], y = b.cases[name];
      return [name, change(x.p50, y.p50), round(x.p50 - y.p50), ratio(x.p50, y.p50),
        change(x.p95, y.p95), change(x.requests, y.requests)];
    }));
    continue;
  }
  if (a.result || b.result) {
    assert.ok(a.result && b.result, 'different workloads');
    console.log(`## Browser actions · ${b.size} artifacts · simulated delay per request\n`);
    table(['Action', 'Delay ms', 'Median ready ms', 'Speedup', 'HTTP calls', 'SQL calls', 'Body bytes'], b.result.flatMap(y => {
      const x = a.result.find(r => r.action === y.action && r.delay === y.delay);
      if (!x) return [];
      const name = y.probe.period ? `Popular ${y.action} weeks` : y.action;
      return [[name, y.delay, change(x.readyMs, y.readyMs), ratio(x.readyMs, y.readyMs),
        change(x.probe.fetches, y.probe.fetches), change(x.probe.sql, y.probe.sql),
        change(x.probe.encodedBytes, y.probe.encodedBytes)]];
    }));
    continue;
  }
  const mode = x => ['memory', 'rebuild', 'mixed', 'migration', 'results'].find(k => x[k]);
  assert.equal(mode(a), mode(b), 'different workloads');
  console.log(`## ${after.backend} · ${b.size} artifacts · ${after.encoding}\n`);
  if (b.mixed) {
    const x = a.mixed, y = b.mixed;
    assert.equal(x.concurrency, y.concurrency, 'different client count');
    assert.equal(x.rate, y.rate, 'different arrival rates');
    assert.equal(!!x.separateClient, !!y.separateClient, 'different traffic generator placement');
    if (y.rate) {
      assert.equal(x.requests, y.requests, 'different scheduled request counts');
      table(['Target req/s', 'Peak in flight', 'Dispatch delay p95 ms', 'Latency p99 ms'],
        [[y.rate, change(x.peakInFlight, y.peakInFlight), change(x.dispatchLag.p95, y.dispatchLag.p95),
          change(x.p99, y.p99)]]);
    }
    table([y.rate ? 'In-flight limit' : 'Clients', 'Requests/s', y.rate ? 'Rate ratio' : 'Speedup', 'p50 ms', 'p95 ms', 'Loop p99 ms', 'RSS growth MiB'],
      [[y.concurrency, change(x.rps, y.rps), ratio(y.rps, x.rps), change(x.p50, y.p50), change(x.p95, y.p95),
        change(x.eventLoopP99, y.eventLoopP99), change(x.rssGrowthMiB, y.rssGrowthMiB)]]);
    if (x.peakRssMiB != null && y.peakRssMiB != null) {
      table(['Process', 'Peak RSS MiB', 'Peak heap MiB', 'Peak buffers MiB', 'CPU ms/request'],
        [[y.separateClient ? 'Server' : 'Server + client', change(x.peakRssMiB, y.peakRssMiB),
          change(x.peakHeapMiB, y.peakHeapMiB), change(x.peakBuffersMiB, y.peakBuffersMiB), change(x.cpuMs, y.cpuMs)]]);
    }
  } else if (b.migration) {
    const x = a.migration, y = b.migration;
    table(['Import ms', 'Speedup', 'Verification ms', 'Verification speedup', 'SQL calls', 'Largest fetch in rows'],
      [[change(x.elapsedMs, y.elapsedMs), ratio(x.elapsedMs, y.elapsedMs), change(x.verifyMs, y.verifyMs),
        ratio(x.verifyMs, y.verifyMs), change(x.sql, y.sql), change(x.largestFetch, y.largestFetch)]]);
  } else if (b.memory) {
    table(['Readers', 'Added JS heap MiB', 'Added buffer MiB', 'Cumulative requests ms'],
      b.memory.flatMap(y => {
        const x = a.memory.find(r => r.readers === y.readers);
        const buffers = x?.retainedBuffersMiB != null && y.retainedBuffersMiB != null;
        return x ? [[y.readers, change(x.retainedMiB, y.retainedMiB),
          buffers ? change(x.retainedBuffersMiB, y.retainedBuffersMiB) : '—',
          x.elapsedMs != null && y.elapsedMs != null ? change(x.elapsedMs, y.elapsedMs) : '—']] : [];
      }));
  } else if (b.rebuild) {
    table(['Rebuild', 'Elapsed ms', 'Speedup', 'SQL calls', 'Largest body read in bytes'],
      b.rebuild.flatMap(y => {
        const x = a.rebuild.find(r => r.kind === y.kind);
        return x ? [[y.kind, change(x.elapsedMs, y.elapsedMs), ratio(x.elapsedMs, y.elapsedMs),
          change(x.sql, y.sql), change(x.maxBatchBytes, y.maxBatchBytes)]] : [];
      }));
  } else if (after.browser) {
    const names = new Set(b.results.map(r => r.name));
    const rows = [];
    for (const name of names) {
      const samples = run => run.results.filter(r => r.name === name);
      const x = samples(a), y = samples(b);
      if (!x.length) continue;
      if (name === 'browser-review') {
        assert.equal(x[0].review.comments, y[0].review.comments, 'different discussion sizes');
      }
      const pair = (title, pick) => {
        const u = median(x.map(pick)), v = median(y.map(pick));
        rows.push([title, u, v, ratio(u, v)]);
      };
      pair(name, r => r.overlay?.openMs ?? r.readyMs);
      if (name === 'browser-gallery' && x.concat(y).every(r => r.gallery)) {
        assert.equal(x[0].gallery.visible, y[0].gallery.visible, 'different visible card counts');
        pair('Last visible preview response', r => r.gallery.lastVisibleMs);
      }
      if (after.settle && x.concat(y).every(r => (r.overlay ?? r).settled)) {
        pair(name + ' last transform', r => (r.overlay ?? r).lastTransformMs);
      }
    }
    table(['Browser', 'Median ms before', 'Median ms after', 'Speedup'], rows);
    const gallery = run => run.results.filter(r => r.gallery);
    const x = gallery(a), y = gallery(b);
    if (x.length && y.length) {
      const compare = pick => change(median(x.map(pick)), median(y.map(pick)));
      table(['Gallery', 'HTTP calls', 'Preview calls', 'Visible previews'],
        [['Median', compare(r => r.requests), compare(r => r.gallery.previews), compare(r => r.gallery.loaded)]]);
    }
  } else {
    const entries = Object.keys(b.results).filter(name => a.results[name]);
    const saved = name => a.results[name].p50 - b.results[name].p50;
    table(['Interaction', 'p50 ms', 'Saved ms', 'Speedup', 'p95 ms', 'Interactions/s', 'HTTP calls', 'SQL calls', 'Body bytes'],
      entries.sort((x, y) => saved(y) - saved(x)).map(name => {
        const x = a.results[name], y = b.results[name];
        if (!name.startsWith('feature')) assert.equal(x.requests, y.requests, 'different request count for ' + name);
        for (const key of ['attachmentBytes', 'reportBytes', 'linkers', 'slots']) {
          assert.equal(x[key], y[key], 'different setup for ' + name);
        }
        return [name, change(x.p50, y.p50), round(saved(name)), ratio(x.p50, y.p50), change(x.p95, y.p95),
          change(round(x.rps / x.requests), round(y.rps / y.requests)), change(x.requests, y.requests),
          change(x.sql, y.sql), change(x.wireBytes, y.wireBytes)];
      }));
  }
}
