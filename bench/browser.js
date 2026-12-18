import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { slug } from './dataset.js';
import { pageUrl } from '../src/paths.js';

export const browserCases = ['browser-gallery', 'browser-note', 'browser-overlay', 'browser-review'];
const timeout = 120_000; // Large unoptimized overlays can block the main thread.

// Check actual thumbnail loads separately. The idle confirmation delay never
// contributes to the ready timestamp or the last visible response timestamp.
async function galleryPreviews(page) {
  await page.waitForLoadState('networkidle', { timeout: 30_000 });
  const result = await page.evaluate(() => {
    const visible = [...document.querySelectorAll('.card .thumb')].filter(thumb => {
      const box = thumb.getBoundingClientRect();
      return box.width > 0 && box.top < innerHeight && box.bottom > 0;
    });
    const urls = new Set(visible.map(t => t.querySelector('iframe')?.src));
    const previews = performance.getEntriesByType('resource').filter(r => r.name.includes('?preview=1'));
    const shown = previews.filter(r => urls.has(r.name));
    return { visible: visible.length, loaded: shown.length, previews: previews.length,
      lastVisibleMs: Math.round(Math.max(0, ...shown.map(r => r.responseEnd))) };
  });
  assert.ok(result.visible > 0);
  assert.equal(result.loaded, result.visible, 'each visible card must get its preview');
  return result;
}

// Observe one representative node. Waiting for network idle misses the entire
// layout simulation. Don't count the 1.2s confirmation window as animation.
async function settled(page, selector, start = 0) {
  return page.evaluate(async ({ selector, start }) => {
    const node = document.querySelector(selector);
    let last = performance.now(), frames = 0;
    const observer = new MutationObserver(() => { frames++; last = performance.now(); });
    observer.observe(node, { attributes: true, attributeFilter: ['transform'] });
    const until = last + 180_000;
    while (performance.now() - last < 1200 && performance.now() < until) {
      await new Promise(resolve => requestAnimationFrame(resolve));
    }
    observer.disconnect();
    const tasks = window.benchmarkTasks.filter(task => task.startTime >= start);
    return { lastTransformMs: Math.round(last - start), settled: performance.now() - last >= 1200,
      observedFrames: frames, longTasks: tasks.length,
      longTaskMs: Math.round(tasks.reduce((ms, task) => ms + task.duration, 0)) };
  }, { selector, start });
}

// Dispatch to known nodes (overlap makes coordinate picking nondeterministic).
// Record both the synchronous handler and two frames, including style/paint.
async function interact(page) {
  return page.evaluate(async () => {
    const svg = document.querySelector('.graph-stage .live-graph');
    const nodes = svg.querySelectorAll('.node');
    const frame = () => new Promise(done => requestAnimationFrame(done));
    const ms = t => Math.round(t * 10) / 10;
    const hover = [];
    let active;
    for (let i = 0; i < 12; i++) {
      const n = nodes[(61 * i + 9) % nodes.length];
      const start = performance.now();
      active?.dispatchEvent(new PointerEvent('pointerleave'));
      n.dispatchEvent(new PointerEvent('pointerenter'));
      const handlerMs = ms(performance.now() - start);
      await frame(); await frame();
      hover.push({ handlerMs, twoFramesMs: ms(performance.now() - start) });
      if (!n.classList.contains('on')) throw new Error('graph did not highlight the hovered node');
      active = n;
    }
    active.dispatchEvent(new PointerEvent('pointerleave'));
    await frame(); await frame();
    return { hover };
  });
}

async function sampleOverlay(page, settle, interactions) {
  const session = await page.context().newCDPSession(page);
  const heap = async () => {
    await session.send('HeapProfiler.collectGarbage');
    return (await session.send('Runtime.getHeapUsage')).usedSize;
  };
  const before = await heap();
  const start = await page.evaluate(() => performance.now());
  await page.locator('.graph-expand').click({ timeout });
  // waitForSelector returns a handle which can retain the entire detached
  // graph in the test process. A locator waits without owning that element.
  await page.locator('.graph-stage .node').first().waitFor({ state: 'attached', timeout });
  const opened = await page.evaluate(async () => {
    await new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)));
    return { time: performance.now(), nodes: document.querySelectorAll('.graph-stage .node').length };
  });
  const stats = settle && await settled(page, '.graph-stage .node', start);
  if (interactions && stats.settled) stats.interactions = await interact(page);
  await page.keyboard.press('Escape');
  await page.locator('.graph-panel').waitFor({ state: 'hidden', timeout });
  await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
  const after = await heap();
  await session.detach();
  return { openMs: Math.round(opened.time - start), nodes: opened.nodes, ...stats,
    retainedMiB: Math.round(100 * (after - before) / 1048576) / 100,
    remainingNodes: await page.locator('.graph-stage .node').count() };
}

export async function browserTimings(base, cases, repeats, { settle, reducedMotion, interactions, review } = {}) {
  const browser = await chromium.launch({ headless: true });
  const results = [];
  try {
    for (const [name, path, ready] of [
      ['browser-gallery', '/', '.card'],
      ['browser-note', pageUrl(slug(5)), '.live-graph'],
      ['browser-overlay', pageUrl(slug(5)), '.graph-expand'],
      ['browser-review', '/review/' + slug(0), '#list .r'],
    ]) {
      if (!cases(name)) continue;
      const discussion = name === 'browser-review' && review();
      for (let i = 0; i < repeats; i++) {
        const page = await browser.newPage({ viewport: { width: 1280, height: 800 },
          reducedMotion: reducedMotion ? 'reduce' : 'no-preference' });
        if (settle) await page.addInitScript(() => {
          window.benchmarkTasks = [];
          new PerformanceObserver(list => {
            for (const { startTime, duration } of list.getEntries()) window.benchmarkTasks.push({ startTime, duration });
          }).observe({ type: 'longtask', buffered: true });
        });
        if (discussion) await page.addInitScript(({ url, token }) => {
          if (window === top && location.href === url) localStorage.setItem('artifact_token', token);
        }, { url: base + path, token: discussion.token });
        let requests = 0, identityRequests = 0;
        const errors = [];
        page.on('request', r => {
          requests++;
          if (r.url() === base + '/api/me') identityRequests++;
        });
        page.on('pageerror', e => errors.push(e.message));
        try {
          const response = await page.goto(base + path, { waitUntil: 'domcontentloaded', timeout });
          assert.equal(response.status(), 200);
          await page.waitForSelector(ready, { state: 'attached', timeout });
          const sample = await page.evaluate(async () => {
            await new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)));
            const nav = performance.getEntriesByType('navigation')[0];
            const result = { readyMs: performance.now(), domMs: nav.domContentLoadedEventEnd,
              elements: document.getElementsByTagName('*').length, bytes: nav.encodedBodySize };
            return result;
          });
          if (name === 'browser-gallery') sample.gallery = await galleryPreviews(page);
          if (name === 'browser-overlay') sample.overlay = await sampleOverlay(page, settle, interactions);
          if (discussion) {
            await page.locator('#who', { hasText: 'Signed in as owner' }).waitFor({ state: 'attached', timeout: 30_000 });
            const review = await page.evaluate(() => {
              const body = performance.getEntriesByType('resource').find(r => r.name.includes('/comments?'));
              return { comments: document.querySelectorAll('#list .c, #list .r').length,
                replies: document.querySelectorAll('#list .c .r').length, responseMs: body.responseEnd };
            });
            assert.equal(review.replies, discussion.threads);
            assert.equal(review.comments, discussion.comments);
            sample.review = { ...review, identityRequests, renderMs: Math.round(sample.readyMs - review.responseMs) };
          }
          assert.deepEqual(errors, []);
          results.push({ name, ...sample, requests });
          console.error(name, Math.round(sample.readyMs), 'ms,', requests, 'requests');
        } finally { await page.close(); }
      }
    }
    return { chromium: browser.version(), results };
  } finally { await browser.close(); }
}
