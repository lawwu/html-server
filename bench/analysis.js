// A separate, entirely local workload. Row counts here describe one CSV.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { readDataset } from '../public/dataset.js';
import { createProfile } from '../public/profile.js';

export function metricsCsv(rows, width, gaps) {
  const names = Array.from({ length: width }, (_, i) => 'metric-' + (i + 1));
  const lines = [['region', ...names].join(',')];
  let selected = 0;
  for (let i = 0; i < rows; i++) {
    const day = i % 47 === 46 ? i - 1 : i; // Some exact duplicates.
    const region = day % 4 ? 'East' : 'West';
    if (region === 'East') selected++;
    const values = names.map((_, j) => {
      if ((gaps === 'each' || (gaps === 'some' && j % 7 === 0)) && (day + j * 7) % 43 === 0) return '';
      const trend = (day % 365) * (j % 9 - 4);
      return (2000 + trend + (day * (j + 7) * 101 % 10007) / 100).toFixed(2);
    });
    lines.push([region, ...values].join(','));
  }
  return { csv: lines.join('\n'), selected };
}

async function local(file, selected, width) {
  const start = performance.now();
  const profile = createProfile(await readDataset(file));
  const initial = profile.select();
  const ready = performance.now();
  const result = profile.select({ search: 'east' });
  const end = performance.now();
  assert.equal(result.count, selected);
  assert.equal(initial.pairs.length, width * (width - 1) / 2);
  return { openMs: ready - start, filterMs: end - ready };
}

async function ui(browser, base, csv, selected) {
  const context = await browser.newContext({ locale: 'en-US', viewport: { width: 1280, height: 800 } });
  try {
    const page = await context.newPage();
    const unexpected = [];
    await page.goto(base);
    context.on('request', req => {
      if (req.method() !== 'GET' || !req.url().startsWith(base + '/_static/')) unexpected.push(req.url());
    });
    const start = await page.evaluate(text => {
      const data = new DataTransfer();
      data.items.add(new File([text], 'metrics.csv'));
      const at = performance.now();
      document.body.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: data }));
      return at;
    }, csv);
    const painted = () => page.evaluate(() => new Promise(resolve =>
      requestAnimationFrame(() => requestAnimationFrame(() => resolve(performance.now())))));
    const dialog = page.getByRole('dialog', { name: 'Data explorer' });
    await page.waitForFunction(() => document.querySelector('.analysis-host')?.shadowRoot
      ?.querySelector('table[aria-label="Column profiles"]'));
    const openMs = await painted() - start;
    await dialog.getByRole('button', { name: 'Data preview', exact: true }).click();
    await dialog.getByRole('table', { name: 'Data preview' }).locator('tbody tr').first().waitFor();
    const search = dialog.getByRole('searchbox', { name: 'Search rows' });
    const input = await search.evaluate(el => {
      const at = performance.now();
      el.value = 'east';
      el.dispatchEvent(new Event('input', { bubbles: true }));
      return at;
    });
    await page.waitForFunction(() => document.querySelector('.analysis-host')?.shadowRoot
      ?.querySelector('[role="status"]')?.textContent.includes(' of '));
    const filterMs = await painted() - input;
    const status = await dialog.getByRole('status').textContent();
    assert.equal(Number(status.split(' of ')[0].replaceAll(',', '')), selected);
    assert.deepEqual(unexpected, [], 'analyzing a local file should load only static assets');
    return { openMs, filterMs };
  } finally { await context.close(); }
}

async function main() {
  const string = { type: 'string' };
  const { values } = parseArgs({ options: { rows: string, columns: string, gaps: string, iterations: string, browser: { type: 'boolean' } } });
  const sizes = (values.rows ?? '100,1000,10000').split(',').map(Number);
  const widths = (values.columns ?? '8,32,128').split(',').map(Number);
  const gaps = values.gaps ?? 'none', repeats = Number(values.iterations ?? (values.browser ? 3 : 5));
  assert.ok(['none', 'some', 'each'].includes(gaps) && Number.isSafeInteger(repeats) && repeats > 0);
  assert.ok(sizes.every(n => Number.isSafeInteger(n) && n >= 100 && n <= 500000));
  assert.ok(widths.every(w => Number.isSafeInteger(w) && w >= 2 && w <= 255 && (w + 1) * Math.max(...sizes) <= 5000000));
  const report = { node: process.version, gaps, repeats, results: [] };
  const dir = mkdtempSync(join(tmpdir(), 'profile-bench-'));
  let browser, server, store, base;
  try {
    if (values.browser) {
      const { Store } = await import('../src/store.js');
      const { makeServer } = await import('../src/server.js');
      const { chromium } = await import('playwright');
      store = new Store(join(dir, 'site.db'));
      server = makeServer(store, { accessLog() {} });
      await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
      base = 'http://127.0.0.1:' + server.address().port;
      browser = await chromium.launch({ headless: true });
      report.chromium = browser.version();
    }
    for (const rows of sizes) for (const columns of widths) {
      const { csv, selected } = metricsCsv(rows, columns, gaps);
      const file = new File([csv], 'metrics.csv');
      const results = [];
      for (let i = browser ? 0 : -1; i < repeats; i++) {
        global.gc?.();
        const result = browser ? await ui(browser, base, csv, selected) : await local(file, selected, columns);
        if (i >= 0) results.push(Object.fromEntries(Object.entries(result).map(([k,v]) => [k, Number(v.toFixed(2))])));
      }
      const median = key => results.map(r => r[key]).sort((a,b) => a-b)[Math.ceil(repeats / 2) - 1];
      const openMs = median('openMs'), filterMs = median('filterMs');
      report.results.push({ rows, columns, bytes: file.size, selected, openMs, filterMs, samples: results });
      console.error(rows, 'rows ×', columns, 'measures. Open', openMs, 'ms, filter', filterMs, 'ms');
    }
    console.log(JSON.stringify(report, null, 2));
  } finally {
    await browser?.close();
    if (server) await new Promise(done => server.close(done));
    await store?.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

if (import.meta.main) await main();
