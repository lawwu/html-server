// Run against a disposable server. Observe actual network requests as well as
// the rendered document, since hidden data would still be part of a published page.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { before, after, beforeEach, afterEach, test } from 'node:test';
import { chromium } from 'playwright';
import AxeBuilder from '@axe-core/playwright';
import { makeServer } from '../src/server.js';
import { testDatabase } from './fixture.js';

const home = mkdtempSync(join(tmpdir(), 'html-analysis-'));
let db, store, server, base, token, browser, page, errors, requests;
before(async () => {
  db = await testDatabase(home);
  store = db.open();
  token = store.createUser('analyst', true);
  server = makeServer(store);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
  browser = await chromium.launch({ headless: true, ...(process.env.PLAYWRIGHT_EXECUTABLE_PATH ? { executablePath: process.env.PLAYWRIGHT_EXECUTABLE_PATH } : {}) });
});
after(async () => {
  await browser?.close();
  if (server) await new Promise((r) => server.close(r));
  await store?.close();
  await db?.drop();
  rmSync(home, { recursive: true, force: true });
});
beforeEach(async () => {
  const context = await browser.newContext({ viewport: { width: 1370, height: 920 } });
  page = await context.newPage();
  page.setDefaultTimeout(6000);
  errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(base);
  requests = [];
  // WebKit also reports reading a local File as a blob: URL request.
  // The home page's lazy previews may ask for their pages only now; they are no part of the explorer.
  const preview = (r) => r.method() === 'GET' && r.url().startsWith(base + '/') && new URL(r.url()).search.startsWith('?preview=1');
  page.context().on('request', (r) => { if (!r.url().startsWith('blob:' + base + '/') && !preview(r)) requests.push(r); });
});
afterEach(async () => { await page.context().close(); assert.deepEqual(errors, []); });

const drop = (files) => page.evaluate((files) => {
  const dataTransfer = new DataTransfer();
  for (const [name, body] of files) dataTransfer.items.add(new File([body], name));
  document.body.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer }));
}, files);
const trips = 'zone,rides,cost,rating\nWest,1,2,3\nEast,2,4,5\nEast,2,4,5\nWest,3,6,\nWest,4,8,4\nEast,5,10,4\nWest,50,100,4';
const button = (name) => page.getByRole('button', { name, exact: true });
const analysis = () => page.getByRole('dialog', { name: 'Data explorer' });

test('dropping a CSV opens a local profile before sign-in or publication', async () => {
  await drop([['trips.csv', trips]]);
  const report = analysis();
  await report.getByRole('heading', { name: 'trips.csv' }).waitFor();
  assert.match(await report.getByRole('table', { name: 'Column profiles' }).innerText(), /zone.*Category/si);
  assert.match(await report.getByRole('status').textContent(), /7 rows/i);
  await report.getByRole('heading', { name: 'Observations' }).waitFor();
  assert.deepEqual(requests.filter((r) => r.method() !== 'GET' || !r.url().startsWith(base + '/_static/')).map((r) => r.url()), []);
  await button('Close data explorer').click();
  assert.equal(await page.locator('dialog[open]').count(), 0);
});

test('Analyze data offers a local example and opens the same explorer for Parquet', async () => {
  await button('Analyze data').click();
  await analysis().getByText('1,284 rows · 9 columns').waitFor();
  await analysis().getByRole('img', { name: /Distance .* and Duration .*1,284 complete pairs/ }).waitFor();
  await button('Try sample data').click();
  await analysis().getByRole('heading', { name: 'Bike trips.csv' }).waitFor();
  await analysis().getByText('Fare ($) by Member', { exact: true }).click();
  await analysis().getByText(/Mean Fare .* by Member/).waitFor();
  await analysis().getByLabel('Choose dataset').setInputFiles('test/fixtures/trips.parquet');
  await analysis().getByRole('heading', { name: 'trips.parquet' }).waitFor();
  const schema = analysis().getByRole('table', { name: 'Column profiles' });
  assert.match(await schema.innerText(), /visits.*Integer.*day.*Date.*id.*Text/is);
  assert.equal(requests.some((r) => r.method() !== 'GET'), false);
});

test('a column drill-down filters the whole report, combines bar selections, and resets the selection', async () => {
  await drop([['trips.csv', trips]]);
  await button('zone').click();
  await analysis().getByRole('heading', { name: 'zone', exact: true }).waitFor();
  await button('West, 4 rows').click();
  await page.getByText('4 of 7 rows', { exact: true }).waitFor();
  await button('Overview').click();
  const table = analysis().getByRole('table', { name: 'Column profiles' });
  assert.match(await table.getByRole('row', { name: /^zone/i }).innerText(), /Category\s+1\s+0/);
  await button('rides').click();
  await analysis().getByRole('button', { name: /1 to .*3 rows/ }).first().click();
  await page.getByText('3 of 7 rows', { exact: true }).waitFor();
  await button('Reset filters').click();
  await page.getByText('7 rows', { exact: true }).waitFor();
});

test('the data preview sorts numerically, searches globally and composes typed filters, including empty selections', async () => {
  await drop([['trips.csv', trips]]);
  await button('Data preview').click();
  const rows = analysis().getByRole('table', { name: 'Data preview' }).locator('tbody tr');
  await rows.first().waitFor();
  assert.equal(await rows.count(), 7);
  await button('Sort by rides').click();
  await button('Sort by rides').click();
  await rows.first().getByText('50', { exact: true }).waitFor();
  const search = analysis().getByRole('searchbox', { name: 'Search rows' });
  await search.fill('west');
  await page.getByText('4 of 7 rows', { exact: true }).waitFor();
  await button('Add filter').click();
  await page.getByLabel('Filter by column').selectOption({ label: 'rides' });
  await page.getByLabel('Minimum', { exact: true }).fill('5');
  await button('Apply filter').click();
  await page.getByText('1 of 7 rows', { exact: true }).waitFor();
  await rows.first().getByText('50', { exact: true }).waitFor();
  assert.equal(await rows.count(), 1);
  await search.fill('no matches here');
  await page.getByText('No matching rows').waitFor();
  await search.fill('');
  await page.getByText('2 of 7 rows', { exact: true }).waitFor();
  await button('Overview').click();
  await analysis().getByRole('table', { name: 'Column profiles' }).waitFor();
  await page.getByText('2 of 7 rows', { exact: true }).waitFor();
  await button('Reset filters').click();
  await page.getByText('7 rows', { exact: true }).waitFor();
});

test('quality distinguishes repeated groups from extra copies and opens the exact outlier, duplicate and missing records', async () => {
  await drop([['trips.csv', trips]]);
  await button('Data quality').click();
  await page.getByText('2 repeated rows', { exact: true }).waitFor();
  await button('View duplicate rows').click();
  const rows = analysis().getByRole('table', { name: 'Data preview' }).locator('tbody tr');
  await page.getByText('2 of 7 rows', { exact: true }).waitFor();
  await rows.first().waitFor();
  assert.deepEqual(await rows.locator('th').allTextContents(), ['2', '3']);
  await button('Reset filters').click();
  await page.getByText('7 rows', { exact: true }).waitFor();
  await button('Data quality').click();
  await button('View outliers in rides').click();
  await page.getByText('1 of 7 rows', { exact: true }).waitFor();
  await rows.first().getByText('50', { exact: true }).waitFor();
  await button('Reset filters').click();
  await page.getByText('7 rows', { exact: true }).waitFor();
  await button('Data quality').click();
  await button('View missing values in rating').click();
  await page.getByText('1 of 7 rows', { exact: true }).waitFor();
  await rows.first().getByText('Missing', { exact: true }).waitFor();
  assert.equal(await rows.first().locator('th').textContent(), '4');
});

test('matrix cells choose a pair, scatter brushing filters both axes and categorical pairs filter the report', async () => {
  await drop([['trips.csv', trips]]);
  await button('Relationships').click();
  const matrix = analysis().getByRole('table', { name: 'Correlation matrix' });
  await matrix.getByRole('button', { name: 'rides and cost, r = 1.00, 7 complete pairs' }).click();
  assert.equal(await page.getByLabel('X axis').inputValue(), '1');
  assert.equal(await page.getByLabel('Y axis').inputValue(), '2');
  const chart = analysis().getByRole('img', { name: 'rides and cost, 7 complete pairs' });
  await chart.waitFor();
  const box = await chart.boundingBox();
  await page.mouse.move(box.x + 0.7 * box.width, box.y + box.height * 0.4);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width + 3, box.y - 4, { steps: 6 });
  await page.mouse.up();
  await page.getByText('1 of 7 rows', { exact: true }).waitFor();
  await button('Reset filters').click();
  await page.getByText('7 rows', { exact: true }).waitFor();
  await page.getByLabel('X axis').selectOption({ label: 'zone' });
  await button('West, 4 rows').click();
  await page.getByText('4 of 7 rows', { exact: true }).waitFor();
  await matrix.getByRole('button', { name: 'rides and cost, r = 1.00, 4 complete pairs' }).waitFor();
});

const reportSource = async (file, version = 1) => {
  const r = await fetch(`${base}/api/artifacts/${file}/versions/${version}`, { headers: { Authorization: 'Bearer ' + token } });
  assert.equal(r.status, 200);
  return r.text();
};

test('publication defaults to a private, self-contained summary with no labels, raw rows, credential, search or point data', async () => {
  await drop([['survey.json', JSON.stringify([
    { city: 'Secret Harbor', a: 1, b: 10 }, { city: 'Secret Harbor', a: 2, b: 20 },
    { city: 'Secret Lake', a: 3, b: 30 }, { city: 'Excluded Town', a: 4, b: 40 },
  ])]]);
  await button('Data preview').click();
  await page.getByLabel('Search rows').fill('SECRET');
  await page.getByText('3 of 4 rows').waitFor();
  await button('Publish report').click();
  const dialog = page.getByRole('dialog', { name: 'Publish report' });
  assert.equal(await dialog.getByLabel('Include raw data').isChecked(), false);
  assert.equal(await dialog.getByLabel('Private', { exact: true }).isChecked(), true);
  await dialog.getByLabel('Sign-in token').fill(token);
  await dialog.getByLabel('Folder', { exact: true }).fill('work');
  await dialog.getByLabel('Version note').fill('Study summary');
  assert.ok(requests.every((r) => r.method() === 'GET' && r.url().startsWith(base + '/_static/')));
  await button('Publish summary').click();
  const link = dialog.getByRole('link', { name: 'Open report' });
  await link.waitFor();
  const path = await link.getAttribute('href');
  assert.match(path, /^\/v\//);
  const writes = requests.filter((r) => r.method() === 'PUT');
  assert.equal(writes.length, 1);
  const plans = requests.filter((r) => r.method() === 'POST');
  assert.equal(plans.length, 1);
  assert.equal(new URL(plans[0].url()).pathname, '/api/upload-plan');
  assert.deepEqual(plans[0].postDataJSON(), { files: [{ kind: 'page', path: 'work/survey-report.html' }] });
  assert.equal(writes[0].headers()['x-upload-plan'], (await (await plans[0].response()).json()).results[0].check);
  const html = await reportSource('work/survey-report.html');
  assert.match(writes[0].headers()['content-type'], /^text\/html/);
  assert.equal(new URL(writes[0].url()).pathname, '/api/artifacts/work/survey-report.html');
  assert.equal(new URL(writes[0].url()).searchParams.get('summary'), '1');
  assert.equal(html.includes(token), false);
  assert.doesNotMatch(html, /Secret Harbor|Secret Lake|Excluded Town|SECRET|<script[^>]+src=|<link[^>]*stylesheet/);
  const response = await page.goto(base + path);
  assert.match(response.headers()['content-security-policy'], /^sandbox allow-scripts/);
  assert.doesNotMatch(response.headers()['content-security-policy'], /allow-same-origin/);
  await page.getByText('Summary only').waitFor();
  await page.getByText('3 rows', { exact: true }).waitFor();
  assert.equal(await button('Data preview').count(), 0);
  await button('city').click();
  await page.getByText('Value 1', { exact: true }).waitFor();
  await button('Relationships').click();
  await page.getByText('Pearson r = 1.00').waitFor();
  assert.equal(await page.evaluate(() => { try { localStorage.getItem('artifact_token'); return false; } catch { return true; } }), true);
});

test('only an explicit opt-in embeds filtered rows, which remain interactive and inert as markup inside the normal page frame', async () => {
  const hostile = '</script><img src="/bad-image" onerror="window.escaped=true"><script>window.escaped=true</script>';
  await page.evaluate((token) => localStorage.setItem('artifact_token', token), token);
  await drop([['rows.json', JSON.stringify([
    { side: 'A', value: 1, [hostile]: 'Kept record' }, { side: 'A', value: 2, [hostile]: hostile },
    { side: 'B', value: 3, [hostile]: 'Omitted record' },
  ])]]);
  await button('side').click();
  await button('A, 2 rows').click();
  await page.getByText('2 of 3 rows').waitFor();
  await button('Publish report').click();
  const dialog = page.getByRole('dialog', { name: 'Publish report' });
  await dialog.getByLabel('Include raw data').check();
  await dialog.getByLabel('Private', { exact: true }).uncheck();
  await button('Publish with rows').click();
  const link = dialog.getByRole('link', { name: 'Open report' });
  await link.waitFor();
  assert.equal(await link.getAttribute('href'), '/pages/rows-report.html');
  const html = await reportSource('rows-report.html');
  assert.match(html, /Kept record/);
  assert.doesNotMatch(html, /Omitted record|<img src="\/bad-image"/);
  assert.equal(html.includes(token), false);
  assert.equal(await page.evaluate(() => !!window.escaped), false);
  await button('Done').click();
  await button('Publish report').click();
  assert.equal(await dialog.getByLabel('Include raw data').isChecked(), false);
  await page.goto(base + '/pages/rows-report.html');
  const frame = page.frameLocator('.page-frame');
  await frame.getByText('Rows included', { exact: true }).waitFor();
  await frame.getByRole('button', { name: 'Data preview', exact: true }).click();
  const preview = frame.getByRole('table', { name: 'Data preview' });
  await preview.getByText('Kept record', { exact: true }).waitFor();
  assert.equal(await preview.locator('tbody tr').count(), 2);
  assert.equal(await preview.locator('img').count(), 0);
  await frame.getByLabel('Search rows').fill('Kept record');
  await frame.getByText('1 of 2 rows').waitFor();
  assert.deepEqual(await frame.locator('body').evaluate(() => {
    let blocked = 0;
    try { localStorage.getItem('artifact_token'); } catch { blocked++; }
    try { parent.document.title; } catch { blocked++; }
    return [!!window.escaped, blocked];
  }), [false, 2]);
  assert.equal(requests.some((r) => r.url().includes('bad-image')), false);
});

test('all sections and schema counts are visible on a phone, including with long column names', async () => {
  await page.setViewportSize({ width: 375, height: 812 });
  await drop([['report.csv', 'A very long label for a column with values,' + trips.replaceAll('\n', '\nx,')]]);
  const report = analysis();
  const nav = report.getByRole('navigation');
  await nav.waitFor();
  assert.ok(await nav.evaluate((e) => e.scrollWidth <= e.clientWidth));
  const schema = report.getByRole('table', { name: 'Column profiles' });
  assert.ok(await schema.evaluate((e) => e.scrollWidth <= e.parentElement.clientWidth));
  await button('rides').click();
  await report.getByLabel('Selected column').selectOption({ label: 'zone' });
  await button('West, 4 rows').click();
  await page.getByText('4 of 7 rows').waitFor();
  await button('Data preview').click();
  await report.getByRole('table', { name: 'Data preview' }).waitFor();
});

test('typing a search or nested folder leaves keyboard focus in the explorer', async () => {
  await drop([['path.csv', 'path\nwork/reports\nwork/notes']]);
  await button('Data preview').click();
  const search = page.getByLabel('Search rows');
  await search.pressSequentially('work/r');
  assert.equal(await search.inputValue(), 'work/r');
  await page.getByText('1 of 2 rows').waitFor();
  await button('Publish report').click();
  const folder = page.getByLabel('Folder', { exact: true });
  await folder.pressSequentially('work/data');
  assert.equal(await folder.inputValue(), 'work/data');
  await page.keyboard.press('Escape');
  await button('Publish report').waitFor();
  assert.equal(await page.getByRole('dialog', { name: 'Publish report' }).count(), 0);
});

test('dragging across a text length histogram composes with a numeric bar selection', async () => {
  await drop([['labels.csv', 'name,n\nA,1\nBC,2\nDEF,3\nGHIJ,4\nKLMNO,5']]);
  await button('name').click();
  const bars = analysis().getByRole('group', { name: 'Distribution of name' }).getByRole('button');
  await bars.first().waitFor();
  const first = await bars.nth(0).boundingBox(), third = await bars.nth(2).boundingBox();
  await page.mouse.move(first.x + first.width / 2, first.y + 14);
  await page.mouse.down();
  await page.mouse.move(third.x + third.width / 2, third.y + 30, { steps: 4 });
  await page.mouse.up();
  await page.getByText('3 of 5 rows', { exact: true }).waitFor();
  await page.getByText('name length 1 to 3', { exact: true }).waitFor();
  await button('Overview').click();
  await button('n').click();
  await button('2, 1 row').click();
  await page.getByText('1 of 5 rows', { exact: true }).waitFor();
  await button('Data preview').click();
  await analysis().getByText('BC', { exact: true }).waitFor();
});

test('preview and offline download work without signing in, with the same privacy defaults as publishing', async () => {
  await drop([['routes.csv', 'place,miles\nHidden cove,1\nHidden cove,2\nPrivate quay,4']]);
  await button('Publish report').click();
  await button('Preview report').click();
  const proof = page.getByRole('dialog', { name: 'Report preview' });
  const iframe = proof.locator('iframe');
  await iframe.contentFrame().getByText('Summary only', { exact: true }).waitFor();
  assert.equal(await iframe.getAttribute('sandbox'), 'allow-scripts');
  assert.doesNotMatch(await iframe.getAttribute('srcdoc'), /Hidden cove|Private quay/);
  await iframe.contentFrame().getByRole('button', { name: 'place', exact: true }).click();
  await iframe.contentFrame().getByText('Value 1', { exact: true }).waitFor();
  await button('Back to publishing').click();
  const downloading = page.waitForEvent('download');
  await button('Download HTML').click();
  const download = await downloading;
  assert.equal(download.suggestedFilename(), 'routes-report.html');
  const file = join(home, 'report.html');
  await download.saveAs(file);
  assert.ok(requests.every((r) => r.method() === 'GET' && r.url().startsWith(base + '/_static/')));
  await page.context().setOffline(true);
  await page.goto('file://' + file);
  await page.getByText('Summary only', { exact: true }).waitFor();
  await button('miles').click();
  await page.getByRole('group', { name: 'Distribution of miles' }).waitFor();
  assert.equal(await button('Data preview').count(), 0);
});

test('adding a report version requires confirmation, checks visibility and rejects overlapping submissions', async () => {
  await page.evaluate((token) => localStorage.setItem('artifact_token', token), token);
  const slug = 'versioned-report.html';
  store.putVersion(store.userForToken(token).id, slug, Buffer.from('<h1>An earlier report</h1>'));
  await drop([['versioned.csv', 'place,value\nPacific,11\nInland,22']]);
  await button('Publish report').click();
  const popup = page.getByRole('dialog', { name: 'Publish report' });
  await button('Publish summary').click();
  await popup.getByText(/That report is public/).waitFor();
  await popup.getByLabel('Private', { exact: true }).uncheck();
  await button('Publish summary').click();
  const confirm = popup.getByRole('checkbox', { name: /Add version 2/ });
  await confirm.check();
  assert.equal(requests.filter((r) => r.method() === 'PUT').length, 0);
  await popup.getByLabel('Include raw data').check();
  assert.equal(await confirm.isVisible(), false);
  await button('Publish with rows').click();
  await confirm.check();
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  await page.route('**/api/artifacts/versioned-report.html?*', async (route) => {
    await held;
    await route.continue();
  });
  const writing = page.waitForRequest((r) => r.method() === 'PUT');
  await button('Publish with rows').click();
  const write = await writing;
  assert.equal(new URL(write.url()).searchParams.get('base'), '1');
  await popup.locator('form').dispatchEvent('submit');
  await page.keyboard.press('Escape');
  assert.ok(await popup.isVisible());
  assert.ok(await popup.getByLabel('Include raw data').isDisabled());
  release();
  await popup.getByText('Report published').waitFor();
  assert.equal(requests.filter((r) => r.method() === 'PUT').length, 1);
  assert.match(await reportSource(slug, 2), /Pacific/);
  assert.equal(await reportSource(slug, 1), '<h1>An earlier report</h1>');
});

test('private report publication checks the current invitation and keeps the share link with the owner', async () => {
  const slug = 'invited-report.html', owner = store.userForToken(token).id;
  const editor = store.createUser('invited-analyst');
  store.putVersion(owner, slug, Buffer.from('Original'), { visibility: 'private' });
  const original = store.describe(slug, owner, { summary: true });
  store.setCollaborator(owner, slug, 'invited-analyst', 'commenter');
  await page.evaluate((value) => localStorage.setItem('artifact_token', value), editor);
  await drop([['invited.csv', trips]]);
  await button('Publish report').click();
  const popup = page.getByRole('dialog', { name: 'Publish report' });
  assert.match(await popup.locator('.audience').textContent(), /collaborators/);
  const publish = button('Publish summary'), confirm = popup.getByLabel(/Add version 2/);
  await publish.click();
  await popup.getByText(/need editor access/).waitFor();
  assert.equal(requests.filter((r) => r.method() === 'PUT').length, 0);
  store.setCollaborator(owner, slug, 'invited-analyst', 'editor');
  await publish.click();
  await confirm.check();
  store.revokeCollaborator(owner, slug, 'invited-analyst');
  store.setCollaborator(owner, slug, 'invited-analyst', 'editor');
  await publish.click();
  await popup.getByText(/audience changed/).waitFor();
  assert.equal(store.find(slug).latest_version, 1);
  await publish.click();
  await confirm.check();
  await publish.click();
  const link = popup.getByRole('link', { name: 'Open report' });
  assert.equal(await link.getAttribute('href'), '/review/' + slug);
  assert.equal(store.describe(slug, owner).share_url, original.share_url);
  assert.equal(store.find(slug).latest_version, 2);
  await page.goto(base + '/review/' + slug);
  await page.frameLocator('#frame').getByText('Summary only', { exact: true }).waitFor();
  assert.ok(!(await page.content()).includes(original.share_url));
});

test('a stale destination cannot replace a newer version, even after confirmation', async () => {
  const slug = 'concurrent-report.html', id = store.userForToken(token).id;
  store.putVersion(id, slug, Buffer.from('Original'), { visibility: 'private' });
  await drop([['concurrent.csv', trips]]);
  await button('Publish report').click();
  const popup = page.getByRole('dialog', { name: 'Publish report' });
  await popup.getByLabel('Sign-in token').fill(token);
  await button('Publish summary').click();
  await popup.getByLabel(/Add version 2/).check();
  store.putVersion(id, slug, Buffer.from('Saved elsewhere'));
  await button('Publish summary').click();
  await popup.getByText(/is at v2 now/).waitFor();
  assert.equal(await reportSource(slug, 2), 'Saved elsewhere');
  await button('Publish summary').click();
  const confirm = popup.getByLabel(/Add version 3/);
  await confirm.waitFor();
  assert.equal(await confirm.isChecked(), false);
  assert.equal(requests.filter((r) => r.method() === 'PUT').length, 1);
});

test('a sign-in change during the destination check stops publication before any report bytes leave the browser', async () => {
  await page.evaluate((token) => localStorage.setItem('artifact_token', token), token);
  await drop([['switch.csv', trips]]);
  await button('Publish report').click();
  await page.getByLabel('Include raw data').check();
  await page.route('**/api/upload-plan*', async (route) => {
    await page.evaluate(() => localStorage.removeItem('artifact_token'));
    await route.continue();
  });
  await button('Publish with rows').click();
  await page.getByText(/Sign-in changed/).waitFor();
  assert.equal(requests.some((r) => r.method() === 'PUT'), false);
  assert.deepEqual(requests.find((r) => r.method() === 'POST').postDataJSON(),
    { files: [{ kind: 'page', path: 'switch-report.html' }] });
});

test('row previews support typed filters even under the script-only preview sandbox', async () => {
  await drop([['trips.csv', trips]]);
  await button('Publish report').click();
  await page.getByLabel('Include raw data').check();
  await button('Preview report').click();
  const frame = page.frameLocator('iframe[title="Report preview"]');
  await frame.getByRole('button', { name: 'Add filter' }).click();
  await frame.getByLabel('Filter by column').selectOption({ label: 'rides' });
  await frame.getByLabel('Minimum', { exact: true }).fill('5');
  await frame.getByRole('button', { name: 'Apply filter' }).click();
  await frame.getByText('2 of 7 rows').waitFor();
  assert.ok(requests.every((r) => r.method() === 'GET' && r.url().startsWith(base + '/_static/')));
});

test('a mixed drop keeps datasets outside the ordinary upload queue and recovers from a bad file', async () => {
  await drop([['broken.csv', 'title\n"open'], ['events.jsonl', '{"event":"Never send this"}\n{"event":"Read locally"}'], ['notes.md', '# A note']]);
  await analysis().getByText(/Unclosed quote/).waitFor();
  await analysis().getByLabel('Current dataset').selectOption({ label: 'events.jsonl' });
  await analysis().getByRole('heading', { name: 'events.jsonl' }).waitFor();
  await button('Data preview').click();
  await page.getByText('Never send this', { exact: true }).waitFor();
  await button('Close data explorer').click();
  const dialog = page.getByRole('dialog', { name: 'Upload' });
  const files = dialog.getByRole('list', { name: 'Files to upload' });
  assert.equal(await files.getByRole('listitem').count(), 1);
  assert.equal(await files.getByLabel('Name for notes.md').inputValue(), 'notes.md');
  await dialog.getByLabel('Sign-in token').fill(token);
  await dialog.getByRole('button', { name: 'Upload', exact: true }).click();
  await dialog.getByText(/Uploaded/).first().waitFor();
  const plans = requests.filter((r) => r.method() === 'POST');
  assert.ok(plans.length);
  for (const plan of plans) {
    assert.equal(new URL(plan.url()).pathname, '/api/upload-plan');
    assert.deepEqual(plan.postDataJSON(), { files: [{ kind: 'page', path: 'notes.md' }] });
  }
  const writes = requests.filter((r) => r.method() === 'PUT');
  assert.deepEqual(writes.map((r) => new URL(r.url()).pathname), ['/api/artifacts/notes.md']);
  assert.equal(await reportSource('notes.md'), '# A note');
});

test('the regular Upload picker opens a dataset locally, with publication disabled for an empty selection', async () => {
  await page.locator('#upload').click();
  await page.locator('.upload-dialog input[type="file"]:not([webkitdirectory])').setInputFiles({
    name: 'results.CSV', mimeType: 'text/csv', buffer: Buffer.from(trips),
  });
  await analysis().getByRole('heading', { name: 'results.CSV' }).waitFor();
  await button('Data preview').click();
  const query = page.getByLabel('Search rows');
  await query.fill('no such row');
  assert.equal(await button('Publish report').isEnabled(), false);
  await page.getByText('No matching rows', { exact: true }).waitFor();
  assert.equal(await button('Publish report').isEnabled(), false);
  await button('Show all rows').click();
  await page.getByText('7 rows', { exact: true }).waitFor();
  assert.equal(await button('Publish report').isEnabled(), true);
  await button('Close data explorer').click();
  assert.equal(await page.locator('dialog[open]').count(), 0);
  assert.ok(requests.every((r) => r.method() === 'GET'));
});

test('wide reports can find a column and keep the selected pair in the visible matrix block', async () => {
  const csv = Array.from({ length: 5 }, (_, row) => Array.from({ length: 35 }, (_, col) =>
    row ? row * (col + 1) : 'Feature ' + (col + 1)).join(',')).join('\n');
  await drop([['wide.csv', csv]]);
  await button('Columns').click();
  await page.getByLabel('Find a column').fill('Feature 35');
  await analysis().getByRole('button', { name: 'Feature 35 Integer', exact: true }).click();
  await analysis().getByRole('heading', { name: 'Feature 35' }).waitFor();
  await button('Relationships').click();
  await page.getByLabel('X axis').selectOption({ label: 'Feature 35' });
  await page.getByLabel('Y axis').selectOption({ label: 'Feature 19' });
  const active = analysis().getByRole('button', { name: /Feature 35 and Feature 19, r = 1.00/, pressed: true });
  await active.waitFor();
  assert.ok(await active.evaluate((cell) => {
    const rect = cell.getBoundingClientRect(), scroll = cell.closest('.scroll').getBoundingClientRect();
    return rect.left > scroll.left && rect.right < scroll.right + 1;
  }));
  await page.getByText('Pearson r = 1.00').waitFor();
});

test('overview distributions reveal calculated frequencies and update with a joined filter', async () => {
  await drop([['trips.csv', trips]]);
  const zone = analysis().getByRole('table', { name: 'Column profiles' }).getByRole('row', { name: /^zone/ });
  await zone.locator('.mini i').first().hover();
  await analysis().getByRole('tooltip').filter({ hasText: /West.*4 rows.*57.1%/ }).waitFor();
  await button('Add filter').click();
  await page.getByLabel('Filter by column').selectOption({ label: 'cost' });
  await page.getByLabel('Maximum', { exact: true }).fill('9');
  await page.getByLabel('Maximum', { exact: true }).press('Enter');
  await page.getByText('5 of 7 rows').waitFor();
  await zone.locator('.mini i').first().hover();
  await analysis().getByRole('tooltip').filter({ hasText: /West.*3 rows.*60%/ }).waitFor();
});

test('relationship counts can constrain two categories at once, then combine with a UTC date filter', async () => {
  await drop([['journeys.csv', 'zone,vehicle,when\nEast,Train,2026-06-01\nEast,Train,2026-06-02T20:30:12\nEast,Car,2026-06-02\nWest,Train,2026-06-02']]);
  await button('Relationships').click();
  await button('East and Train, 2 rows').click();
  await page.getByText('2 of 4 rows').waitFor();
  await button('Add filter').click();
  await page.getByLabel('Filter by column').selectOption({ label: 'when' });
  await page.getByLabel('From', { exact: true }).fill('2026-06-02');
  await page.getByLabel('Through', { exact: true }).fill('2026-06-02');
  await button('Apply filter').click();
  await page.getByText('1 of 4 rows').waitFor();
  await button('Data preview').click();
  await analysis().getByText('2026-06-02T20:30:12', { exact: true }).waitFor();
  assert.equal(await analysis().getByRole('table').locator('tbody tr').count(), 1);
});

test('the explorer passes accessibility checks on a phone, including dark charts and publication options', async () => {
  await page.setViewportSize({ width: 375, height: 812 });
  await button('Analyze data').click();
  await button('Try sample data').click();
  await analysis().getByRole('heading', { name: 'Bike trips.csv' }).waitFor();
  const audit = async () => {
    const result = await new AxeBuilder({ page }).include('.analysis-dialog')
      .withTags(['wcag2a', 'wcag2aa', 'wcag21aa']).analyze();
    assert.deepEqual(result.violations.map((v) => [v.id, v.nodes.map((n) => n.target)]), []);
  };
  await audit();
  await page.emulateMedia({ colorScheme: 'dark' });
  await button('Relationships').click();
  await analysis().getByRole('table', { name: 'Correlation matrix' }).waitFor();
  await audit();
  await button('Publish report').click();
  await page.getByLabel('Include raw data').check();
  await audit();
});

test('rare category levels are expandable and filter the whole report', async () => {
  const labels = Array.from({ length: 20 }, (_, i) => 'sector-' + i);
  await drop([['sectors.csv', ['sector', 'sector-3', ...labels].join('\n')]]);
  await button('sector').click();
  await page.getByText('8 more values', { exact: true }).click();
  await button('sector-19, 1 row').click();
  await analysis().getByText('1 of 21 rows').waitFor();
  await button('Data preview').click();
  await analysis().getByText('sector-19', { exact: true }).waitFor();
});

test('publish a correlation with inspectable evidence and no row labels or filter terms', async () => {
  await drop([['evidence.csv', 'Distance,Duration,City\n1,2,PRIVATE PLACE\n2,5,PRIVATE PLACE\n3,6,PRIVATE PLACE\n4,1,EXCLUDED']]);
  await button('Data preview').click();
  await page.getByLabel('Search rows').fill('PRIVATE');
  await page.getByText('3 of 4 rows').waitFor();
  await button('Relationships').click();
  await button('Publish report').click();
  const dialog = page.getByRole('dialog', { name: 'Publish report' });
  await dialog.getByLabel('Include finding as evidence').check();
  await dialog.getByText(/Distance × Duration · Pearson r/).waitFor();
  await dialog.getByLabel('Sign-in token').fill(token);
  await button('Publish summary').click();
  const link = dialog.getByRole('link', { name: 'Open report' });
  await link.waitFor();
  const html = await reportSource('evidence-report.html');
  assert.doesNotMatch(html, /PRIVATE|EXCLUDED/);
  const manifest = JSON.parse(html.split('id="show-work" type="application/json">')[1].split('</script>')[0]);
  assert.equal(manifest.claims[manifest.root].sampleSize, 3);
  assert.ok(manifest.claims[manifest.root].result > 0.95);
  await page.goto(base + await link.getAttribute('href'));
  await page.getByRole('button', { name: /Show your work for Distance/ }).click();
  await page.getByRole('dialog').getByText(/linear association/).waitFor();
});
