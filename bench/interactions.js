// Measure what happens after a browser action. The independent HTTP suite
// supplies the full SQL traces for feature-refresh and popular.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { chromium } from 'playwright';
import { Store } from '../src/store.js';
import { makeServer } from '../src/server.js';
import { seed } from './dataset.js';

// Introduce exactly one timer per action request, before the handler starts.
// Keep the initial navigation, sign-in, setup and any static assets unmodified.
function observe(server, store) {
  const [handle] = server.listeners('request');
  let active;
  server.off('request', handle);
  server.on('request', (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    let route;
    if (url.pathname === '/api/pins') route = 'selection';
    else if (/^\/api\/artifacts\/.+\/pin$/.test(url.pathname)) route = 'one';
    else if (url.pathname === '/' && url.searchParams.has('fragment')) route = 'cards';
    else if (url.pathname === '/stats') route = url.searchParams.has('fragment') ? 'chart' : 'stats';
    if (!active || !route) return handle.call(server, req, res);
    const { delay, requests, trace } = active;
    const event = { method: req.method, route };
    requests.push(event);
    const begin = () => {
      const at = performance.now();
      const orig = store.statement;
      if (trace) {
        event.sql = 0;
        store.statement = function (...args) { event.sql++; return orig.apply(this, args); };
      }
      res.once('finish', () => {
        if (trace) store.statement = orig;
        event.status = res.statusCode;
        event.serverMs = +(performance.now() - at).toFixed(2);
      });
      handle.call(server, req, res);
    };
    if (delay) setTimeout(begin, delay);
    else begin();
  });
  return async (page, action, delay, trace) => {
    const batch = { delay, trace, requests: [] };
    active = batch;
    let sample;
    try { sample = await page.evaluate(interact, action); }
    finally { active = null; }
    const requests = batch.requests;
    const pin = action === 'pin' || action === 'unpin';
    const writes = typeof store.pinPages === 'function' ? 1 : 24;
    assert.equal(requests.length, pin ? writes + 1 : 1);
    assert.ok(requests.every(r => r.status === 200));
    assert.equal(sample.fetches, requests.length);
    if (pin) {
      assert.equal(requests.at(-1).route, 'cards');
      assert.equal(sample.message, (action === 'pin' ? 'Featured' : 'Unfeatured') + ' 24 of 24.');
      const count = action === 'pin' ? 24 : 0;
      assert.equal(sample.featured, count);
      assert.equal(store.one('SELECT count(*) AS n FROM artifacts WHERE pinned_at IS NOT NULL').n, count);
    } else assert.equal(sample.period, action);
    const serverMs = +requests.reduce((sum, r) => sum + r.serverMs, 0).toFixed(2);
    if (trace) {
      assert.ok(requests.every(r => r.sql > 0));
      return { ...sample, serverMs, requests, sql: requests.reduce((sum, r) => sum + r.sql, 0) };
    }
    return { ...sample, serverMs };
  };
}

// Runs in the browser. Start the clock at click/change and finish two
// animation frames after the final DOM update, including the gallery reload.
async function interact(action) {
  const pin = action === 'pin' || action === 'unpin';
  const el = document.querySelector(pin ? `#bulk [data-act="${action}"]` : '#popular select');
  performance.clearResourceTimings();
  const start = performance.now();
  if (pin) el.click();
  else { el.value = action; el.dispatchEvent(new Event('change', { bubbles: true })); }
  const bulk = document.querySelector('#bulk');
  const done = () => pin ? bulk.getAttribute('aria-busy') === 'false' : !el.isConnected;
  await new Promise((resolve, reject) => {
    const finish = () => { clearTimeout(timeout); observer.disconnect(); resolve(); };
    const observer = new MutationObserver(() => { if (done()) finish(); });
    const timeout = setTimeout(() => { observer.disconnect(); reject(new Error('UI did not update')); }, 60000);
    observer.observe(pin ? bulk : el.closest('#popular').parentNode, { attributes: true, childList: true, subtree: true });
    if (done()) finish();
  });
  const applied = performance.now();
  await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  const end = performance.now();
  const entries = performance.getEntriesByType('resource').filter(e => e.initiatorType === 'fetch');
  return {
    ...(pin ? { message: document.querySelector('#bulk-msg').textContent,
      featured: document.querySelectorAll('#results .card.pinned:not([hidden])').length }
      : { period: document.querySelector('#popular select').value }),
    fetches: entries.length, encodedBytes: entries.reduce((sum, e) => sum + e.encodedBodySize, 0),
    domMs: +(applied - start).toFixed(2), readyMs: +(end - start).toFixed(2),
  };
}

async function run(browser, size, delays, repeats) {
  const dir = mkdtempSync(join(tmpdir(), 'gallery-actions-'));
  let store, page, server;
  try {
    store = new Store(join(dir, 'actions.db'));
    store.db.exec('PRAGMA synchronous=OFF');
    const tokens = seed(store, size);
    // Leave room for 24 visible, initially unfeatured public cards on page one.
    store.run('UPDATE artifacts SET pinned_at = NULL WHERE pinned_at IS NOT NULL');
    store.changed();
    store.db.exec('PRAGMA synchronous=FULL');
    server = makeServer(store, { accessLog() {} });
    const measure = observe(server, store);
    await new Promise((ok, no) => server.once('error', no).listen(0, '127.0.0.1', ok));
    const origin = 'http://127.0.0.1:' + server.address().port;
    const result = [];
    for (const gallery of [true, false]) {
      page = await browser.newPage({ viewport: { width: 1280, height: 800 },
        ...(gallery && { storageState: { cookies: [], origins: [{ origin, localStorage: [{ name: 'artifact_token', value: tokens.admin }] }] } }) });
      await page.goto(origin + (gallery ? '/?view=list' : '/stats?weeks=2'), { waitUntil: 'networkidle' });
      if (gallery) {
        await page.locator('#select').click();
        await page.locator('#bulk [data-act="pin"]').waitFor();
        await page.locator('#results .card:not([hidden]) .pick input').evaluateAll(boxes => boxes.slice(0, 24).forEach(box => box.click()));
        assert.equal(await page.locator('#bulk-count').textContent(), '24 selected');
      }
      const actions = gallery ? ['pin', 'unpin'] : ['4', '2'];
      for (const delay of delays) {
        const cases = actions.map(action => ({ action, delay, samples: [] }));
        for (let i = 0; i <= repeats; i++) for (const c of cases) {
          const measurement = await measure(page, c.action, delay, i === 0);
          if (i === 0) c.probe = measurement;
          else c.samples.push(measurement);
        }
        for (const c of cases) {
          c.readyMs = c.samples.map(x => x.readyMs).sort((a, b) => a - b)[Math.ceil(repeats / 2) - 1];
          console.error(size, c.action, delay, 'ms delay', c.probe.fetches, 'requests', c.probe.sql, 'SQL', c.readyMs, 'ms');
          result.push(c);
        }
      }
      await page.close();
    }
    return { size, result };
  } finally {
    if (page && !page.isClosed()) await page.close();
    if (server) await new Promise(done => server.close(done));
    await store?.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

const string = { type: 'string' };
const { values } = parseArgs({ options: { sizes: string, delays: string, iterations: string } });
const repeats = Number(values.iterations ?? 5);
const sizes = (values.sizes ?? '100,1000,10000').split(',').map(Number);
const delays = (values.delays ?? '0,40').split(',').map(Number);
assert.ok(Number.isSafeInteger(repeats) && repeats > 0);
assert.ok(sizes.every(n => Number.isSafeInteger(n) && n >= 100));
assert.ok(delays.every(n => Number.isSafeInteger(n) && n >= 0 && n <= 1000));
const browser = await chromium.launch({ headless: true });
try {
  const report = { node: process.version, chromium: browser.version(), backend: 'sqlite', repeats, sizes: [] };
  for (const n of sizes) report.sizes.push(await run(browser, n, delays, repeats));
  console.log(JSON.stringify(report, null, 2));
} finally { await browser.close(); }
