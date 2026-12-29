// A sheet in real browsers: typing, formulas across tabs, and changing cells together.
//   npm run test:browser
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import AxeBuilder from '@axe-core/playwright';
import { fromContent } from '../public/sheet-book.js';
import { readXlsx, writeXlsx } from '../public/sheet-xlsx.js';
import { typedContent, renderTyped } from '../src/types.js';
import { base, browser, errors, page, store, token } from './browser-fixture.js';

let n = 0;
const owner = () => store.userForToken(token).id;
const START = { title: 'Costs', sheets: [
  { name: 'Items', rows: [['Item', 'Price', 'Count', 'Total'], ['Pens', 2, 10, '=B2*C2'], ['Desks', 150, 3, '=B3*C3'], ['Lamps', 40, 5, '=B4*C4']] },
  { name: 'Rates', rows: [['Tax', 0.2]] },
] };
function make(content = START) {
  const slug = `sheet-${++n}.html`;
  store.putVersion(owner(), slug, renderTyped('sheet', content), { visibility: 'private' });
  return slug;
}
const people = {};
function invite(slug, name, role) {
  people[name] ??= store.createUser(name);
  store.setCollaborator(owner(), slug, name, role);
  return people[name];
}
/** The sheet as someone sees it: each person has a browser of their own. */
async function open(t, slug, as = token, view = page) {
  if (as !== token) {
    const other = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    t.after(() => other.close());
    view = await other.newPage(); view.setDefaultTimeout(8000);
    view.on('pageerror', (e) => errors.push(e.message));
  }
  await view.addInitScript((x) => { try { localStorage.setItem('artifact_token', x); } catch { /* a sandboxed preview */ } }, as);
  await view.goto(`${base}/pages/${slug}`);
  await view.locator('#sheet-layer .pane').first().waitFor();
  return view;
}
const settled = (view) => view.waitForFunction(() => document.getElementById('doc-status').textContent === 'Saved');
const where = (name) => { const [, c, r] = /^([A-Z])(\d+)$/.exec(name); return `.row[aria-rowindex="${Number(r) + 1}"] .cell[aria-colindex="${c.charCodeAt(0) - 63}"]`; };
const reads = (view, name, text) => view.waitForFunction(([q, want]) => (document.querySelector(q)?.textContent ?? '') === want, [where(name), text]).catch(async () => assert.equal(await view.evaluate((q) => document.querySelector(q)?.textContent ?? '', where(name)), text, name));
const go = async (view, name) => { await view.locator('#cell-name').fill(name); await view.locator('#cell-name').press('Enter'); };
const put = async (view, name, text) => { await go(view, name); await view.keyboard.type(text); await view.keyboard.press('Enter'); };
const has = (view, id, text) => view.waitForFunction(([i, want]) => document.getElementById(i).value === want, [id, text], { timeout: 3000 }).catch(async () => assert.equal(await view.locator(`#${id}`).inputValue(), text));
const formula = (view, text) => has(view, 'formula-input', text);
const tabs = (view) => view.locator('#tabs button').allTextContents();
const lines = async (view, name) => { await view.locator('#lines-menu > button').click(); await view.getByRole('menuitem', { name, exact: true }).click(); };
const center = async (view, name) => { await go(view, name); const b = await view.locator('.over.active').first().boundingBox(); return [b.x + b.width / 2, b.y + b.height / 2, b]; };

test('typing fills cells, formulas follow, and pointing at a cell on another tab writes its reference', async (t) => {
  const me = await open(t, make());
  await reads(me, 'D3', '450');
  await put(me, 'B2', '3'); await reads(me, 'D2', '30');
  await has(me, 'cell-name', 'B3');
  await go(me, 'A6'); await me.keyboard.type('Sum'); await me.keyboard.press('Tab');
  await me.keyboard.type('=su'); await me.locator('#names li').first().waitFor();
  await me.locator('#names li', { hasText: /^SUM$/ }).click();
  await me.waitForTimeout(50); // a frame, for the grid to be drawn again
  const { x, y } = await me.locator(where('D2')).boundingBox();
  await me.mouse.move(x + 20, y + 10); await me.mouse.down(); await me.mouse.move(x + 20, y + 60, { steps: 4 }); await me.mouse.up();
  assert.equal(await me.locator('#cell-input').inputValue(), '=SUM(D2:D4');
  await me.keyboard.type(')*(1+');
  await me.locator('#tabs').getByRole('tab', { name: 'Rates' }).click();
  await me.locator(where('B1')).click();
  await formula(me, '=SUM(D2:D4)*(1+Rates!B1');
  await me.keyboard.press('Enter');
  await reads(me, 'B6', '816');
  await go(me, 'B6'); await formula(me, '=SUM(D2:D4)*(1+Rates!B1)');
  // A change on the other tab comes back; so does its new name.
  await me.locator('#tabs').getByRole('tab', { name: 'Rates' }).click();
  await put(me, 'B1', '0.5');
  await me.locator('#tabs').getByRole('tab', { name: 'Rates' }).dblclick();
  await me.locator('dialog input').fill('Tax rates'); await me.keyboard.press('Enter');
  await me.locator('#tabs').getByRole('tab', { name: 'Items' }).click();
  await reads(me, 'B6', '1020');
  await go(me, 'B6'); await formula(me, "=SUM(D2:D4)*(1+'Tax rates'!B1)");
  // Pointing with the arrow keys.
  await go(me, 'E2'); await me.keyboard.type('='); await me.keyboard.press('ArrowLeft'); await me.keyboard.type('*2'); await me.keyboard.press('Enter');
  await reads(me, 'E2', '60');
  await put(me, 'E3', '=1/0'); await reads(me, 'E3', '#DIV/0!');
  await go(me, 'E3'); await me.locator('#why', { hasText: /zero/i }).waitFor();
  // Escape leaves the cell as it was.
  await go(me, 'E2'); await me.keyboard.type('oops'); await me.keyboard.press('Escape'); await reads(me, 'E2', '60');
});

test('formats, undo, copying, filling, sorting, and rows put in and taken out', async (t) => {
  const me = await open(t, make()), mod = 'ControlOrMeta';
  await go(me, 'B2:B4'); await me.locator('#number-format').selectOption('currency'); await reads(me, 'B3', '$150.00');
  await me.getByRole('button', { name: 'Fewer decimal places' }).click(); await reads(me, 'B3', '$150.0');
  await me.keyboard.press(`${mod}+b`);
  await me.waitForFunction((q) => document.querySelector(q)?.style.fontWeight === '600', where('B3'));
  assert.match(await me.locator('#summary').textContent(), /Sum \$192\.0 · Average \$64\.0 · Count 3/);
  for (let i = 0; i < 3; i++) await me.keyboard.press(`${mod}+z`);
  await reads(me, 'B3', '150');
  await me.keyboard.press(`${mod}+Shift+z`); await reads(me, 'B3', '$150.00');
  // A formula copied moves its references; one cut keeps them.
  await go(me, 'D2'); await me.keyboard.press(`${mod}+c`); await go(me, 'E3'); await me.keyboard.press(`${mod}+v`);
  await formula(me, '=C3*D3');
  await me.keyboard.press(`${mod}+x`); await go(me, 'F9'); await me.keyboard.press(`${mod}+v`); await formula(me, '=C3*D3');
  await reads(me, 'E3', '');
  // Two numbers dragged down go on counting.
  await put(me, 'G1', '5'); await put(me, 'G2', '10'); await go(me, 'G1:G2'); await me.waitForTimeout(50);
  const h = await me.locator('.handle').boundingBox();
  await me.mouse.move(h.x + 3, h.y + 3); await me.mouse.down(); await me.mouse.move(h.x, h.y + 55, { steps: 5 }); await me.mouse.up();
  await reads(me, 'G4', '20');
  // Sorting leaves the headings, and takes each row's formula along.
  await go(me, 'B2:B4'); await go(me, 'G1:G9'); await me.keyboard.press('Delete');
  await go(me, 'B2'); await lines(me, 'Sort by this column, Z to A');
  await reads(me, 'A2', 'Desks'); await reads(me, 'A4', 'Pens'); await reads(me, 'D2', '450'); await reads(me, 'A1', 'Item');
  await go(me, 'D4'); await formula(me, '=B4*C4');
  await put(me, 'A7', '=SUM(D2:D4)'); await go(me, 'A3'); await lines(me, 'Insert row above');
  await reads(me, 'A3', ''); await go(me, 'A8'); await formula(me, '=SUM(D2:D5)');
  await go(me, 'A3'); await lines(me, 'Delete selected rows'); await go(me, 'A7'); await formula(me, '=SUM(D2:D4)');
  await go(me, 'A2'); await lines(me, 'Delete selected rows'); await reads(me, 'A6', '220');
  await me.keyboard.press(`${mod}+z`); await reads(me, 'A7', '670');
  // Frozen rows stay while the rest scrolls.
  await go(me, 'A1'); await lines(me, 'Freeze rows down to here');
  await go(me, 'A150'); await me.locator('.pane.fr').getByText('Price').waitFor();
  await me.locator(where('A4')).waitFor({ state: 'detached' });
});

test('tabs are added, copied, moved and deleted, and CSV goes in and out', async (t) => {
  const me = await open(t, make());
  const menu = async (name) => { await me.locator('#tab-menu > button').click(); await me.locator('#tab-menu').getByRole('menuitem', { name }).click(); };
  await menu('Duplicate'); assert.deepEqual(await tabs(me), ['Items', 'Copy of Items', 'Rates']);
  await reads(me, 'D3', '450');
  await menu('Move left'); assert.deepEqual(await tabs(me), ['Copy of Items', 'Items', 'Rates']);
  await menu('Delete'); assert.deepEqual(await tabs(me), ['Items', 'Rates']);
  await me.locator('#add-tab').click(); assert.deepEqual(await tabs(me), ['Items', 'Rates', 'Sheet3']);
  await menu('Rename'); await me.keyboard.type('Costs');
  // Enter that ends composing, in Japanese say, leaves the form open; the next one takes it.
  await me.evaluate(() => document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true, cancelable: true })));
  assert.equal(await me.locator('dialog[open]').count(), 1);
  await me.keyboard.press('Enter'); await me.locator('#tabs').getByRole('tab', { name: 'Costs', selected: true }).waitFor();
  const act = async (name) => { await me.locator('#page-menu-btn').click(); await me.getByRole('menuitem', { name }).click(); };
  await me.locator('#csv-file').setInputFiles({ name: 'sales.csv', mimeType: 'text/csv', buffer: Buffer.from('Region,Amount,Day\r\n"North, east",1200,2027-03-01\r\nSouth,=1+1,\r\n00123,"say ""hi""",\r\n') });
  await me.locator('#tabs').getByRole('tab', { name: 'sales', selected: true }).waitFor();
  await reads(me, 'A2', 'North, east'); await reads(me, 'B2', '1200'); await reads(me, 'A4', '00123');
  const down = me.waitForEvent('download'); await act('Download this tab as CSV');
  const file = await down; assert.match(file.suggestedFilename(), /sales\.csv$/);
  assert.match(readFileSync(await file.path(), 'utf8'), /^\uFEFF?Region,Amount,Day\r\n"North, east",1200,/);
  await me.keyboard.press('ControlOrMeta+f'); await me.locator('#find-text').fill('lamps'); await me.keyboard.press('Enter');
  await me.locator('#tabs').getByRole('tab', { name: 'Items', selected: true }).waitFor();
  await has(me, 'cell-name', 'A4');
  await me.keyboard.press('Escape');
  await settled(me);
});

test('a chart is added from the selected cells, changed, moved, sized and deleted, and others see it', async (t) => {
  const slug = make(), jo = await open(t, slug, invite(slug, 'jo-s', 'editor')), kim = await open(t, slug, invite(slug, 'kim-s', 'viewer')), me = await open(t, slug);
  await go(me, 'A1:B4'); await me.locator('[data-run="chart"]').click();
  const chart = me.locator('.sheet-chart'), theirs = jo.locator('.sheet-chart'), field = (name) => me.locator(`#chart-panel [name="${name}"]`);
  await chart.waitFor(); await field('title').fill('Prices'); await me.keyboard.press('Enter');
  await theirs.getByText('Prices', { exact: true }).waitFor(); await kim.locator('.sheet-chart').waitFor();
  await field('type').selectOption('bar'); await field('range').fill('nonsense'); await field('range').press('Enter');
  await me.locator('#chart-problem', { hasText: 'Write cells as' }).waitFor();
  await field('range').fill('A1:A4,C1:C4'); await field('range').press('Enter');
  await theirs.locator('text', { hasText: '10' }).first().waitFor();
  await go(me, 'A1:C3'); await chart.dblclick({ position: { x: 60, y: 20 } }); await me.locator('[data-chart-run="selection"]').click();
  await me.waitForFunction(() => document.querySelector('#chart-panel [name="range"]').value === 'A1:C3');
  await me.locator('[data-chart-run="close"]').click();
  const box = await chart.boundingBox(), drag = async (x, y, dx, dy) => { await me.mouse.move(x, y); await me.mouse.down(); await me.mouse.move(x + dx, y + dy, { steps: 5 }); await me.mouse.up(); };
  await drag(box.x + 60, box.y + 15, 5, 75); await me.waitForFunction((y) => document.querySelector('.sheet-chart').getBoundingClientRect().y > y + 60, box.y);
  // Dropped, the chart goes to the nearest cell's corner in the next frame; its corner is only where it will stay after that.
  await me.waitForFunction(() => !document.querySelector('.sheet-chart.moving'));
  const moved = await chart.boundingBox();
  await drag(moved.x + moved.width - 5, moved.y + moved.height - 5, -100, -50);
  await jo.waitForFunction((w) => Math.abs(document.querySelector('.sheet-chart').getBoundingClientRect().width - w) < 5, moved.width - 100);
  await chart.focus(); await me.keyboard.press('Shift+ArrowRight'); await jo.waitForFunction((w) => document.querySelector('.sheet-chart').getBoundingClientRect().width > w, moved.width - 90);
  await put(jo, 'B2', '900'); await me.locator('.sheet-chart text', { hasText: /1,?000/ }).waitFor();
  await kim.locator('.sheet-chart').click(); assert.equal(await kim.locator('#chart-panel').isVisible(), false);
  await chart.focus(); await me.keyboard.press('Delete'); await theirs.waitFor({ state: 'detached' });
  await me.keyboard.press('ControlOrMeta+z'); await theirs.waitFor();
  await settled(me);
});

test('an Excel file comes in as tabs and goes out with its formulas and charts', async (t) => {
  const buffer = Buffer.from(await writeXlsx(fromContent({ title: 'x', sheets: [
    { name: 'Items', rows: [['Item', 'Cost'], ['Rent', 100], ['Food', '=B2*2']], charts: [{ type: 'pie', range: 'A1:B3', title: 'Split', at: 'D2' }] },
    { name: 'Sum', cells: { A1: '=SUM(Items!B2:B3)' } }] })));
  const me = await open(t, make()), give = (name, bytes) => me.locator('#csv-file').setInputFiles({ name, mimeType: 'application/octet-stream', buffer: bytes });
  await give('costs.xlsx', buffer);
  await me.locator('#tabs').getByRole('tab', { name: 'Items 2', selected: true }).waitFor();
  assert.deepEqual(await tabs(me), ['Items', 'Items 2', 'Sum', 'Rates']);
  await reads(me, 'B3', '200'); await me.locator('.sheet-chart').getByText('Split', { exact: true }).waitFor();
  await me.locator('#tabs').getByRole('tab', { name: 'Sum' }).click(); await reads(me, 'A1', '300'); await go(me, 'A1'); await formula(me, "=SUM('Items 2'!B2:B3)");
  await settled(me);
  await me.locator('#page-menu-btn').click(); const down = me.waitForEvent('download'); await me.getByRole('menuitem', { name: 'Download as Excel' }).click();
  const file = await down; assert.equal(file.suggestedFilename(), 'Costs.xlsx');
  const { sheets } = await readXlsx(readFileSync(await file.path()));
  assert.deepEqual([sheets.map((s) => s.name), sheets[2].cells.A1, sheets[1].charts[0].title], [['Items', 'Items 2', 'Sum', 'Rates'], "=SUM('Items 2'!B2:B3)", 'Split']);
  await give('old.xls', Buffer.from([0xd0, 0xcf, 0x11, 0xe0])); await me.getByText(/older \.xls file/).waitFor();
  assert.equal((await tabs(me)).length, 4);
  await me.keyboard.press('ControlOrMeta+z'); await me.waitForFunction(() => document.querySelectorAll('#tabs button').length === 2);
  // Into an empty sheet, the file's tabs are the sheet.
  const blank = await open(t, make({ title: 'New', sheets: [{ name: 'Sum' }] }));
  await blank.locator('#sheet-main').evaluate((el, b64) => {
    const data = new DataTransfer(); data.items.add(new File([Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))], 'costs.xlsx'));
    for (const type of ['dragover', 'drop']) el.dispatchEvent(new DragEvent(type, { dataTransfer: data, bubbles: true, cancelable: true }));
  }, buffer.toString('base64'));
  await blank.locator('#tabs').getByRole('tab', { name: 'Items', selected: true }).waitFor(); assert.deepEqual(await tabs(blank), ['Items', 'Sum']);
  await settled(blank);
});

test('two people change one sheet at once; a viewer watches; an agent joins in', async (t) => {
  const slug = make(), jo = await open(t, slug, invite(slug, 'jo-s', 'editor')), kim = await open(t, slug, invite(slug, 'kim-s', 'viewer')), me = await open(t, slug);
  await me.locator('#who [aria-label="jo-s"]').waitFor();
  await go(jo, 'C3'); await me.locator('.over.peer', { hasText: 'jo-s' }).waitFor();
  // jo is halfway through a cell when a row goes in above it.
  await jo.keyboard.type('7');
  await go(me, 'A2'); await lines(me, 'Insert row above'); await reads(jo, 'A4', 'Desks');
  await jo.keyboard.press('Enter');
  for (const who of [me, jo, kim]) await reads(who, 'D4', '1050');
  await Promise.all([put(me, 'F1', 'mine'), put(jo, 'F2', 'theirs')]);
  for (const who of [me, jo, kim]) { await reads(who, 'F1', 'mine'); await reads(who, 'F2', 'theirs'); }
  // Undo takes back only one's own.
  await me.keyboard.press('ControlOrMeta+z'); await reads(jo, 'F1', ''); await reads(jo, 'F2', 'theirs');
  // kim can read and copy, not type.
  assert.equal(await kim.locator('#doc-tools').isVisible(), false); assert.equal(await kim.locator('#doc-status').textContent(), 'View only');
  await go(kim, 'A1'); await kim.keyboard.type('x'); assert.equal(await kim.locator('#cell-input').isVisible(), false);
  const r = await fetch(`${base}/api/artifacts/${slug}/cells`, { method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: JSON.stringify({ sheet: 'Items', cells: { F5: '=SUM(D3:D5)' }, formats: { F5: { bold: true } } }) });
  assert.equal(r.status, 200);
  for (const who of [me, jo, kim]) await reads(who, 'F5', '1270');
  await me.keyboard.press('ControlOrMeta+s'); await me.getByText('Saved as v2').waitFor();
  const { content } = typedContent(store.readVersion(store.find(slug)).source);
  assert.equal(JSON.stringify(content).includes('=SUM(D3:D5)'), true);
});

test('what is typed while the connection is down is sent when it comes back', async (t) => {
  const slug = make(), jo = await open(t, slug, invite(slug, 'jo-s', 'editor')), me = await open(t, slug);
  await jo.context().setOffline(true);
  await jo.evaluate(() => { for (const s of window.__sockets ?? []) s.close(); });
  await put(jo, 'F3', 'kept'); await put(me, 'F4', 'other');
  await jo.context().setOffline(false);
  await reads(me, 'F3', 'kept'); await reads(jo, 'F4', 'other');
});

test('New sheet makes one, and it reads as a page without its editor', async (t) => {
  await page.addInitScript((x) => { try { localStorage.setItem('artifact_token', x); } catch { /* a sandboxed preview */ } }, token);
  await page.goto(`${base}/`);
  await page.locator('#new-page').click(); await page.getByRole('radio', { name: 'Sheet' }).check();
  await page.getByRole('textbox', { name: 'Title' }).fill('Hiring plan'); await page.keyboard.press('Enter');
  await page.waitForURL(/sheet=1|\/pages\//);
  await page.locator('#sheet-layer .pane').first().waitFor();
  assert.match(await page.title(), /Hiring plan/);
  await page.locator('#sheet-layer').focus(); await page.keyboard.type('Role'); await page.keyboard.press('Tab'); await page.keyboard.type('=2*21'); await page.keyboard.press('Enter');
  await reads(page, 'B1', '42');
  await page.keyboard.press('ControlOrMeta+s'); await page.getByText(/Saved as v/).waitFor();
  const slug = await page.evaluate(() => document.body.dataset.slug);
  const other = await browser.newContext({ javaScriptEnabled: false }); t.after(() => other.close());
  const html = store.readVersion(store.find(slug)).source.toString(), view = await other.newPage();
  await view.setContent(html);
  assert.equal(await view.locator('td', { hasText: '42' }).count(), 1);
});

test('the editor has no accessibility faults, light, dark or on a phone', async (t) => {
  const me = await open(t, make());
  await go(me, 'A1:B4'); await me.locator('[data-run="chart"]').click(); await me.locator('.sheet-chart').waitFor();
  for (const [scheme, size] of [['light', { width: 1280, height: 800 }], ['dark', { width: 1280, height: 800 }], ['light', { width: 390, height: 780 }]]) {
    await me.emulateMedia({ colorScheme: scheme }); await me.setViewportSize(size);
    const { violations } = await new AxeBuilder({ page: me }).analyze();
    assert.deepEqual(violations.map((v) => [v.id, v.nodes.map((x) => `${x.target} ${x.failureSummary}`)]), [], `${scheme} ${size.width}`);
    assert.equal(await me.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, 'nothing runs off the side');
  }
});
