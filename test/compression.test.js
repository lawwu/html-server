import assert from 'node:assert/strict';
import test from 'node:test';
import { gunzipSync } from 'node:zlib';
import { compress } from '../src/compression.js';

test('public navigation compresses as one gzip stream including all current-page differences', async () => {
  const cache = new Map();
  const store = { cached(k, init) { if (!cache.has(k)) cache.set(k, init()); return cache.get(k); } };
  const item = '<li><a href="/pages/one">横 Café — notes</a></li>';
  const graph = '["Name","/pages/a"],'.repeat(20000);
  for (const n of [3000, 0, 5999, 1400]) {
    const original = Buffer.from(`<h2>${n}</h2><details class="explorer" open>${item.repeat(n)}<li>active ${n}</li>${item.repeat(6000-n)}</details>\n</aside>
      <p>${n}</p><script id="site-graph" type="application/json">{"current":${n},"nodes":[${graph}[]]}</script>${n}`);
    const result = await compress(original, store);
    assert.deepEqual(gunzipSync(result), original);
    const stream = new Blob([result]).stream().pipeThrough(new DecompressionStream('gzip'));
    assert.deepEqual(Buffer.from(await new Response(stream).arrayBuffer()), original);
  }
  assert.ok(cache.size);
});

test('graph counts survive block reuse and the navigation cache stays bounded', async () => {
  let cache;
  const store = { cached(key, init) { return cache ??= init(); } };
  const plain = Buffer.alloc(400000, 'A');
  assert.deepEqual(gunzipSync(await compress(plain, store)), plain);
  assert.equal(cache, undefined);
  for (let views = 0; views < 24; views++) {
    const record = JSON.stringify({ slug: 'Résultats.html', views }) + ',';
    const source = Buffer.from(record.repeat(11000));
    assert.deepEqual(gunzipSync(await compress(source, store, true)), source);
    assert.ok(cache.bytes <= 6 * 1024 * 1024);
  }
  const request = Buffer.alloc(300000, 44);
  await compress(request, store, true);
  const entry = [...cache.map.values()].find(e => e.raw.equals(request));
  // A colliding checksum alone must never select the wrong content.
  entry.raw.fill(0);
  entry.bytes.fill(0);
  assert.deepEqual(gunzipSync(await compress(request, store, true)), request);
});

test('a saturated compressor reuses guest blocks and preserves changed bytes', async () => {
  let cache, reads = 0;
  const store = { cached(key, init) { reads++; return cache ??= init(); } };
  const body = Buffer.from('{"id":123,"views":7},'.repeat(20000));
  await compress(body, store, true);
  const changed = Buffer.from(body);
  changed[changed.indexOf('7')] = '8'.charCodeAt(0);
  // Fill the queue in the same turn, before the first async job can finish.
  const jobs = Array.from({ length: 12 }, () => compress(body));
  const overflow = compress(changed, store, true);
  assert.deepEqual(gunzipSync(await overflow), changed);
  await Promise.all(jobs);
  assert.equal(reads, 2);
});

test('a light gzip queue can reuse navigation blocks, while a busy one hands off the entire job', async () => {
  let cache, lookups = 0;
  const store = { cached(key, init) { lookups++; return cache ??= init(); } };
  const body = Buffer.from('{"name":"Notes","count":1},'.repeat(19000));
  await compress(body, store, true);
  const changed = Buffer.from(body);
  changed[changed.indexOf('1')] = '2'.charCodeAt(0);
  // Submit all the jobs in one turn so none of their asynchronous work
  // can finish before the two decisions under test.
  const jobs = Array.from({ length: 2 }, () => compress(body));
  const reused = compress(changed, store, true);
  const busy = compress(body, store, true);
  const [a, b] = await Promise.all([reused, busy, ...jobs]);
  assert.deepEqual(gunzipSync(a), changed);
  assert.deepEqual(gunzipSync(b), body);
  assert.equal(lookups, 2); // Warmup and the last job eligible for reuse.
});
