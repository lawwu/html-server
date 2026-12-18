// Exercise an actual local Worker and Durable Object. Every write uses the
// normal HTTP API. Do not pass in an existing deployment or a real credential.
import assert from 'node:assert/strict';
import { parseArgs } from 'node:util';
import { fixture } from '../test/page-fixture.js';
import { Store } from '../src/store.js';
import { pageUrl } from '../src/paths.js';
import { documentFor, slug } from './dataset.js';

const string = { type: 'string' };
const { values } = parseArgs({ options: { sizes: string, iterations: string } });
const iterations = Number(values.iterations ?? 11);
const sizes = (values.sizes ?? '100,1000,10000').split(',').map(Number);
assert.ok(process.env.TEST_WRANGLER, 'set TEST_WRANGLER to an installed Wrangler executable');
assert.ok(Number.isSafeInteger(iterations) && iterations > 0, 'use a positive iteration count');
assert.ok(sizes.every((n, i) => Number.isSafeInteger(n) && n >= 100 && n <= 10000 && (!i || n > sizes[i - 1])),
  'give increasing sizes from 100 to 10000');
const api = i => '/api/artifacts/' + encodeURIComponent(slug(i));
const visible = i => i % 4 !== 3;
const owner = i => i % 20 < 7 || i % 4 === 0 ? 'owner' : i % 2 ? 'other' : 'viewer';
const selected = Array.from({ length: 100 }, (_, i) => i).filter(visible).slice(0, 40).map(slug);
const bulk = !!Store.prototype.pinPages;
const round = n => +n.toFixed(2);

function checkGraph(graph, allowed, full = true) {
  const ids = new Set(), found = new Set();
  for (const node of graph.nodes) {
    assert.ok(allowed.has(node.slug), node.slug);
    ids.add(node.id);
    found.add(node.slug);
  }
  assert.equal(ids.size, graph.nodes.length);
  assert.equal(found.size, graph.nodes.length);
  if (full) assert.equal(found.size, allowed.size);
  for (const edge of graph.edges) assert.ok(ids.has(edge.source) && ids.has(edge.target));
}

async function measure(name, requests, run, check) {
  const sampleMs = [];
  for (let i = 0; i < iterations + 2; i++) {
    const start = performance.now();
    const result = await run(i);
    const elapsed = performance.now() - start;
    check(result, i);
    if (i >= 2) sampleMs.push(round(elapsed));
  }
  const sorted = sampleMs.toSorted((a, b) => a - b);
  const p50 = sorted[Math.ceil(iterations / 2) - 1], p95 = sorted[Math.ceil(iterations * .95) - 1];
  console.error(name, p50, 'ms p50', p95, 'ms p95');
  return { requests, p50, p95, sampleMs };
}

async function run() {
  const cleanup = [];
  try {
    const { request, get, revoke, invite } = await fixture({ after: fn => cleanup.push(fn) }, 'workerd');
    const results = [];
    const pages = new Set(), shared = new Set();
    let cursor = 0, revisions = 0, comments = 0;
    await request('owner', 'PUT', '/api/assets/trend.svg', '<svg xmlns="http://www.w3.org/2000/svg"><path d="M0 10 L10 5"/></svg>');
    for (const size of sizes) {
      const start = performance.now();
      // Incrementally grow the same database. Query through the public and
      // authenticated APIs, including named grants on one in eight pages.
      for (; cursor < size; cursor++) {
        const i = cursor, n = i % 10 === 0 ? 3 : i % 5 === 0 ? 2 : 1;
        const params = new URLSearchParams({ visibility: visible(i) ? 'public' : 'private' });
        if (i % 20 === 2 || i % 20 === 3) params.set('kind', i % 20 === 2 ? 'prompt' : 'skill');
        for (let revision = 1; revision <= n; revision++) {
          const result = await request(owner(i), 'PUT', api(i) + '?' + params, documentFor(i, revision), revision === 1 ? 201 : 200);
          assert.equal(result.latest_version, revision);
          revisions++;
        }
        if (visible(i)) pages.add(slug(i));
        if (i % 8 === 3) {
          await request(owner(i), 'PUT', api(i) + '/collaborators', { name: 'commenter', role: 'commenter' });
          shared.add(slug(i));
        }
        if (i % 5 === 0) {
          await request(owner(i), 'POST', api(i) + '/comments', { body: 'Can we break this down by market?', version: n }, 201);
          comments++;
        }
        if ((i + 1) % 1000 === 0) console.error('published', i + 1);
      }
      const setupMs = round(performance.now() - start);
      const item = { size, publicPages: pages.size, grants: shared.size, seededVersions: revisions, comments, setupMs, cases: {} };
      console.error('workerd', size, 'artifacts,', pages.size, 'public,', shared.size, 'grants');
      const cases = item.cases;
      const publicGraph = graph => checkGraph(graph, pages);
      const readerGraph = async expected => {
        const graph = await get('commenter', '/api/graph');
        checkGraph(graph, expected);
      };
      await get(null, api(3), 404);
      await get('commenter', api(3));
      await readerGraph(new Set([...pages, ...shared]));
      await revoke('commenter', slug(3));
      await get('commenter', api(3), 404);
      await readerGraph(new Set([...pages, ...shared].filter(s => s !== slug(3))));
      await invite('commenter', 'commenter', slug(3));
      await readerGraph(new Set([...pages, ...shared]));
      cases.list = await measure('list', 1, () => get('commenter', '/api/artifacts?limit=50'), rows => {
        assert.equal(rows.length, 50);
        for (const row of rows) assert.ok(pages.has(row.slug) || shared.has(row.slug));
      });
      cases.review = await measure('review', 1, () => get('commenter', '/api/artifacts?scope=review&limit=50'), rows => {
        assert.equal(rows.length, Math.min(50, shared.size));
        for (const row of rows) assert.ok(shared.has(row.slug));
      });
      cases.gallery = await measure('gallery', 1, () => get(null, '/'), html => assert.ok(html.includes('id="results"')));
      cases.graph = await measure('graph', 1, () => get(null, '/api/graph'), publicGraph);
      cases.local = await measure('local', 1, () => get(null, '/api/graph?page=' + encodeURIComponent(slug(1)) + '&depth=2'), graph => {
        assert.ok(graph.nodes.some(n => n.id === graph.focus && n.slug === slug(1)));
        checkGraph(graph, pages, false);
      });
      cases['edit-open'] = await measure('edit-open', 2, async i => {
        await request('owner', 'PUT', api(1), documentFor(1, i + 2) + '\n\nRevised findings ' + size + ' case ' + i);
        return get(null, pageUrl(slug(1)), 200, { 'Sec-Fetch-Dest': 'document' });
      }, (html, i) => assert.ok(html.includes('Revised findings ' + size + ' case ' + i)));
      async function pin(pinned) {
        if (bulk) return (await request('admin', 'POST', '/api/pins', { pages: selected, pinned })).results;
        const rows = [];
        for (const name of selected) rows.push(await request('admin', pinned ? 'POST' : 'DELETE',
          '/api/artifacts/' + encodeURIComponent(name) + '/pin'));
        return rows;
      }
      cases['feature-refresh'] = await measure('feature-refresh', bulk ? 2 : 41, async i => {
        const rows = await pin(i % 2 === 0);
        const html = await get('admin', '/?fragment=1');
        return { rows, html };
      }, ({ rows, html }, i) => {
        assert.deepEqual(rows.map(row => row.slug), selected);
        assert.ok(rows.every(row => row.pinned === (i % 2 === 0)));
        assert.ok(html.includes('data-slug='));
      });
      if (iterations % 2) await pin(false);
      const { totals } = await get(null, '/api/stats');
      assert.equal(totals.pages, pages.size);
      assert.equal(totals.featured, 0);
      publicGraph(await get(null, '/api/graph'));
      results.push(item);
    }
    return results;
  } finally {
    for (const close of cleanup.reverse()) await close();
  }
}
console.log(JSON.stringify({ node: process.version, platform: process.platform, arch: process.arch,
  backend: 'workerd', iterations, bulk, sizes: await run() }, null, 2));
