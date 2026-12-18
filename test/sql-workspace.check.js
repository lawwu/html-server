// Opt-in integration check. Uses the real pinned DuckDB-WASM distribution
// (network required) and a fresh local HTML Server. No browser storage fixtures.
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join as pathJoin } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { chromium, firefox, webkit } from 'playwright';
import { makeServer } from '../src/server.js';
import { Store } from '../src/store.js';
import { typeNamed } from '../src/types.js';

const file = (name, contents) => ({ name, mimeType: 'application/octet-stream', buffer: Buffer.from(contents) });
// COPY (SELECT * FROM (VALUES (1,10),(2,4),(3,12)) AS t(id,qty)) TO 'units.parquet' (FORMAT PARQUET)
const units = Buffer.from('UEFSMRUAFSQVKCwVBhUAFQYVBgAAEkQCAAAABgEBAAAAAgAAAAMAAAAVABUkFSgsFQYVABUGFQYAABJEAgAAAAYBCgAAAAQAAAAMAAAAFQIZPDUAGA1kdWNrZGJfc2NoZW1hFQQAFQIlAhgCaWQlIgAVAiUCGANxdHklIgAWBhkcGSwmABwVAhkVABkYAmlkFQIWBhZGFkomCDwYBAMAAAAYBAEAAAAWACgEAwAAABgEAQAAABERAAAAJgAcFQIZFQAZGANxdHkVAhYGFkYWSiZSPBgEDAAAABgEBAAAABYAKAQMAAAAGAQEAAAAEREAAAAWjAEWBiYIFpQBACgoRHVja0RCIHZlcnNpb24gdjEuNC4zIChidWlsZCBkMWRjODhmOTUwKQDaAAAAUEFSMQ==', 'base64');

test('SQL workspace runs in an opaque frame and publishes only chosen inputs and SQL', { timeout: 180_000 }, async t => {
  const store = new Store(':memory:');
  const token = store.createUser('demo', true);
  const server = makeServer(store);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { await new Promise(resolve => server.close(resolve)); await store.close(); });
  const base = 'http://127.0.0.1:' + server.address().port;
  async function publish(content) {
    const response = await fetch(base + '/api/artifacts/report.html/content', {
      method: 'PUT', headers: { Authorization: 'Bearer ' + token }, body: JSON.stringify({type:'sql', content}),
    });
    assert.ok(response.ok, await response.text());
  }
  await publish(typeNamed('sql').example);
  const engine = { chromium, firefox, webkit }[process.env.SQL_WORKSPACE_BROWSER || 'chromium'];
  const browser = await engine.launch(process.env.PLAYWRIGHT_EXECUTABLE_PATH ? { executablePath: process.env.PLAYWRIGHT_EXECUTABLE_PATH } : {});
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1360, height: 880 } });
  const errors = [], requests = [];
  page.on('pageerror', e => errors.push(e.message));
  page.on('request', r => { if (/^https?:/.test(r.url())) requests.push(r.url()); });
  const preview = await page.goto(base + '/gallery/type-sql.html?preview=1');
  assert.equal(preview.headers()['content-security-policy'], 'sandbox allow-scripts');
  const standalone = await preview.body();
  const previewRows = await page.locator('tbody td').allTextContents();
  const previewCounts = await page.locator('.table-name small').allTextContents();
  assert.deepEqual(requests, [preview.url()]);

  async function open(url) {
    await page.goto(base + url);
    const frame = page.frames().at(-1);
    await frame.waitForFunction(() => document.querySelector('#message.error') || !document.querySelector('#output').hidden, null, { timeout: 75_000 });
    assert.equal(await frame.locator('#message').isVisible(), false, await frame.locator('#message').textContent());
    assert.equal(await frame.evaluate(() => self.origin), 'null');
    assert.equal(await frame.evaluate(() => { try { localStorage.getItem('x'); } catch (e) { return e.name; } }), 'SecurityError');
    assert.equal(await frame.locator('#statusText').textContent(), 'DuckDB-WASM');
    return frame;
  }
  let f = await open('/pages/report.html');
  const text = sel => f.locator(sel).innerText();
  const click = sel => f.locator(sel).click();
  const ready = async () => {
    await f.locator('#run:enabled').waitFor();
    await f.waitForFunction(() => document.querySelector('#run span').textContent === 'Run');
  };
  async function query(value, success = true) {
    await f.fill('#sql', value);
    await f.press('#sql', 'Control+Enter');
    await ready();
    assert.equal(await f.locator('#output').isVisible(), success, await f.locator('#message').textContent());
  }
  assert.equal(await text('#tableCount'), '5');
  assert.equal(await text('#queryCount'), '6');
  assert.equal(await f.locator('tbody tr').count(), 12);
  assert.deepEqual(await f.locator('tbody td').allTextContents(), previewRows);
  assert.deepEqual(await f.locator('.table-name small').allTextContents(), previewCounts);
  assert.equal(await text('tbody tr:first-child td:nth-child(5)'), '$110,601.07');
  assert.equal(await f.locator('#plot circle').count(), 12);
  const initialRequests = [...requests];
  for (const b of await f.locator('#saved button').all()) {
    await b.click();
    await ready();
    assert.ok(await f.locator('tbody tr').count(), await f.locator('#message').textContent());
  }
  await click('#next');
  assert.match(await text('#range'), /26–50/);
  await click('#examples');
  await f.getByText('Join two tables', { exact: true }).click();
  assert.match(await f.locator('#sql').inputValue(), /JOIN/);
  await click('#run');
  await ready();
  assert.match(await text('#range'), /of 50 rows/);
  await query("SELECT 12.345::DECIMAL(18,3), TIME '04:45:12.123456', INTERVAL '1 day', NULL, true, [1,2,3]");
  assert.deepEqual(await f.locator('tbody td').allTextContents(), ['1','12.345','04:45:12.123456','1 day','NULL','true','[1,2,3]']);
  await f.fill('#sql', 'SELECT sum(sin(i)) FROM range(1000000000) AS seq(i)');
  await click('#run');
  await f.locator('#run:has-text("Stop")').click();
  await ready();
  assert.match(await text('#message'), /Query stopped/);
  await query('SELECT 1 AS n WHERE FALSE');
  assert.equal(await f.locator('tbody tr').count(), 0);
  assert.match(await text('thead'), /n/);
  await query('SELECT * FROM range(20000000)');
  assert.match(await text('#note'), /10,000/);
  await query("SELECT * FROM read_csv('https://example.invalid/stays-local.csv')", false);
  assert.match(await text('#message'), /disabled/);
  await query('SET enable_external_access = true', false);
  assert.match(await text('#message'), /locked/);
  await query('SELECT * FROM not_here', false);
  await click('#history');
  assert.match(await text('#dialogBody'), /not_here/);
  await click('#dismiss');
  await f.locator('#files').setInputFiles([
    file('price list.csv', 'id,price\n1,5\n2,9\n3,3\n'),
    file('regions.json', '[{"id":1,"region":"East"},{"id":2,"region":"West"},{"id":3,"region":"East"}]'),
    file('units.parquet', units), file('unshared.csv', 'private_data\nsecret123\n'),
    file('price list.csv', 'id,n\n1,11\n'), file('broken.json', '{'),
  ]);
  await f.locator('#import:enabled').waitFor();
  assert.match(await text('#notice'), /broken.json/);
  assert.match(await text('#tables'), /price_list_2/);
  await click('#notice button');
  const join = 'SELECT region, sum(price * qty) AS amount FROM price_list JOIN regions USING (id) JOIN units USING (id) GROUP BY region ORDER BY region';
  await query(join);
  assert.equal(await text('tbody tr:first-child td:last-child'), '86');
  await click('[data-sort="1"]');
  assert.equal(await text('tbody tr:first-child td:last-child'), '36');
  await click('#search');
  await f.fill('#filter', 'east');
  assert.equal(await f.locator('tbody tr').count(), 1);
  await click('#clearFilter');
  await click('button[data-view="split"]');
  await click('[data-type="line"]');
  await click('#save');
  await f.fill('#saveName', 'Regional totals');
  await click('#saveForm button[type="submit"]');
  await click('#export');
  await f.fill('#packageTitle', 'Revenues <2025>');
  await f.uncheck('#useSample');
  assert.equal(await f.locator('input[name=file]:checked').count(), 0);
  await click('#build');
  await f.locator('#packageError:not(:empty)').waitFor();
  assert.match(await text('#packageError'), /price_list/);
  for (let i = 0; i < 3; i++) await f.check('input[name=file][value="' + i + '"]');
  await click('#build');
  const data = JSON.parse(await f.locator('#source').inputValue());
  assert.deepEqual(data.files.map(file => file.name), ['price_list','regions','units']);
  assert.equal(data.sample, false);
  assert.equal(data.queries.length, 1);
  assert.ok(!JSON.stringify(data).includes('not_here'));
  await click('#back');
  assert.equal(await f.locator('#packageTitle').inputValue(), data.title);
  assert.equal(await f.locator('input[name=file]:checked').count(), 3);
  await click('#dismiss');
  assert.deepEqual(requests, initialRequests, 'no network traffic while querying and importing');
  await publish(data);
  f = await open('/pages/report.html?raw=1');
  assert.equal(await text('#tableCount'), '3');
  assert.equal(await text('#queryCount'), '1');
  assert.equal(await text('#datasetName'), 'Revenues <2025>');
  assert.equal(await f.locator('#sql').inputValue(), join);
  assert.equal(await text('tbody tr:first-child td:last-child'), '86');
  assert.equal(await f.locator('[data-type="line"]').getAttribute('aria-pressed'), 'true');
  f = await open('/pages/report.html?raw=1&v=1');
  assert.equal(await text('#tableCount'), '5');
  assert.equal(await text('#queryTitle'), 'Monthly revenue');
  await click('#history');
  assert.equal(await f.locator('#dialogBody .entry').count(), 1);
  await click('#dismiss');
  await page.setViewportSize({width: 320, height: 710});
  await query('SELECT * FROM range(20000)');
  await click('[data-view=split]');
  assert.ok(await f.evaluate(() => {
    const foot = document.querySelector('.foot');
    return foot.scrollWidth <= innerWidth && foot.scrollHeight <= foot.clientHeight &&
      document.getElementById('next').getBoundingClientRect().right <= innerWidth;
  }));
  // A private workspace opens inside the trusted review shell. The opaque
  // document can run its saved query without receiving a server credential.
  const owner = store.userForToken(token).id, reader = store.createUser('reader');
  store.setVisibility(owner, 'report.html', 'private');
  store.setCollaborator(owner, 'report.html', 'reader', 'viewer');
  await page.goto(base + '/docs');
  await page.evaluate(value => localStorage.setItem('artifact_token', value), reader);
  await page.goto(base + '/review/report.html');
  const report = page.frameLocator('#frame');
  const total = report.locator('tbody tr:first-child td:last-child');
  await total.waitFor({timeout:75_000});
  assert.equal(await total.textContent(), '86');
  assert.equal(await total.evaluate(() => self.origin), 'null');
  assert.ok(!(await page.content()).includes(reader));
  store.revokeCollaborator(owner, 'report.html', 'reader');
  await page.reload();
  await page.locator('#err', {hasText: /no such artifact/i}).waitFor();
  assert.equal(await page.locator('#frame').count(), 0);
  // A standalone copy may have a different opaque origin from its worker.
  // Verify a failed startup is recoverable without a page reload.
  const dir = await mkdtemp(pathJoin(tmpdir(), 'sql-workspace-'));
  t.after(() => rm(dir, {recursive:true, force:true}));
  const path = pathJoin(dir, 'summit.html');
  await writeFile(path, standalone);
  await page.route('**/duckdb-eh.wasm', route => route.abort());
  await page.goto(pathToFileURL(path).href);
  await page.locator('#retry').waitFor();
  assert.equal(await page.locator('#import').isDisabled(), true);
  await page.unroute('**/duckdb-eh.wasm');
  await page.locator('#retry').click();
  await page.locator('tbody tr').first().waitFor({timeout:75_000});
  assert.deepEqual(await page.locator('tbody td').allTextContents(), previewRows);
  assert.deepEqual(errors, []);
});
