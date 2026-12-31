import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { on } from 'node:events';
import { request } from 'node:http';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';
import { gunzipSync } from 'node:zlib';
import { pageUrl } from '../src/paths.js';
import { documentFor, slug } from './dataset.js';

const page = i => pageUrl(slug(i));
const api = i => '/api/artifacts/' + encodeURIComponent(slug(i));
const cold = { cold: true };
const document = { document: true };
const signed = { user: 'reviewer' };
const admin = { user: 'admin' };
// Forty owned pages present even in the smallest fixture. Exclude moved,
// pre-featured and trashed pages so every toggle has work to do.
const selection = Array.from({ length: 99 }, (_, i) => i + 1)
  .filter(i => (i % 20 < 7 || i % 4 === 0) && ![18, 19].includes(i % 50)).slice(0, 40).map(slug);
const browse = offset => [(n, { slots }) => page((n % slots) * 20 + offset) + (offset ? '' : '?frame=1'),
  { ...document, prepare: (store, tokens, size) => ({ slots: Math.floor(size / 20) }) }];
const asEditor = visibility => ['/api/tags', { user: 'reviewer',
  prepare(store, tokens) {
    const owner = store.userForToken(tokens.owner).id;
    for (const name of selection) {
      store.setVisibility(owner, name, visibility);
      if (visibility === 'private') store.setCollaborator(owner, name, 'reviewer', 'editor');
    }
    if (visibility === 'public') store.setEditing('open');
  },
  post: n => ({ pages: selection, [n % 2 ? 'remove' : 'add']: ['quarterly'] }),
}];
const scripts = ['style.css', 'note.css', 'gallery.js', 'search.js', 'modal.js', 'session.js', 'signin.js', 'move.js', 'upload.js']
  .map(f => '/_static/' + f);
const changes = n => documentFor(1, n + 2) + '\n\nQuarterly revision ' + n;
const relink = md => md.replace(`[[${slug(5)}|`, `[[${slug(0)}|`);
// Only public cards appear on the gallery. Feature is an admin action.
const featured = Array.from({ length: 99 }, (_, i) => i + 1)
  .filter(i => i % 4 !== 3 && ![18, 19].includes(i % 50)).slice(0, 40).map(slug);
const pin = n => ({ pages: featured, pinned: !(n % 2) });
const refresh = '/?fragment=1';

// A batch is one interaction. Mixed cards deliberately share a connection pool.
export const workloads = {
  gallery: ['/'],
  'cold-gallery': ['/', cold],
  folder: ['/team-0/sprint-0/'],
  fragment: ['/?fragment=1', signed],
  shared: ['/?fragment=1&scope=review&filters=1', signed],
  list: ['/api/artifacts?limit=50', signed],
  title: ['/api/artifacts?limit=50&sort=title', signed],
  views: ['/api/artifacts?limit=50&sort=views', signed],
  tagged: ['/api/artifacts?limit=50&category=retention', signed],
  offset: ['/api/artifacts?limit=50&offset=50', signed],
  review: ['/api/artifacts?limit=50&scope=review', signed],
  source: ['/api/artifacts?source=%2Fteam&limit=500', { user: 'owner' }],
  inventory: ['/api/artifacts?inventory=1&source=%2Fteam&limit=500', { user: 'owner' }],
  prefix: ['/api/search?q=re&limit=12', cold],
  search: ['/api/search?q=retention&limit=12'],
  typo: ['/api/search?q=retenton&limit=12', signed],
  live: ['/?fragment=1&q=retention', signed],
  frame: [page(0) + '?frame=1', document],
  embed: [page(0) + '?v=3&embed=1'],
  note: [page(5), document],
  notebook: [page(4), document],
  hub: [page(1), document],
  'cold-hub': [page(1), { ...cold, ...document }],
  previews: [[0, 1, 2, 4, 5, 6, 8, 9, 10, 12, 13, 14].map(j => page(j) + '?preview=1&v=1')],
  metadata: [api(3), signed],
  feedback: ['/api/feedback/' + encodeURIComponent(slug(5)), signed],
  runs: [api(2) + '/runs', signed],
  diff: [api(0) + '/diff?from=1&to=3&of=source'],
  graph: ['/api/graph'],
  local: ['/api/graph?page=' + slug(5) + '&depth=2'],
  stats: ['/api/stats', signed],
  popular: ['/stats?weeks=4&fragment=popular'],
  usage: ['/api/stats/usage', admin],
  person: ['/api/stats/usage/people/writer', admin],
  static: [scripts],
  revalidate: [scripts, { revalidate: true }],
  publish: [api(1), { user: 'owner', put: n => documentFor(1, n + 2) }],
  relink: [api(1), { user: 'owner', put: n => {
    const md = documentFor(1, n + 2);
    return n % 2 ? md : relink(md);
  } }],
  create: [n => `/api/artifacts/new-report-${n}.md`, { user: 'owner', put: n => documentFor(1, n + 2), status: 201 }],
  // Attach or detach an alias referenced in many already-published notes.
  // Setup updates existing artifacts through the real write path, outside the timer.
  alias: [api(1), { user: 'owner', prepare(store, tokens) {
    const owner = store.userForToken(tokens.owner).id;
    const size = store.one('SELECT COUNT(*) AS n FROM artifacts').n;
    let linkers = 0;
    for (let i = 5; i < size && store.find(slug(i)); i += 20) {
      store.putVersion(owner, slug(i), documentFor(i, 3) + '\n\n[[Weekly brief]]');
      linkers++;
    }
    return { linkers };
  }, put: n => documentFor(1, n + 2).replace('[Study 1]', n % 2 ? '[Study 1]' : '[Study 1, Weekly brief]') }],
  // A report links to the full charts in its summary and again in the
  // appendix. Only the thumbnail belongs inline. Exclude upload from timing.
  attachments: [page(5) + '?preview=1', { ...cold, prepare(store, tokens) {
    const owner = store.userForToken(tokens.owner).id;
    const links = [];
    let attachmentBytes = 0;
    for (let i = 0; i < 16; i++) {
      const file = `market-footprint-${i}.svg`;
      const chart = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg"><path d="M0 0${'L1 2L3 4'.repeat(16000 + 4000 * i)}"/></svg>`);
      store.putAsset(owner, file, chart);
      attachmentBytes += chart.length;
      links.push(`[[${file}|Market ${i}]]`);
    }
    store.putVersion(owner, slug(5), `# Report\n\n![[trend.svg]]\n\n${links.join(' · ')}\n\n## Appendix\n\n${links.join('\n\n')}`);
    return { attachmentBytes };
  } }],
  'tag-pages': ['/api/tags', { user: 'owner', post: n => ({ pages: selection, [n % 2 ? 'remove' : 'add']: ['quarterly'] }) }],
  'tag-repeat': ['/api/tags', { user: 'owner', post: () => ({ pages: selection, add: ['quarterly'] }) }],
  'tag-search': ['/api/tags', { user: 'owner', post: n => ({ pages: selection, [n % 2 ? 'remove' : 'add']: ['quarterly'] }),
    then: '/api/search?q=quarterly&limit=12' }],
  feature: ['/api/pins', { user: 'admin', post: pin }],
  'browse-frame': browse(0),
  'browse-note': browse(5),
  'browse-notebook': browse(4),
  report: ['/pages/market-scenarios.html', { ...document, prepare(store, tokens) {
    const owner = store.userForToken(tokens.owner).id;
    const points = Array.from({ length: 42000 }, (_, i) => [i, i % 1997, i % 97, Math.sin(i).toFixed(5)]);
    const report = `<!doctype html><title>Market scenarios</title><script type="application/json">${JSON.stringify(points)}</script>
      <meta name="html-server-view" content="market,year"><h1>Trend by market</h1>`;
    store.putVersion(owner, 'market-scenarios.html', report);
    return { reportBytes: Buffer.byteLength(report) };
  } }],
  'tag-shared': asEditor('private'),
  'tag-open': asEditor('public'),
  // The edit response is only the first half of the interaction. Include the
  // follow-up document navigation or the signed-in gallery refresh.
  'edit-open': [api(1), { user: 'owner', put: changes, open: page(1) }],
  'relink-open': [api(1), { user: 'owner', put: n => n % 2 ? changes(n) : relink(changes(n)), open: page(1) }],
  'edit-refresh': [api(1), { user: 'owner', put: changes, then: refresh }],
  'feature-refresh': ['/api/pins', { user: 'admin', post: pin, then: refresh }],
  // Neither of these changes which pages exist, who sees them or how they link.
  'heart-open': [api(1) + '/heart', { user: 'reviewer', method: n => n % 2 ? 'DELETE' : 'POST', open: page(1) }],
  'asset-open': ['/api/assets/quarterly-trend.svg', { user: 'owner',
    put: n => `<svg xmlns="http://www.w3.org/2000/svg"><title>Trend ${n}</title></svg>`, open: page(1) }],
};

function send(base, path, headers, body, capture, status = 200, method = body ? 'PUT' : 'GET') {
  return new Promise((resolve, reject) => {
    const req = request(base + path, { headers, method }, res => {
      let bytes = 0;
      const chunks = [];
      res.on('data', chunk => { bytes += chunk.length; if (capture) chunks.push(chunk); });
      res.on('error', reject);
      res.on('end', () => {
        if (res.statusCode !== status) return reject(new Error(`HTTP ${res.statusCode} on ${path}`));
        resolve({ bytes, etag: res.headers.etag, status, gzip: res.headers['content-encoding'] === 'gzip', body: capture && Buffer.concat(chunks) });
      });
    });
    req.on('error', reject);
    req.end(body);
  });
}

// Collect statement shapes, not bound values, during the checked request.
// The order array indexes statements, so a repeating sequence is visible
// even when identical SQL calls are not consecutive.
function sqlTrace() {
  const statements = [], order = [], byText = new Map();
  function record(query, run) {
    const text = query.replace(/\s+/g, ' ').trim();
    if (!byText.has(text)) {
      byText.set(text, statements.length);
      statements.push({ text, calls: 0, ms: 0 });
    }
    const index = byText.get(text), entry = statements[index];
    order.push(index);
    entry.calls++;
    const start = performance.now();
    try { return run(); }
    finally { entry.ms += performance.now() - start; }
  }
  return {
    call(object, method, original, args) {
      const run = () => original.apply(object, args);
      if (method !== 'statement') return record(args[0], run);
      // SQLite prepares before it executes. Include statement acquisition
      // and execution in one sample, just like the other adapters.
      return Object.fromEntries(['get', 'all', 'run'].map(key =>
        [key, (...params) => record(args[0], () => run()[key](...params))]));
    },
    result() {
      for (const entry of statements) entry.ms = Math.round(entry.ms * 1000) / 1000;
      return { statements, order };
    },
  };
}

// Count at the actual adapter boundary on an untimed pass. SQLite counts
// Store statements (including PRAGMAs), PG counts SQL round trips, Durable
// counts sql.exec calls, including reads of last_insert_rowid().
async function probe(store, run, name, trace) {
  const pg = store.db.backend === 'postgres', durable = !!store.db.sql;
  const object = pg ? store.db : durable ? store.db.sql : store;
  const key = pg ? 'query' : durable ? 'exec' : 'statement';
  const old = object[key];
  let sql = 0;
  object[key] = function (...args) {
    sql++;
    return trace ? trace.call(this, key, old, args) : old.apply(this, args);
  };
  try {
    const responses = await run(true);
    let decoded = 0;
    for (const [i, { status, gzip, body }] of responses.entries()) {
      if (status === 304) {
        assert.equal(body.length, 0);
        continue;
      }
      const bytes = gzip ? gunzipSync(body) : body;
      assert.ok(bytes.length);
      if (name.endsWith('-refresh') && i === responses.length - 1) {
        assert.ok(bytes.includes('data-slug=') && (name === 'feature-refresh' || bytes.includes(slug(1))));
      } else if (['edit-open', 'relink-open'].includes(name) && i === 1) {
        assert.ok(bytes.includes('Quarterly revision 2') && bytes.includes('site-graph'));
      } else if (['heart-open', 'asset-open'].includes(name)) {
        if (i) assert.ok(bytes.includes('site-graph'));
        else if (name === 'heart-open') assert.equal(JSON.parse(bytes).hearted_by_you, true);
        else assert.equal(JSON.parse(bytes).name, 'quarterly-trend.svg');
      } else if (name === 'source' || name === 'inventory') {
        const files = JSON.parse(bytes);
        assert.ok(files.length && files.every(f => f.source_path && f.state === 'active'));
        if (name === 'inventory') assert.ok(files.every(f => /^[a-f0-9]{64}$/.test(f.latest_sha256)),
          'a missing file digest would trigger another lookup during sync');
      } else if (['list', 'title', 'views', 'tagged', 'offset', 'review'].includes(name)) {
        assert.ok(JSON.parse(bytes).length > 0, name + ' has no pages');
      } else if (['search', 'typo', 'prefix'].includes(name)) {
        assert.ok(JSON.parse(bytes).results.length > 0, name + ' has no hits');
      } else if (['graph', 'local'].includes(name)) {
        const { nodes, edges } = JSON.parse(bytes);
        assert.ok(nodes.length > 1 && edges.length > 0);
        assert.ok(nodes.every(n => n.slug !== slug(3)), 'private note leaked into a public graph');
      } else if (['note', 'notebook', 'hub', 'cold-hub', 'browse-note', 'browse-notebook'].includes(name)) {
        assert.ok(bytes.includes('site-graph') && bytes.includes('Related'));
      } else if (name === 'report') {
        assert.ok(bytes.includes('data-view="market,year"') && bytes.includes('Market scenarios'));
      } else if (name === 'popular') {
        assert.ok(bytes.includes('id="popular"') && bytes.includes('value="4" selected'));
      } else if (name.startsWith('feature') || name.startsWith('tag-')) {
        const result = JSON.parse(bytes);
        if (result.query) {
          assert.equal(result.query, 'quarterly');
          assert.ok(result.results.length && result.results.every(r => r.tags.includes('quarterly')));
        } else if (result.results) {
          assert.equal(result.results.length, selection.length);
          assert.ok(result.results.every(r => !r.error && (name.startsWith('feature') ? r.pinned : r.tags.includes('quarterly'))));
        } else assert.equal(result.pinned, true);
      } else if (name === 'attachments') {
        const html = bytes.toString();
        assert.equal(html.match(/href="\/assets\/market-footprint-/g)?.length, 32);
        assert.ok(html.includes('data:image/svg+xml;base64,'));
      }
      decoded += bytes.length;
    }
    const result = { sql, decoded, requests: responses.length };
    if (trace) {
      result.trace = trace.result();
      assert.equal(result.trace.order.length, sql);
    }
    return result;
  } finally { object[key] = old; }
}

const round = n => Math.round(n * 100) / 100;

// ArrayBuffers include Node Buffers. Do not add external again, as it
// already includes those bytes. Keep collection outside timing windows.
function retainedSince(before) {
  global.gc();
  const after = process.memoryUsage();
  return { retainedMiB: round((after.heapUsed - before.heapUsed) / 1048576),
    retainedBuffersMiB: round((after.arrayBuffers - before.arrayBuffers) / 1048576) };
}

// Distinct signed-in readers, no intervening writes to pages. Include the
// explorer, graph and server-rendered HTML. Force GC only *between* samples.
export async function retained(base, store, viewers, privateReaders = false) {
  const tokens = Array.from({ length: viewers }, (_, i) => store.createUser('reader-' + i));
  if (privateReaders) {
    const pages = store.all("SELECT owner_id, slug FROM artifacts WHERE state = 'active' AND visibility = 'private' ORDER BY id LIMIT ?", viewers);
    assert.equal(pages.length, viewers, 'choose fewer readers or a larger seed for distinct private grants');
    pages.forEach((p, i) => store.setCollaborator(p.owner_id, p.slug, 'reader-' + i, 'viewer'));
    // Notes are sandboxed and always use public navigation. Exercise a
    // trusted HTML frame instead, and verify the per-reader difference.
    const { body } = await send(base, workloads.frame[0],
      { 'Sec-Fetch-Dest': 'document', Authorization: 'Bearer ' + tokens[0] }, undefined, true);
    assert.ok(body.includes('id="site-graph"') && body.includes(pageUrl(pages[0].slug)));
    if (viewers > 1) assert.ok(!body.includes(pageUrl(pages[1].slug)));
  }
  store.changed();
  global.gc();
  const start = process.memoryUsage(), samples = [];
  let elapsed = 0;
  for (const [i, token] of tokens.entries()) {
    const at = performance.now();
    await send(base, workloads.frame[0], { 'Sec-Fetch-Dest': 'document', Authorization: 'Bearer ' + token }, undefined, false);
    elapsed += performance.now() - at;
    if (i === 0 || (i + 1) % 4 === 0 || i + 1 === viewers) {
      const sample = retainedSince(start);
      samples.push({ readers: i + 1, elapsedMs: round(elapsed), ...sample });
      console.error(i + 1, 'readers,', sample.retainedMiB, 'MiB additional JS heap after GC');
    }
  }
  return samples;
}
const percentile = (times, p) => round(times[Math.ceil(times.length * p) - 1]);

function monitorProcess(recordTimeline = false) {
  global.gc?.();
  const histogram = monitorEventLoopDelay({ resolution: 2 });
  const initial = process.memoryUsage(), peak = { ...initial };
  const cpu = process.cpuUsage();
  histogram.enable();
  const start = performance.now(), timeline = [];
  const record = (atMs, m) => timeline.push({ atMs, rssMiB: round(m.rss / 1048576),
    heapMiB: round(m.heapUsed / 1048576), buffersMiB: round(m.arrayBuffers / 1048576) });
  if (recordTimeline) record(0, initial);
  const sample = (last = false) => {
    const memory = process.memoryUsage();
    for (const field of ['rss', 'heapUsed', 'arrayBuffers']) peak[field] = Math.max(peak[field], memory[field]);
    if (recordTimeline) {
      const at = Math.round(performance.now() - start);
      if (last || at - timeline.at(-1).atMs >= 1000) record(at, memory);
    }
  };
  return {
    sample,
    finish(total) {
      histogram.disable();
      const used = process.cpuUsage(cpu);
      sample(true);
      return { eventLoopP99: round(histogram.percentile(99) / 1e6),
        ...(recordTimeline && { timeline }),
        cpuMs: round((used.user + used.system) / 1000 / total),
        peakRssMiB: round(peak.rss / 1048576), rssGrowthMiB: round((peak.rss - initial.rss) / 1048576),
        peakHeapMiB: round(peak.heapUsed / 1048576), peakBuffersMiB: round(peak.arrayBuffers / 1048576),
        ...(global.gc && retainedSince(initial)) };
    },
  };
}

// Isolate server CPU, memory and event-loop delay from the traffic generator.
// Begin sampling only after the client has warmed every route.
export async function separateLoad(base, tokens, size, concurrency, iterations, encoding, rate = 0) {
  const client = fork(new URL('client.js', import.meta.url), [], { execArgv: [] });
  let timer, monitor, result;
  try {
    const messages = on(client, 'message', { close: ['exit'] });
    client.send([base, { reviewer: tokens.reviewer }, size, concurrency, iterations, encoding, rate]);
    for await (const [message] of messages) {
      if (message === 'warm') {
        monitor = monitorProcess(true);
        timer = setInterval(monitor.sample, 8);
        client.send('start');
      } else {
        clearInterval(timer);
        result = { ...message, ...monitor.finish(message.requests), separateClient: true };
      }
    }
    assert.ok(result && client.exitCode === 0, 'load generator failed');
    return result;
  } finally {
    clearInterval(timer);
    if (client.exitCode == null) client.kill();
  }
}

export async function measure(base, store, tokens, [path, opts = {}], iterations, encoding, name, size, trace = false) {
  const setup = opts.prepare?.(store, tokens, size);
  const paths = [path].flat();
  const headers = { 'User-Agent': 'Mozilla/5.0 Bench', 'Accept-Encoding': encoding,
    'Sec-Fetch-Dest': opts.document ? 'document' : 'empty' };
  if (opts.user) headers.Authorization = 'Bearer ' + tokens[opts.user];
  const validators = opts.revalidate && await Promise.all(paths.map(p => send(base, p, headers)));
  let revision = 0;
  const run = async capture => {
    if (opts.cold) { store.changed(); store.vocab = null; }
    const n = revision++, body = opts.put?.(n);
    if (opts.post) {
      const payload = opts.post(n);
      // Reproduce the gallery's serial requests when run on older checkouts.
      if (path === '/api/pins' && !store.pinPages) {
        const replies = [];
        for (const slug of payload.pages) replies.push(await send(base, `/api/artifacts/${encodeURIComponent(slug)}/pin`,
          headers, undefined, capture, 200, payload.pinned ? 'POST' : 'DELETE'));
        if (opts.then) replies.push(await send(base, opts.then, headers, undefined, capture));
        return replies;
      }
      const out = [await send(base, path, { ...headers, 'Content-Type': 'application/json' }, JSON.stringify(payload), capture, 200, 'POST')];
      if (opts.then) out.push(await send(base, opts.then, headers, undefined, capture));
      return out;
    }
    if (opts.open || opts.then) {
      const edit = await send(base, path, headers, body, capture, 200, opts.method?.(n));
      // Browser navigations do not carry the gallery's saved bearer token.
      const next = opts.open ? { 'User-Agent': headers['User-Agent'], 'Accept-Encoding': encoding, 'Sec-Fetch-Dest': 'document' } : headers;
      return [edit, await send(base, opts.open || opts.then, next, undefined, capture)];
    }
    return Promise.all(paths.map((p, i) => {
      const etag = validators?.[i]?.etag;
      return send(base, typeof p === 'function' ? p(n, setup) : p,
        etag ? { ...headers, 'If-None-Match': etag } : headers, body, capture, etag ? 304 : opts.status);
    }));
  };
  for (let i = 0; i < 2; i++) await run(false);
  const check = await probe(store, run, name, trace && sqlTrace());
  global.gc?.();
  const times = [];
  let wireBytes = 0, peak = process.memoryUsage().heapUsed;
  const heap = peak, cpu = process.cpuUsage(), start = performance.now();
  for (let i = 0; i < iterations; i++) {
    const at = performance.now();
    const responses = await run(false);
    times.push(performance.now() - at);
    for (const r of responses) wireBytes += r.bytes;
    peak = Math.max(peak, process.memoryUsage().heapUsed);
  }
  const elapsed = performance.now() - start, used = process.cpuUsage(cpu);
  const sampleMs = times.map(round); // Keep the sequence, including first-run stalls and GC.
  times.sort((a, b) => a - b);
  return { p50: percentile(times, 0.5), p95: percentile(times, 0.95), rps: round(1000 * check.requests * iterations / elapsed),
    cpuMs: round((used.user + used.system) / iterations / 1000), heapGrowthMiB: round((peak - heap) / 1048576),
    wireBytes: Math.round(wireBytes / iterations), ...check, ...setup, sampleMs };
}

// A fixed request mix with a bounded set of active clients. Rotate document
// URLs to measure more than repeated hits on the same cached representation.
export async function mixedLoad(base, tokens, size, concurrency, iterations, encoding, rate = 0, ready) {
  const requests = [
    ['note', i => page(i + 5)], ['list', () => '/api/artifacts?limit=50'],
    ['graph', () => '/api/graph'], ['health', () => '/healthz'],
    ['frame', i => page(i) + '?frame=1'], ['fragment', () => '/?fragment=1'],
    ['notebook', i => page(i + 4)], ['static', () => '/_static/style.css'],
  ];
  const read = (name, url) => send(base, url, {
    'Accept-Encoding': encoding, 'User-Agent': 'Mozilla/5.0 Bench',
    'Sec-Fetch-Dest': ['note', 'frame', 'notebook'].includes(name) ? 'document' : 'empty',
    ...(['list', 'fragment'].includes(name) && { Authorization: 'Bearer ' + tokens.reviewer }),
  });
  for (const [key, path] of requests) await read(key, path(0));
  if (ready) await ready();
  const monitor = ready ? null : monitorProcess();
  const samples = Object.fromEntries(requests.map(([name]) => [name, []]));
  const total = iterations * requests.length;
  const lag = [];
  let cursor = 0, wireBytes = 0, active = 0, peakInFlight = 0;
  const start = performance.now();
  async function client() {
    while (cursor < total) {
      const next = cursor++, [name, path] = requests[next % requests.length];
      const slot = (Math.floor(next / requests.length) + 1) % Math.floor(size / 20);
      // Under a fixed arrival rate, time from the request's original due
      // date. A slow response cannot postpone the next scheduled arrival.
      const at = rate ? start + next * 1000 / rate : performance.now();
      if (rate) {
        const wait = at - performance.now();
        if (wait > 0) await delay(Math.ceil(wait));
        lag.push(Math.max(0, performance.now() - at));
        peakInFlight = Math.max(peakInFlight, ++active);
      }
      const { bytes } = await read(name, path(20 * slot));
      if (rate) active--;
      assert.ok(bytes > 0);
      samples[name].push(performance.now() - at);
      wireBytes += bytes;
      monitor?.sample();
    }
  }
  await Promise.all(Array.from({ length: concurrency }, client));
  const elapsed = performance.now() - start;
  const summary = times => {
    times.sort((a, b) => a - b);
    return { p50: percentile(times, 0.50), p95: percentile(times, 0.95), p99: percentile(times, 0.99) };
  };
  return { concurrency, requests: total, rps: round(1000 * total / elapsed),
    ...(rate && { rate, peakInFlight, dispatchLag: summary(lag) }),
    ...summary(Object.values(samples).flat()), wireBytes, ...monitor?.finish(total),
    routes: Object.fromEntries(Object.entries(samples).map(([name, times]) => [name, summary(times)])) };
}
