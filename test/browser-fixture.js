// Each test file runs in its own Node process with its own home, server and Chromium.
// Tests within a file share the seeded site and get a fresh browser context each.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { before, after, beforeEach, afterEach } from 'node:test';
import { chromium } from 'playwright';

export const home = mkdtempSync(join(tmpdir(), 'html-browser-'));
process.env.HTML_SERVER_HOME = home;
export const { Store } = await import('../src/store.js');
export const { makeServer } = await import('../src/server.js');
export let store, server, browser, context, page, base, token, errors;

before(async () => {
  store = new Store(join(home, 'test.db'));
  token = store.createUser('browser-owner', true);
  const owner = store.userForToken(token).id;
  const put = (name, body, opts) => store.putVersion(owner, name, Buffer.from(body), opts);
  put('alpha.md', '# Alpha\n\n[[beta]]\n\n## One\nText\n\n## Two\nMore');
  put('beta.md', '# Beta\n\nAnother note');
  put('versions.md', '# Version one');
  put('versions.md', '# Version two');
  put('private.md', '# Private\n\nPrivate content', { visibility: 'private' });
  put('no-gesture.html', '<title>No gesture</title><script>setTimeout(() => parent.postMessage({htmlServer: "go", href: location.origin + "/docs"}, "*"), 50)</script><p>No gesture</p>');
  put('links.html', '<title>Links</title><a id="local" href="/pages/beta.md">Beta</a>');
  // A category is whatever a page's <meta name="category"> says: here, markup that would run if drawn as markup.
  put('odd-category.html', '<title>Odd category</title><meta name="category" content="<img src=x onerror=window.pwned=1 "><p>odd</p>');
  put('hostile.html', `<title>&lt;img src=x onerror=window.pwned=1&gt;</title><script>window.probe={};try{probe.token=localStorage.getItem('artifact_token')}catch(e){probe.storage=e.name}try{probe.parent=parent.document.title}catch(e){probe.parent=e.name}</script><p>Hostile</p>`);
  put('hostile.md', '# Hostile note\n<script>try{window.leaked=localStorage.getItem("artifact_token")}catch(e){window.blocked=e.name}</script>');
  put('hostile.ipynb', JSON.stringify({ nbformat: 4, cells: [{ cell_type: 'code', source: ['1'], outputs: [{ output_type: 'display_data', data: { 'text/html': '<script>try{window.leaked=localStorage.getItem("artifact_token")}catch(e){window.blocked=e.name}</script>' } }] }] }));
  server = makeServer(store);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
  browser = await chromium.launch({ headless: true, ...(process.env.PLAYWRIGHT_EXECUTABLE_PATH ? { executablePath: process.env.PLAYWRIGHT_EXECUTABLE_PATH } : {}) });
});
after(async () => {
  await browser?.close();
  if (server) await new Promise((r) => server.close(r));
  store?.close();
  rmSync(home, { recursive: true, force: true });
});
beforeEach(async () => {
  context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  page = await context.newPage(); page.setDefaultTimeout(8000);
  errors = []; page.on('pageerror', (e) => errors.push(e.message));
});
afterEach(async () => { await context.close(); assert.deepEqual(errors, []); });

// Keep temporary documents and usage samples out of the shared gallery.
export async function isolatedSite(t) {
  const store = new Store(':memory:');
  const token = store.createUser('stats-admin', true);
  const server = makeServer(store);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    store.close();
  });
  return { store, base: `http://127.0.0.1:${server.address().port}`, token, owner: store.userForToken(token).id };
}

// Deliver reads out of order, deliberately ignoring AbortSignal. A cancelled
// transport alone is insufficient: its response/body may already have arrived.
export const deferReads = (prefixes) => page.addInitScript((prefixes) => {
  const send = window.fetch;
  window.testReads = [];
  window.fetch = (path, options) => {
    if (!prefixes.some((p) => String(path).startsWith(p))) return send(path, options);
    return new Promise((resolve, reject) => window.testReads.push({ path,
      respond(body, status = 200) { resolve(new Response(body, { status, headers: { 'Content-Type': String(path).startsWith('/api/') ? 'application/json' : 'text/html' } })); },
      fail() { reject(new Error('offline')); },
    }));
  };
}, prefixes);
