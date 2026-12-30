// Page isolation, editing, collaboration and version review in Chromium.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import AxeBuilder from '@axe-core/playwright';
import { base, browser, context, deferReads, isolatedSite, page, server, store, token } from './browser-fixture.js';

test('HTML, Markdown and notebook scripts cannot read sign-in storage or parent chrome', async () => {
  await page.goto(base + '/docs');
  await page.evaluate((t) => localStorage.setItem('artifact_token', t), token);
  await page.goto(base + '/pages/hostile.html?frame=1');
  const child = page.frameLocator('.page-frame');
  await child.locator('p').waitFor();
  const frame = page.frames().find((f) => f.url().includes('embed=1'));
  assert.deepEqual(await frame.evaluate(() => window.probe), { storage: 'SecurityError', parent: 'SecurityError' });
  assert.equal(await page.evaluate(() => !!window.pwned), false);
  for (const slug of ['hostile.md', 'hostile.ipynb']) {
    await page.goto(base + '/pages/' + slug);
    assert.deepEqual(await page.evaluate(() => ({ blocked: window.blocked, leaked: window.leaked ?? null })), { blocked: 'SecurityError', leaked: null });
  }
});

test('anonymous and private reviews render, and generated frame links navigate the tab', async () => {
  await page.goto(base + '/review/alpha.md');
  await page.frameLocator('#frame').getByRole('heading', { name: 'Alpha', exact: true }).waitFor();
  await page.frameLocator('#frame').getByRole('navigation', { name: 'Site' }).getByRole('link', { name: 'Docs', exact: true }).click();
  await page.waitForURL(base + '/docs');
  await page.evaluate((t) => localStorage.setItem('artifact_token', t), token);
  await page.goto(base + '/review/private.md');
  await page.frameLocator('#frame').getByText('Private content', { exact: true }).waitFor();
  await page.goto(base + '/pages/links.html?frame=1');
  await page.frameLocator('.page-frame').locator('#local').click();
  await page.waitForURL(base + '/pages/beta.md');
  assert.equal(await page.locator('h1.article-title').textContent(), 'Beta');
});

test('a page opened from outside the site is on its own under the page bar; opened from the site, it gets the frame', async () => {
  await page.goto(base + '/pages/links.html'); // typed, bookmarked or shared
  await page.frameLocator('.page-frame').locator('#local').waitFor();
  assert.equal(await page.locator('header.page-bar').count(), 1);
  assert.equal(await page.locator('#left-sidebar').count(), 0);
  await page.goto(base + '/pages/links.html?raw=1'); // the page with nothing of the site's
  await page.locator('#local').waitFor();
  assert.equal(await page.locator('.page-frame, .page-bar').count(), 0);
  await page.goto(base + '/');
  await page.locator('#left-sidebar').getByRole('link', { name: 'Links', exact: true }).first().click();
  await page.waitForURL(base + '/pages/links.html');
  await page.frameLocator('.page-frame').locator('#local').waitFor();
  assert.equal(await page.locator('#left-sidebar').count(), 1);
  await page.reload(); // a reload keeps the frame
  await page.frameLocator('.page-frame').locator('#local').waitFor();
  assert.equal(await page.locator('#left-sidebar').count(), 1);
  await page.goto(base + '/'); // a card on the home page opens the page on its own
  await page.locator('article.card .head a', { hasText: 'Links' }).first().click();
  await page.waitForURL(base + '/pages/links.html?bar=1');
  await page.frameLocator('.page-frame').locator('#local').waitFor();
  assert.equal(await page.locator('header.page-bar').count(), 1);
  // A link the page follows takes the tab, as in the frame.
  await page.frameLocator('.page-frame').locator('#local').click();
  await page.waitForURL(base + '/pages/beta.md');
});

test('a publish between wrapper and frame requests cannot change the revision being discussed', async () => {
  const owner = store.userForToken(token).id;
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  for (const mode of ['bar', 'frame']) {
    const name = `race-${mode}.html`;
    const put = (body) => store.putVersion(owner, name, Buffer.from(`<title>Race</title><p>${body}</p>`));
    put('first');
    await page.route((url) => url.pathname === '/pages/' + name && url.searchParams.has('embed'), async (route) => {
      put('second');
      await route.continue();
    }, { times: 1 });
    await page.goto(`${base}/pages/${name}?${mode}=1&region=one&region=two#slide`);
    const frame = page.frameLocator('.page-frame');
    await frame.getByText('first', { exact: true }).waitFor();
    const url = new URL(await frame.locator('body').evaluate(() => location.href));
    assert.deepEqual(url.searchParams.getAll('region'), ['one', 'two']);
    assert.equal(url.hash, '#slide');
    assert.equal(url.searchParams.get('v'), '1');
    assert.equal(store.find(name).latest_version, 2);
    if (mode === 'bar') {
      await page.goto(`${base}/pages/${name}?bar=1&v=2`);
      await page.locator('#page-menu-btn').click();
      await page.getByRole('menuitem', { name: 'Copy link' }).click();
      await page.locator('.page-bar-status', { hasText: 'Link copied' }).waitFor();
      assert.equal(await page.evaluate(() => navigator.clipboard.readText()), `${base}/pages/${name}?v=2`);
    } else assert.equal(await page.getByRole('link', { name: 'comments', exact: true }).getAttribute('href'), `/review/${name}?v=1`);
  }
});

test('the page bar: a guest reads, an admin owner features, comments, duplicates and trashes; the page reaches none of it', async () => {
  const put = (name, body) => store.putVersion(store.userForToken(token).id, name, Buffer.from(body));
  put('barred.html', '<title>Barred</title><h1>Barred</h1><p style="height:200vh">tall</p>');
  put('barred.html', '<title>Barred</title><h1>Barred two</h1><p style="height:200vh">tall</p>');
  const menu = page.getByRole('menu'), button = page.locator('#page-menu-btn');
  const items = async () => (await menu.getByRole('menuitem').allTextContents()).map((t) => t.trim());
  await page.goto(base + '/pages/barred.html');
  await page.frameLocator('.page-frame').getByRole('heading', { name: 'Barred two' }).waitFor();
  assert.equal(await button.textContent(), 'Barred');
  assert.match(await page.locator('.page-bar-by').textContent(), /^by browser-owner$/);
  // The page has the window under the bar and scrolls itself; the tab doesn't.
  assert.equal(await page.evaluate(() => document.documentElement.scrollHeight <= innerHeight), true);
  await button.click();
  assert.deepEqual(await items(), ['Copy link', 'Remix', 'Download', 'Open in site', 'Page alone', 'History', 'Activity', 'Compare visually', 'How it was made', 'Make it my own']); // a guest's
  assert.match(await menu.locator('.meta').textContent(), /^Edited (just now|\d+ min ago) · v2$/);
  await page.keyboard.press('Escape');
  assert.equal(await menu.isHidden(), true);
  assert.equal(await button.evaluate((el) => document.activeElement === el), true);
  if (process.env.BAR_SHOTS) await page.screenshot({ path: join(process.env.BAR_SHOTS, 'bar-guest.png') });

  // Signed in as the owner.
  await page.locator('#page-comments-btn').click();
  await page.locator('#signin summary').click();
  await page.locator('#tok').fill(token);
  await page.locator('#save').click();
  await page.locator('#who', { hasText: 'Signed in as browser-owner' }).waitFor();
  await page.locator('#body').fill('Tighten the intro');
  await page.locator('#new button:not([type])').click();
  await page.locator('#list .c', { hasText: 'Tighten the intro' }).waitFor();
  assert.equal(await page.locator('#page-comments-btn span').textContent(), 'Comments (1)');
  assert.equal(store.comments('barred.html', null, 2).length, 1);
  await button.click();
  await menu.getByRole('menuitem', { name: 'Feature' }).waitFor();
  assert.deepEqual(await items(), ['Copy link', 'Remix', 'Limited links…', 'Download', 'Open in site', 'Page alone', 'History', 'Activity', 'Compare visually', 'How it was made', 'Make it my own', 'Pin for me', 'Feature', 'Maintenance…', 'Rename or move…', 'Duplicate…', 'Move to trash']);
  if (process.env.BAR_SHOTS) await page.screenshot({ path: join(process.env.BAR_SHOTS, 'bar-owner.png') });
  await new AxeBuilder({ page }).include('header.page-bar').include('#page-comments').analyze().then((r) => assert.deepEqual(r.violations.map((v) => v.id), []));
  await menu.getByRole('menuitem', { name: 'Feature' }).click();
  await page.locator('.page-bar-status', { hasText: 'Featured on the home page' }).waitFor();
  assert.equal(store.describe('barred.html', null).pinned, true);
  await button.click();
  await menu.getByRole('menuitem', { name: 'Stop featuring' }).waitFor();
  await page.keyboard.press('Escape');

  // An old version says so, and its comments are that version's.
  await page.goto(base + '/pages/barred.html?v=1');
  await page.frameLocator('.page-frame').getByRole('heading', { name: 'Barred', exact: true }).waitFor();
  assert.equal(await page.locator('.page-bar-old').textContent(), 'v1 of 2 · see current');
  await page.locator('#list', { hasText: 'No comments on this version yet.' }).waitFor(); // the panel stays open for the visit

  // Duplicate: a copy of one's own, private, which the tab moves to.
  await page.goto(base + '/pages/barred.html');
  page.once('dialog', (d) => d.accept('copies/barred-mine.html'));
  await button.click();
  await menu.getByRole('menuitem', { name: 'Duplicate…' }).click();
  await page.waitForURL(base + '/v/**');
  await page.getByRole('heading', { name: 'Barred two' }).waitFor();
  assert.equal(store.find('copies/barred-mine.html').visibility, 'private');

  // Trash, from the page it's on.
  await page.goto(base + '/pages/barred.html');
  page.once('dialog', (d) => d.accept());
  await button.click();
  await menu.getByRole('menuitem', { name: 'Move to trash' }).click();
  await page.waitForURL(base + '/account/trash');
  assert.equal(store.find('barred.html').state, 'trashed');
  await page.locator('#trash-notice', { hasText: 'Moved “Barred” to Trash.' }).waitFor();
  await page.reload();
  await page.getByRole('button', { name: 'Undo barred.html' }).click();
  await page.locator('#trash-notice', { hasText: 'Restored “Barred”.' }).waitFor();
  assert.equal(store.find('barred.html').state, 'active');
  assert.equal(store.comments('barred.html', null, 2)[0].body, 'Tighten the intro');

  // Under the bar, as in the frame, a page can't read the saved token or the bar, or send the tab anywhere by itself.
  await page.goto(base + '/pages/hostile.html');
  await page.frameLocator('.page-frame').locator('p').waitFor();
  const frame = page.frames().find((f) => f.url().includes('embed=bar'));
  assert.deepEqual(await frame.evaluate(() => window.probe), { storage: 'SecurityError', parent: 'SecurityError' });
  await page.goto(base + '/pages/no-gesture.html');
  await page.waitForTimeout(250);
  assert.equal(page.url(), base + '/pages/no-gesture.html');
});

test('page types: a deck moves by keys and buttons under the page bar; a dashboard draws its charts and tables', async () => {
  const { renderTyped, types } = await import('../src/types.js');
  const owner = store.userForToken(token).id;
  for (const t of types()) store.putVersion(owner, `typed-${t.name}.html`, renderTyped(t.name, t.example));
  await page.goto(base + '/pages/typed-slides.html?region=west&region=east#3');
  const slide = page.frameLocator('.page-frame');
  await slide.locator('#count', { hasText: '3 / 8' }).waitFor();
  assert.deepEqual(await slide.locator('body').evaluate(() => new URLSearchParams(location.search).getAll('region')), ['west', 'east']);
  await page.goto(base + '/pages/typed-slides.html');
  assert.equal(await page.locator('#page-menu-btn').textContent(), 'Churn model v3'); // the content's title is the page's
  const deck = page.frameLocator('.page-frame');
  await deck.getByRole('heading', { level: 1, name: 'Churn model v3' }).waitFor();
  assert.equal(await deck.locator('#count').textContent(), '1 / 8');
  assert.equal(await deck.locator('.slide.on').count(), 1);
  await deck.locator('#next').click();
  await deck.getByRole('heading', { name: 'v2 misses the customers who leave quietly' }).waitFor();
  await deck.locator('body').press('ArrowRight');
  assert.equal(await deck.locator('#count').textContent(), '3 / 8');
  await deck.locator('body').press('n');
  assert.match(await deck.locator('#notes').textContent(), /^Precision held at 0\.62/);
  await deck.locator('body').press('End');
  assert.equal(await deck.locator('#next').isDisabled(), true);
  // The slide is scaled to fit the frame, whatever the window.
  const fits = await deck.locator('.slide.on').evaluate((el) => { const r = el.getBoundingClientRect(); return r.left >= 0 && r.top >= 0 && r.right <= innerWidth && r.bottom <= innerHeight; });
  assert.equal(fits, true);
  if (process.env.BAR_SHOTS) await page.screenshot({ path: join(process.env.BAR_SHOTS, 'typed-slides.png') });

  await page.goto(base + '/pages/typed-dashboard.html?raw=1');
  await page.getByRole('heading', { level: 1, name: 'Signups, week 47' }).waitFor();
  assert.equal(await page.locator('.tile').count(), 4);
  assert.equal(await page.locator('svg.chart').count(), 2);
  assert.equal(await page.locator('svg.chart').first().locator('path').count(), 8); // a bar a week
  await page.locator('svg.chart .mark').nth(7).hover();
  assert.equal(await page.locator('.tip').textContent(), 'W47\n4,812 signups');
  await page.getByRole('button', { name: 'Signups', exact: true }).click(); // sort the table: numbers start largest first
  assert.equal(await page.locator('section.panel tbody tr').first().locator('td').first().textContent(), 'North America');
  await page.getByRole('button', { name: 'Signups', exact: true }).click();
  assert.equal(await page.locator('section.panel tbody tr').first().locator('td').first().textContent(), 'Latin America');
  for (const scheme of ['light', 'dark']) {
    await page.emulateMedia({ colorScheme: scheme });
    await new AxeBuilder({ page }).analyze().then((r) => assert.deepEqual(r.violations.map((v) => v.id), [], scheme));
  }
  await page.emulateMedia({ colorScheme: 'light' });
  await page.goto(base + '/pages/typed-slides.html?raw=1');
  await new AxeBuilder({ page }).analyze().then((r) => assert.deepEqual(r.violations.map((v) => v.id), []));
});

test('a trace: an opened call fetches its whole output from beside the page, a sub-agent opens in place, bare links stay links', async () => {
  const { renderTyped } = await import('../src/types.js');
  const { typedFiles } = await import('../src/bundle.js');
  const { packTrace } = await import('../src/trace.js');
  const owner = store.userForToken(token).id;
  const long = Array.from({ length: 400 }, (_, i) => `line ${i}`).join('\n');
  const { content, files } = packTrace({
    title: 'A session', session: { agent: 'Claude Code', model: 'claude-opus-5-5' }, totals: { tool_calls: 2, turns: 1 },
    events: [
      { kind: 'user', time: '2026-12-01T16:00:00Z', text: 'Read the docs at https://example.com/docs please' },
      { kind: 'tool', time: '2026-12-01T16:00:01Z', name: 'Bash', summary: 'Print the log', input: 'cat log', format: 'shell', result: long },
      { kind: 'tool', time: '2026-12-01T16:00:02Z', name: 'Edit', summary: 'a.js', format: 'patch', input: '--- a.js\n+++ a.js\n@@ -10,2 +10,2 @@\n keep\n-old\n+new', result: 'ok' },
      { kind: 'tool', time: '2026-12-01T16:00:03Z', name: 'Agent', summary: 'Check', input: 'Check it', format: 'markdown', result: 'Fine.',
        agent: { type: 'reviewer', events: [{ kind: 'user', text: 'Check it' }, { kind: 'assistant', text: 'Fine.' }] } },
      { kind: 'system', time: '2026-12-01T16:00:04Z', name: 'Compaction', text: 'The context was compacted.' },
      { kind: 'assistant', time: '2026-12-01T16:00:05Z', text: 'Done: see https://example.com/report' },
    ],
  }, { preview: 200 });
  assert.ok(files.some((f) => f.path.startsWith('details/')));
  const doc = renderTyped('trace', content);
  store.putVersion(owner, 'trace.html', doc, { bundle: typedFiles(files, doc) });
  await page.goto(base + '/pages/trace.html');
  const t = page.frameLocator('.page-frame');
  await t.getByRole('heading', { level: 1, name: 'A session' }).waitFor();
  assert.equal(await t.locator('a[href="https://example.com/report"]').textContent(), 'https://example.com/report'); // a reply's bare link
  await t.locator('details.tool summary', { hasText: 'Print the log' }).click();
  await t.locator('.tbody pre', { hasText: 'line 399' }).waitFor(); // the whole of it, fetched
  await t.locator('details.tool summary', { hasText: 'a.js' }).click();
  await t.locator('pre.patch').waitFor();
  assert.deepEqual(await t.locator('pre.patch span.del').first().locator('.ln').allTextContents(), ['11', '']);
  await t.locator('details.tool summary', { hasText: 'reviewer' }).click();
  await t.getByRole('button', { name: 'Open its trace (2 events)' }).click();
  await t.locator('.subtrace .assistant', { hasText: 'Fine.' }).waitFor();
  assert.equal(await t.locator('.sys').isVisible(), false); // system events wait behind their switch
  await t.getByLabel('System').check();
  assert.equal(await t.locator('.sys', { hasText: 'compacted' }).isVisible(), true);
  await page.goto(base + '/pages/trace.html?raw=1');
  await page.getByLabel('System').check();
  await page.locator('details.tool summary', { hasText: 'Print the log' }).click();
  await page.locator('.tbody pre', { hasText: 'line 399' }).waitFor();
  await page.getByRole('heading', { level: 1, name: 'A session' }).waitFor();
  for (const scheme of ['light', 'dark']) {
    await page.emulateMedia({ colorScheme: scheme });
    await new AxeBuilder({ page }).analyze().then((r) => assert.deepEqual(r.violations.map((v) => v.id), [], scheme));
  }
});

test('page data: a page under the bar or in the frame keeps what readers do; alone, it says it cannot', async () => {
  const owner = store.userForToken(token).id;
  const voter = store.createUser('voter');
  store.putVersion(owner, 'poll.html', Buffer.from(`<!doctype html><title>Lunch poll</title><meta name="html-server-data" content="">
<p id="who"></p><p id="state">loading</p><button id="pizza">Pizza</button><button id="sushi">Sushi</button><ul id="votes"></ul><label><input type="checkbox" id="seen"> Seen</label>
<script>
const D = window.htmlServer.data, $ = (id) => document.getElementById(id);
async function draw() {
  const votes = await D.get('vote', { scope: 'each' });
  $('votes').replaceChildren(...votes.map((v) => Object.assign(document.createElement('li'), { textContent: (v.by || 'guest') + ': ' + v.value + (v.mine ? ' (you)' : '') })));
  $('seen').checked = (await D.get('seen'))?.value === true;
  $('state').textContent = 'ready';
}
for (const id of ['pizza', 'sushi']) $(id).onclick = () => D.set('vote', id, { scope: 'each' }).then(draw, (e) => { $('state').textContent = e.message; });
$('seen').onchange = () => D.set('seen', $('seen').checked);
if (!D.available) $('state').textContent = 'unavailable';
else { window.htmlServer.viewer().then((v) => { $('who').textContent = v ? v.name : 'guest'; }); draw(); }
window.probe = () => D.get('seen', { scope: 'mine', slug: 'private.md' });
</script>`));
  // A guest: their own values are kept by this browser; voting takes signing in.
  await page.goto(base + '/pages/poll.html');
  const poll = page.frameLocator('.page-frame');
  await poll.locator('#state', { hasText: 'ready' }).waitFor();
  assert.equal(await poll.locator('#who').textContent(), 'guest');
  await poll.locator('#seen').check();
  await poll.locator('#pizza').click();
  await poll.locator('#state', { hasText: 'sign in to write this' }).waitFor();
  await page.reload();
  await poll.locator('#state', { hasText: 'ready' }).waitFor();
  assert.equal(await poll.locator('#seen').isChecked(), true);

  // Signed in: a vote of one's own, shown to everyone with whose it is.
  await page.evaluate((t) => localStorage.setItem('artifact_token', t), voter);
  await page.reload();
  await poll.locator('#who', { hasText: 'voter' }).waitFor();
  assert.equal(await poll.locator('#seen').isChecked(), false); // the guest's mark was the guest's
  await poll.locator('#sushi').click();
  await poll.locator('#votes li', { hasText: 'voter: sushi (you)' }).waitFor();
  store.setPageData('poll.html', owner, 'each', 'vote', 'pizza');
  await page.goto(base + '/pages/poll.html?frame=1'); // the same in the site's frame
  await page.frameLocator('.page-frame').locator('#votes li', { hasText: 'browser-owner: pizza' }).waitFor();
  assert.equal(await page.frameLocator('.page-frame').locator('#votes li').count(), 2);

  // The page never names the page it asks about: the bridge answers for its own frame's page only,
  // and only that frame can ask. It still can't read the token.
  const frame = page.frames().find((f) => f.url().includes('embed=1'));
  assert.equal(await frame.evaluate(() => window.probe()), null);
  assert.equal(await frame.evaluate(() => { try { return localStorage.getItem('artifact_token'); } catch (e) { return e.name; } }), 'SecurityError');
  const calls = [];
  page.on('request', (r) => { if (r.url().includes('/data')) calls.push(r.url()); });
  await page.evaluate(() => postMessage({ htmlServer: 'data', id: 'x:99', op: 'set', scope: 'each', key: 'vote', value: 'spoofed' }, '*'));
  await page.waitForTimeout(150);
  assert.deepEqual(calls, []);
  assert.deepEqual(store.pageData('poll.html', null, 'each').map((i) => i.value).sort(), ['pizza', 'sushi']);

  await page.evaluate((t) => localStorage.setItem('artifact_token', t), token);
  await assert.rejects(frame.evaluate(() => window.htmlServer.data.delete(undefined, { scope: 'each' })), /give a key/);
  assert.equal(store.pageData('poll.html', owner, 'each').length, 2);

  // Alone, or by its share link, there is nobody to ask: the page says so.
  await page.goto(base + '/pages/poll.html?raw=1');
  await page.locator('#state', { hasText: 'unavailable' }).waitFor();
});

test('editing a note: type, see the preview, save a version; a second tab is told instead of overwriting', async () => {
  // Exercise the classic editor used behind proxies that do not support rooms.
  await page.route('**/room-ticket', (route) => route.abort());
  const owner = store.userForToken(token).id;
  store.putVersion(owner, 'editable.md', Buffer.from('# Editable\n\nFirst text'));
  await page.goto(base + '/docs');
  await page.evaluate((t) => localStorage.setItem('artifact_token', t), token);
  await page.goto(base + '/pages/editable.md');
  await page.getByRole('link', { name: 'Edit', exact: true }).click();
  await page.waitForURL(base + '/review/editable.md?edit=1');
  const source = page.locator('#source'), preview = page.frameLocator('#preview');
  await preview.getByText('First text').waitFor();
  assert.equal(await source.inputValue(), '# Editable\n\nFirst text');
  assert.equal(await page.locator('#save').isDisabled(), true); // nothing to save yet
  await source.fill('# Editable\n\nSecond text, with **bold**\n\n<script>parent.pwned = 1</script>');
  await preview.locator('strong', { hasText: 'bold' }).waitFor();
  assert.equal(await page.evaluate(() => !!window.pwned), false);
  await new AxeBuilder({ page }).exclude('#preview').analyze().then((r) => assert.deepEqual(r.violations.map((v) => v.id), []));
  if (process.env.BAR_SHOTS) await page.screenshot({ path: join(process.env.BAR_SHOTS, 'edit.png') });

  // A reload keeps what was typed; another tab saves first.
  page.once('dialog', (d) => d.accept());
  await page.reload();
  await page.locator('#status', { hasText: 'Unsaved changes from before were put back' }).waitFor();
  assert.match(await source.inputValue(), /Second text/);
  store.putVersion(owner, 'editable.md', Buffer.from('# Editable\n\nSomeone else was quicker'));
  await page.locator('#note').fill('second pass');
  await page.locator('#save').click();
  await page.locator('#problem', { hasText: 'is at v2 now, but you started from v1' }).waitFor();
  assert.match(await source.inputValue(), /Second text/); // never dropped
  page.once('dialog', (d) => d.accept());
  await page.reload();
  await page.locator('#problem', { hasText: 'Your draft started from v1' }).waitFor();
  assert.match(await source.inputValue(), /Second text/);
  await page.locator('#save').click();
  await page.locator('#problem', { hasText: 'is at v2 now, but you started from v1' }).waitFor();
  assert.equal(store.find('editable.md').latest_version, 2); // never overwritten
  page.once('dialog', (d) => d.accept());
  await page.getByRole('button', { name: 'Load the current version' }).click();
  await preview.getByText('Someone else was quicker').waitFor();
  await source.fill('# Editable\n\nMerged by hand');
  await page.locator('#note').fill('merge');
  let locked;
  await page.route('**/api/artifacts/editable.md?base=*', async (route) => {
    locked = !await source.isEditable();
    await route.continue();
  }, { times: 1 });
  await page.keyboard.press('ControlOrMeta+s');
  await page.waitForURL(base + '/pages/editable.md');
  assert.equal(locked, true, 'typing during a pending save cannot be lost');
  const saved = store.describe('editable.md', owner);
  assert.deepEqual([saved.latest_version, saved.versions.at(-1).note, saved.versions.at(-1).author], [3, 'merge', 'browser-owner']);

  store.putVersion(owner, 'private-edit.md', Buffer.from('# Private edit'), { visibility: 'private' });
  await page.goto(base + '/review/private-edit.md?edit=1');
  await source.fill('# Private edit saved');
  await page.locator('#save').click();
  await page.waitForURL(base + '/v/**');
  await page.getByRole('heading', { name: 'Private edit saved' }).first().waitFor();

  // Someone who may not edit is told so, and can't type.
  const guest = await context.browser().newContext();
  const other = await guest.newPage();
  await other.goto(base + '/review/editable.md?edit=1');
  await other.locator('#status', { hasText: 'Read only' }).waitFor();
  assert.equal(await other.locator('#source').evaluate((el) => el.readOnly), true);
  await guest.close();
});

test('the page data example: sample answers in the gallery, real ones once published', async () => {
  const { readFileSync } = await import('node:fs');
  // In the gallery nothing is kept: the page says so and works on made-up answers.
  await page.goto(base + '/gallery/page-data-team-lunch.html?raw=1');
  await page.locator('#mode.demo', { hasText: 'Sample data: here nothing is kept' }).waitFor();
  const noodles = page.getByRole('button', { name: /Noodle bar/ });
  assert.match(await noodles.textContent(), /2 votes.*ada, linus/);
  await page.getByRole('button', { name: /Salad place/ }).click();
  await page.getByRole('button', { name: /Salad place/, pressed: true }).waitFor();
  assert.match(await page.getByRole('button', { name: /Salad place/ }).textContent(), /1 vote.*you/);
  await page.locator('#ask').fill('Is there step-free access?');
  await page.locator('#ask-form button').click();
  await page.locator('#asks li', { hasText: 'Is there step-free access?' }).waitFor();
  assert.equal(await page.locator('#asks li').count(), 2);
  await page.getByLabel('Bring cash for the tip jar').check();
  for (const scheme of ['light', 'dark']) {
    await page.emulateMedia({ colorScheme: scheme });
    await new AxeBuilder({ page }).analyze().then((r) => assert.deepEqual(r.violations.map((v) => v.id), [], scheme));
  }
  await page.emulateMedia({ colorScheme: 'light' });
  if (process.env.BAR_SHOTS) await page.screenshot({ path: join(process.env.BAR_SHOTS, 'lunch-gallery.png'), fullPage: true });

  // Published, the same page keeps what its readers do.
  const owner = store.userForToken(token).id, eater = store.createUser('eater');
  store.putVersion(owner, 'lunch.html', readFileSync(new URL('../gallery/page-data-team-lunch.html', import.meta.url)));
  store.setPageData('lunch.html', owner, 'each', 'vote', 'tacos');
  await page.goto(base + '/docs');
  await page.evaluate((t) => localStorage.setItem('artifact_token', t), eater);
  await page.goto(base + '/pages/lunch.html');
  const lunch = page.frameLocator('.page-frame');
  await lunch.locator('#mode', { hasText: 'You are signed in as eater.' }).waitFor();
  assert.match(await lunch.getByRole('button', { name: /Taco truck/ }).textContent(), /1 vote.*browser-owner/);
  await lunch.getByRole('button', { name: /Noodle bar/ }).click();
  await lunch.getByRole('button', { name: /Noodle bar/, pressed: true }).waitFor();
  await lunch.locator('#ask').fill('Can they seat nine?');
  await lunch.locator('#ask-form button').click();
  await lunch.locator('#asks li', { hasText: 'Can they seat nine?' }).waitFor();
  await lunch.getByLabel('Block 12:00 to 13:00').check();
  const eaterId = store.userForToken(eater).id;
  for (let i = 0; i < 80 && !store.pageData('lunch.html', eaterId, 'mine').length; i++) await page.waitForTimeout(25); // the tick is saved
  assert.deepEqual(store.pageData('lunch.html', eaterId, 'mine').map((v) => [v.key, v.value]), [['check:calendar', true]]);
  assert.deepEqual(store.pageData('lunch.html', null, 'each').map((v) => [v.by, v.value]).sort(), [['browser-owner', 'tacos'], ['eater', 'noodles']]);
  assert.deepEqual(store.pageData('lunch.html', null, 'shared')[0].value, [{ text: 'Can they seat nine?', by: 'eater' }]);
  await page.reload();
  await lunch.getByRole('button', { name: /Noodle bar/, pressed: true }).waitFor();
  assert.equal(await lunch.getByLabel('Block 12:00 to 13:00').isChecked(), true);
  if (process.env.BAR_SHOTS) await page.screenshot({ path: join(process.env.BAR_SHOTS, 'lunch-live.png') });
});

test('saved data: a reader sees what is only theirs, what others see and what is shared, and deletes their own', async () => {
  const owner = store.userForToken(token).id, reader = store.createUser('saver'), id = store.userForToken(reader).id;
  store.putVersion(owner, 'saved.html', Buffer.from('<!doctype html><title>Trip plan</title><meta name="html-server-data" content=""><p>Plan</p>'));
  store.setPageData('saved.html', owner, 'mine', 'draft', 'the owner’s secret');
  store.setPageData('saved.html', owner, 'each', 'vote', 'train');
  store.setPageData('saved.html', owner, 'shared', 'packing', ['tent']);
  store.setPageData('saved.html', id, 'mine', 'note', '<img src=x onerror=window.pwned=1>');
  store.setPageData('saved.html', id, 'mine', 'seen', true);
  store.setPageData('saved.html', id, 'each', 'vote', 'bus');
  await page.goto(base + '/docs');
  await page.evaluate((t) => localStorage.setItem('artifact_token', t), reader);
  await page.goto(base + '/pages/saved.html');
  await page.locator('#page-data-btn').click();
  const dialog = page.getByRole('dialog', { name: 'Saved data' });
  const part = (name) => dialog.locator('section').filter({ has: page.getByRole('heading', { name, exact: true }) });
  await part('Personal').getByText('<img src=x onerror=window.pwned=1>').waitFor();
  assert.equal(await page.evaluate(() => !!window.pwned), false);
  assert.doesNotMatch(await dialog.innerText(), /secret|train/);
  assert.match(await part('Yours, seen by everyone').innerText(), /with your name[^]*Other readers have saved 1[^]*bus/);
  assert.match(await part('Shared').innerText(), /packing \["tent"\][^]*browser-owner/);
  assert.equal(await part('Shared').getByRole('button').count(), 0);
  for (const scheme of ['light', 'dark']) {
    await page.emulateMedia({ colorScheme: scheme });
    await new AxeBuilder({ page }).include('.saved-dialog').analyze().then((r) => assert.deepEqual(r.violations.map((v) => v.id), [], scheme));
  }
  await dialog.getByRole('button', { name: 'Delete note' }).click();
  await dialog.getByText('Deleted. Reload the page to see the change.').waitFor();
  assert.deepEqual(store.pageData('saved.html', id, 'mine').map((i) => i.key), ['seen']);
  page.once('dialog', (d) => d.accept());
  await dialog.getByRole('button', { name: 'Delete all of mine' }).click();
  await dialog.getByRole('button', { name: 'Delete all of mine' }).waitFor({ state: 'hidden' });
  assert.deepEqual(store.pageData('saved.html', id, 'mine'), []);
  assert.deepEqual(store.pageData('saved.html', id, 'each').map((i) => i.value), ['train']); // only the reader's went
  assert.equal(store.pageData('saved.html', owner, 'mine').length, 1);
  assert.equal(store.pageData('saved.html', id, 'shared').length, 1);
  await dialog.getByRole('button', { name: 'Reload page' }).click();
  await dialog.waitFor({ state: 'detached' });

  // On a phone it is in the title's menu; the site's frame has it too; a guest sees their own browser's.
  await page.setViewportSize({ width: 375, height: 812 });
  await page.locator('#page-menu-btn').click();
  await page.getByRole('menuitem', { name: 'Saved data…' }).click();
  await part('Shared').waitFor();
  assert.equal(await page.locator('#page-menu').isHidden(), true);
  assert.equal(await dialog.evaluate((d) => d.scrollWidth <= d.clientWidth), true);
  await dialog.getByRole('button', { name: 'Close' }).click();
  await page.evaluate(() => localStorage.removeItem('artifact_token'));
  await page.goto(base + '/pages/saved.html?frame=1');
  await page.getByRole('button', { name: 'Saved data' }).click();
  await part('Personal').getByText('it stays with this browser').waitFor();
  await page.goto(base + '/pages/links.html');
  assert.equal(await page.locator('[data-saved-data]').count(), 0);
});

test('frame navigation ignores spoofed sources, unsafe protocols, and messages without a gesture', async () => {
  await page.goto(base + '/pages/no-gesture.html?frame=1');
  await page.waitForTimeout(250); // the artifact's own timer posts without a DevTools-created gesture
  assert.equal(page.url(), base + '/pages/no-gesture.html?frame=1');
  await page.goto(base + '/pages/links.html?frame=1');
  await page.frameLocator('.page-frame').locator('#local').waitFor();
  const frame = page.frames().find((f) => f.url().includes('embed=1'));
  await page.mouse.click(1, 1); // a gesture cannot authorize the wrong message source
  await page.evaluate(() => postMessage({ htmlServer: 'go', href: location.origin + '/docs' }, '*'));
  await frame.evaluate(() => parent.postMessage({ htmlServer: 'go', href: 'javascript:window.pwned=1' }, '*'));
  await page.waitForTimeout(100);
  assert.equal(page.url(), base + '/pages/links.html?frame=1');
  assert.equal(await page.evaluate(() => !!window.pwned), false);
});

test('rendered Markdown and notebook tables sort in the sandbox and keep formatting and links', async (t) => {
  const { store, base, owner } = await isolatedSite(t);
  const note = '# Rates\n\n| Team | **Rate** |\n| --- | --- |\n| [Team 10](/docs) | 2.5% |\n| Team 2 | 2.15% |\n| Team 1 | |';
  const output = '<table><thead><tr><th></th><th>Rate</th></tr></thead>'
    + '<tbody><tr><th>0</th><td>1,250</td></tr><tr><th>1</th><td>-2</td></tr></tbody></table>';
  store.putVersion(owner, 'rates.md', Buffer.from(note));
  store.putVersion(owner, 'rates.ipynb', Buffer.from(JSON.stringify({ nbformat: 4, cells: [
    { cell_type: 'code', source: ['rates'], outputs: [{ output_type: 'display_data', data: { 'text/html': output } }] },
  ] })));
  await page.goto(base + '/pages/rates.md');
  const table = page.getByRole('table');
  await table.locator('th strong').click();
  assert.deepEqual(await table.locator('tbody td:first-child').allTextContents(), ['Team 2', 'Team 10', 'Team 1']);
  await table.getByRole('button', { name: 'Team' }).click();
  assert.deepEqual(await table.locator('tbody td:first-child').allTextContents(), ['Team 1', 'Team 2', 'Team 10']);
  assert.equal(await table.getByRole('link').getAttribute('href'), '/docs');
  await page.goto(base + '/pages/rates.ipynb');
  await table.getByRole('columnheader', { name: 'Rate' }).click();
  assert.deepEqual(await table.locator('tbody th').allTextContents(), ['1', '0']);
});

test('dense graph overlays preserve links, focus and highlights with and without a worker', async t => {
  const { store: db, base: url, owner } = await isolatedSite(t);
  for (let i = 0; i < 300; i++) {
    db.putVersion(owner, `doc-${i}.md`, `# Note ${i}\n\n[[doc-${(i + 1) % 300}]]`);
  }
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.goto(url + '/pages/doc-0.md');
  const expand = page.locator('.graph-expand');
  await expand.click();
  assert.equal(await page.locator('.graph-stage .node[role=link]').count(), 300);
  assert.ok(await page.locator('.graph-stage .edges path').count() < 12);
  const dot = page.locator('.graph-stage .node').first();
  await dot.dispatchEvent('pointerenter');
  assert.equal(await page.locator('.graph-stage .node.on').count(), 3);
  assert.equal((await page.locator('.graph-stage .edges path.on').first().getAttribute('d')).match(/M/g).length, 2);
  await dot.dispatchEvent('pointerleave');
  assert.equal(await page.locator('.graph-stage .edges path.on').count(), 0);
  await page.keyboard.press('Escape');
  assert.equal(await page.locator('.graph-stage .node').count(), 0);
  assert.equal(await expand.evaluate(el => el === document.activeElement), true);
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  const overlayWorker = page.waitForEvent('worker', { predicate: w => w.url().startsWith('blob:'), timeout: 4000 });
  await expand.click();
  await overlayWorker;
  await page.setViewportSize({ width: 1170, height: 760 });
  const fitted = () => page.waitForFunction(() => {
    const view = document.querySelector('.graph-stage .live-graph > g');
    return view && !view.getAttribute('transform')?.includes('scale(1)');
  });
  await fitted();
  assert.equal(await page.locator('.graph-stage .node[transform]').count(), 300);
  await page.keyboard.press('Escape');
  // A sandbox or a browser policy can refuse a worker even after construction.
  await page.evaluate(() => {
    window.Worker = class {
      postMessage() { queueMicrotask(() => this.onerror(new Event('error'))); }
      terminate() {}
    };
  });
  await expand.click();
  await fitted();
  await page.keyboard.press('Escape');
  assert.equal(await page.locator('.graph-stage .node').count(), 0);
});

test('the graph beside a note opens the graph of all pages in a dialog that restores focus', async () => {
  await page.goto(base + '/pages/alpha.md');
  const expand = page.locator('.graph-expand'); await expand.click();
  assert.equal(await page.evaluate(() => !!document.activeElement.closest('.graph-panel')), true);
  await page.keyboard.press('Shift+Tab');
  assert.equal(await page.evaluate(() => !!document.activeElement.closest('.graph-panel')), true);
  await page.keyboard.press('Escape');
  assert.equal(await expand.evaluate((el) => document.activeElement === el), true);
});

test('typing invalidates the pending preview before the next debounced request', async () => {
  // This draft may autosave after the tab closes. Keep versions.md at two versions for comparison tests.
  const slug = 'typing-preview.md';
  store.putVersion(store.userForToken(token).id, slug, Buffer.from('# Original'));
  await deferReads([`/api/artifacts/${slug}/preview`]);
  await page.goto(base + '/docs');
  await page.evaluate((t) => localStorage.setItem('artifact_token', t), token);
  await page.goto(base + '/review/' + slug + '?edit=1');
  await page.waitForFunction(() => testReads.length === 1);
  await page.locator('#source').fill('# Changed');
  await page.evaluate(() => testReads[0].respond('<p>Obsolete</p>'));
  await page.waitForFunction(() => testReads.length === 2);
  assert.doesNotMatch(await page.locator('#preview').getAttribute('srcdoc') ?? '', /Obsolete/);
  await page.evaluate(() => testReads[1].respond('<p>Changed</p>'));
  await page.frameLocator('#preview').getByText('Changed').waitFor();
});

test('account changes in another tab close the previous editor and keep its draft with its author', async () => {
  const owner = store.userForToken(token).id, slug = 'tab-change.md';
  const other = store.createUser('other-editor');
  store.putVersion(owner, slug, Buffer.from('# Private journal'), { visibility: 'private' });
  const signIn = await context.newPage();
  await signIn.goto(base + '/docs');
  const change = (value) => signIn.evaluate(async (v) => (await import('/_static/signin.js')).browserSignIn().save(v), value);
  await change(token);
  await page.route('**/room-ticket', (route) => route.abort());
  await page.goto(base + '/review/' + slug + '?edit=1');
  await page.locator('#source').fill('# Unsent entry');
  await page.locator('#note').fill('Private note');
  await change(other);
  await page.locator('#problem', { hasText: 'private' }).waitFor();
  assert.equal(await page.locator('#source').inputValue(), '');
  assert.equal(await page.locator('#note').inputValue(), '');
  assert.equal(await page.locator('#title').textContent(), '');
  assert.equal(await page.locator('#save').isDisabled(), true);
  assert.equal(await page.locator('#cancel').getAttribute('href'), null);
  assert.equal(await page.locator('#local-draft').isVisible(), false);
  await change(token);
  await page.locator('#status', { hasText: 'Unsaved changes from before' }).waitFor();
  assert.equal(await page.locator('#source').inputValue(), '# Unsent entry');
});

test('a heart mutation wins over an older read on both copies, and changes with the account', async () => {
  const owner = store.userForToken(token).id, slug = 'heart-delay.html';
  store.putVersion(owner, slug, Buffer.from('<title>Heart delay</title>'), { made: { prompt: 'Example' } });
  await page.goto(base + '/docs');
  await page.evaluate((t) => localStorage.setItem('artifact_token', t), token);
  await deferReads(['/api/hearts']);
  await page.goto(base + '/pages/' + slug + '?bar=1');
  await page.waitForFunction(() => testReads.length === 1);
  await page.locator('.page-bar > .heart').click();
  await page.waitForFunction(() => document.querySelectorAll('button.heart[aria-pressed=true]').length === 2);
  await page.evaluate(() => testReads[0].respond('{"pages":[]}'));
  assert.equal(await page.locator('button.heart[aria-pressed=true]').count(), 2);
  assert.equal(store.describe(slug, owner).hearted_by_you, true);
  await page.evaluate(async () => (await import('/_static/signin.js')).browserSignIn().save(''));
  assert.equal(await page.locator('button.heart[aria-pressed=true]').count(), 0);
});

test('pinned private pages open from Recent through an authenticated review without a token in the link', async () => {
  const owner = store.userForToken(token).id, name = 'recent/private-note.md';
  store.putVersion(owner, name, Buffer.from('# Pinned private note'), { visibility: 'private' });
  store.pinFor(owner, name, true);
  await page.goto(base + '/docs');
  await page.evaluate((t) => localStorage.setItem('artifact_token', t), token);
  await page.goto(base + '/account/recent');
  const link = page.locator('[data-recent-full=pinned] a', { hasText: 'Pinned private note' });
  assert.equal(await link.getAttribute('href'), '/review/' + name);
  await link.click();
  await page.frameLocator('#frame').getByRole('heading', { name: 'Pinned private note' }).first().waitFor();
  assert.equal(new URL(page.url()).pathname, '/review/' + name);
  store.pinFor(owner, name, false);
});

test('review and the account menu verify a saved token once per visit', async () => {
  await page.addInitScript(value => { if (window === window.top) localStorage.setItem('artifact_token', value); }, token);
  let lookups = 0;
  page.on('request', r => { if (new URL(r.url()).pathname === '/api/me') lookups++; });
  for (let visit = 1; visit <= 2; visit++) {
    await page.goto(base + '/review/alpha.md');
    await page.locator('#who', { hasText: 'Signed in as browser-owner' }).waitFor();
    await page.getByTitle('Signed in as browser-owner').waitFor();
    assert.equal(lookups, visit);
  }
});

test('changing the token invalidates the page bar’s pending identity lookup', async () => {
  await deferReads(['/api/me']);
  await page.goto(base + '/pages/links.html?bar=1#comments');
  await page.locator('#signin summary').click();
  await page.locator('#tok').fill(token);
  await page.locator('#save').click();
  await page.waitForFunction(() => testReads.length === 1);
  await page.locator('#tok').fill('');
  await page.locator('#save').click();
  await page.evaluate(() => testReads[0].respond(JSON.stringify({ name: 'previous-reader' })));
  assert.equal(await page.locator('#who').textContent(), 'Reading as a guest.');
  assert.equal(await page.locator('#signin').isVisible(), true);
});

test('the page bar keeps personal pins for owners and lets an admin feature and unfeature their page', async () => {
  const owner = store.createUser('page-author');
  store.putVersion(store.userForToken(owner).id, 'by-author.html', Buffer.from('<title>By author</title>'));
  const menu = page.locator('#page-menu');
  const open = async (as) => {
    await page.evaluate((t) => localStorage.setItem('artifact_token', t), as);
    await page.goto(base + '/pages/by-author.html');
    await page.locator('#page-menu-btn').click();
    await menu.getByRole('menuitem', { name: 'Duplicate…' }).waitFor();
  };
  await page.goto(base + '/healthz');
  await open(owner);
  assert.equal(await menu.getByRole('menuitem', { name: 'Feature' }).isVisible(), false);
  await menu.getByRole('menuitem', { name: 'Pin for me' }).click();
  await page.locator('.page-bar-status', { hasText: 'Pinned for you' }).waitFor();

  await open(token);
  assert.equal(await menu.getByRole('menuitem', { name: 'Move to trash' }).isVisible(), false);
  await menu.getByRole('menuitem', { name: 'Feature' }).click();
  await page.locator('.page-bar-status', { hasText: 'Featured on the home page' }).waitFor();
  await open(owner);
  assert.equal(await menu.getByRole('menuitem', { name: 'Stop featuring' }).isVisible(), false);
  assert.equal(await menu.getByRole('menuitem', { name: 'Unpin for me' }).isVisible(), true);

  await open(token);
  await menu.getByRole('menuitem', { name: 'Stop featuring' }).click();
  await page.locator('.page-bar-status', { hasText: 'No longer featured' }).waitFor();
  await open(owner);
  assert.equal(await menu.getByRole('menuitem', { name: 'Unpin for me' }).isVisible(), true);
});

test('both History tables sort actual byte sizes and keep version actions with their rows', async (t) => {
  const { store, base, owner } = await isolatedSite(t);
  for (const size of [900, 1130, 1110]) store.putVersion(owner, 'sort-history.md', Buffer.from('x'.repeat(size)));
  store.run('UPDATE versions SET created_at = 1700000000 + n WHERE artifact_id = ?', store.exact('sort-history.md').id);
  for (const view of ['history', 'review']) {
    await page.goto(base + '/' + view + '/sort-history.md');
    if (view === 'review') await page.getByRole('button', { name: 'History', exact: true }).click();
    if (view === 'history') await page.setViewportSize({ width: 375, height: 812 });
    const table = page.getByRole('table', { name: 'Version history' });
    await table.getByRole('columnheader', { name: 'Size' }).click();
    const versions = () => table.locator('tbody td:first-child :is(a,button)').allTextContents();
    assert.deepEqual(await versions(), ['v1', 'v3', 'v2']); // v2 and v3 both display as 1.1 KB
    assert.equal(await table.locator('thead button').count(), 6);
    await table.getByRole('button', { name: 'Version' }).click();
    assert.deepEqual(await versions(), ['v1', 'v2', 'v3']);
    await table.getByRole('button', { name: 'Uploaded' }).dblclick();
    assert.deepEqual(await versions(), ['v3', 'v2', 'v1']);
    await table.getByText('v2', { exact: true }).click();
    await page.waitForURL(base + (view === 'review' ? '/review/' : '/pages/') + 'sort-history.md?v=2');
  }
});

test('review version reads and comments cannot replace a newer selection', async () => {
  await deferReads(['/api/artifacts/versions.md']);
  await page.goto(base + '/review/versions.md');
  await page.waitForFunction(() => testReads.length === 1);
  const meta = store.describe('versions.md');
  await page.evaluate((m) => testReads[0].respond(JSON.stringify(m)), meta);
  await page.waitForFunction(() => testReads.length === 2); // v2 comments
  await page.locator('#ver').selectOption('1');
  await page.waitForFunction(() => testReads.length === 3); // v1 metadata
  await page.locator('#ver').selectOption('2');
  await page.waitForFunction(() => testReads.length === 4); // v2 metadata again
  await page.evaluate((m) => testReads[3].respond(JSON.stringify(m)), meta);
  await page.waitForFunction(() => testReads.length === 5);
  await page.evaluate(() => testReads[4].respond('[]'));
  await page.getByText('Comments on v2', { exact: true }).waitFor();
  await page.evaluate((m) => { testReads[2].respond(JSON.stringify(m)); testReads[1].fail(); }, meta);
  assert.equal(await page.locator('#ver').inputValue(), '2');
  assert.equal(await page.locator('#ctitle').textContent(), 'Comments on v2');
  assert.equal(await page.locator('#err').textContent(), '');
  assert.equal(new URL(page.url()).search, '?v=2');
});

test('the comments link on a historical note opens the version being read', async () => {
  await page.goto(base + '/pages/versions.md?v=1');
  await page.locator('.content-meta').getByRole('link', { name: 'comments' }).click();
  await page.getByText(/^Comments on v\d/).waitFor();
  assert.equal(await page.locator('#ver').inputValue(), '1');
  assert.equal(new URL(page.url()).searchParams.get('v'), '1');
});

test('review ignores a previous diff after returning to page and requesting the same diff', async () => {
  await deferReads(['/review/versions.md/changes?']);
  await page.goto(base + '/review/versions.md');
  await page.getByText('Comments on v2', { exact: true }).waitFor();
  await page.locator('#changes').click();
  await page.waitForFunction(() => testReads.length === 1);
  await page.locator('#changes').click();
  await page.locator('#changes').click();
  await page.waitForFunction(() => testReads.length === 2);
  await page.evaluate(() => testReads[1].respond('<p>Current changes</p>'));
  await page.frameLocator('#frame').getByText('Current changes').waitFor();
  await page.evaluate(() => testReads[0].respond('<p>Obsolete changes</p>'));
  assert.match(await page.locator('#frame').getAttribute('srcdoc'), /Current changes/);
});

test('a failed version switch returns a cancelled diff to the current page', async () => {
  await deferReads(['/review/versions.md/changes?']);
  await page.goto(base + '/review/versions.md');
  await page.getByText('Comments on v2', { exact: true }).waitFor();
  await page.locator('#changes').click();
  await page.waitForFunction(() => testReads.length === 1);
  await page.route('**/api/artifacts/versions.md', (route) => route.fulfill({
    status: 503, contentType: 'application/json', body: '{"error":"Version temporarily unavailable"}',
  }));
  await page.locator('#ver').selectOption('1');
  await page.getByText('Version temporarily unavailable', { exact: true }).waitFor();
  assert.equal(await page.locator('#changes').textContent(), 'Show changes');
  assert.equal(await page.locator('#ver').inputValue(), '2');
  await page.frameLocator('#frame').getByRole('heading', { name: 'Version two', exact: true }).waitFor();
  await page.evaluate(() => testReads[0].respond('<p>Obsolete changes</p>'));
  assert.equal(await page.locator('#frame').getAttribute('srcdoc'), null);
});

test('review submits a comment once and restores editing after it finishes', async () => {
  await page.addInitScript((t) => { if (window === window.top) localStorage.setItem('artifact_token', t); }, token);
  await page.goto(base + '/review/versions.md');
  await page.getByText('Comments on v2', { exact: true }).waitFor();
  let release;
  const held = new Promise((r) => { release = r; });
  await page.route('**/api/artifacts/versions.md/comments', async (route) => { await held; await route.continue(); });
  await page.locator('#body').fill('Only once');
  await page.locator('#new button:not([type])').click();
  assert.equal(await page.locator('#body').isDisabled(), true);
  await page.locator('#new').evaluate((form) => form.dispatchEvent(new SubmitEvent('submit', { cancelable: true })));
  release();
  await page.getByText('Only once', { exact: true }).waitFor();
  assert.equal(store.comments('versions.md', null, 2).filter((c) => c.body === 'Only once').length, 1);
  assert.equal(await page.locator('#body').isEnabled(), true);
});

test('how it was made: the History page shows it, and Make it my own copies a prompt from there and from the page bar', async () => {
  const owner = store.userForToken(token).id;
  store.putVersion(owner, 'made-here.html', Buffer.from('<title>Made here</title><p>x</p>'));
  store.setMade(owner, 'made-here.html', { prompt: 'A page that says x.\nKeep it short.', model: 'Claude Opus 4.5', tool: 'Claude Code', skills: ['dataviz'] });
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  const clipboard = () => page.evaluate(() => navigator.clipboard.readText());

  await page.goto(base + '/history/made-here.html');
  const panel = page.getByRole('region', { name: 'How it was made' });
  assert.match(await panel.locator('.made-facts').innerText(), /Model\s+Claude Opus 4\.5\s+Made in\s+Claude Code\s+Skills\s+dataviz/);
  assert.equal(await panel.locator('.made-prompt').innerText(), 'A page that says x.\nKeep it short.');
  const scan = await new AxeBuilder({ page }).include('.made').withTags(['wcag2a', 'wcag2aa', 'wcag21aa']).analyze();
  assert.deepEqual(scan.violations.map((v) => v.id), []);
  await panel.getByRole('button', { name: 'Make it my own' }).click();
  await panel.getByRole('button', { name: 'Copied' }).waitFor();
  const copied = await clipboard();
  assert.ok(copied.startsWith(`Make me my own version of this page: "Made here"\n${base}/pages/made-here.html?v=1\n`));
  assert.match(copied, /It was made from this prompt:\n\nA page that says x\.\nKeep it short\.\n\nIt was made with Claude Opus 4\.5 in Claude Code\.\nSkills used: dataviz\.\n\nWhat I want different: $/);

  await page.evaluate(() => navigator.clipboard.writeText(''));
  await page.goto(base + '/pages/made-here.html?bar=1');
  // A page whose publisher gave its prompt opens with the Prompt panel beside it: the prompt, and the button again.
  const about = page.locator('#page-about');
  await about.waitFor();
  assert.equal(await about.locator('.made-prompt').innerText(), 'A page that says x.\nKeep it short.');
  const aboutScan = await new AxeBuilder({ page }).include('#page-about').include('.page-bar').withTags(['wcag2a', 'wcag2aa', 'wcag21aa']).analyze();
  assert.deepEqual(aboutScan.violations.map((v) => v.id), []);
  await about.getByRole('button', { name: 'Make it my own' }).click();
  await about.getByRole('button', { name: 'Copied' }).waitFor();
  assert.equal(await clipboard(), copied);
  for (const width of [320, 375, 600, 820, 1024, 1061, 1100, 1280]) {
    await page.setViewportSize({ width, height: 812 });
    if (width === 1061) await page.evaluate(() => {
      document.documentElement.style.fontSize = '20px';
      document.querySelector('.page-bar-title').textContent = 'A long page title '.repeat(12);
      document.querySelector('.page-bar-by').textContent = 'A long author name '.repeat(6);
      document.querySelector('header .heart-count').textContent = '129841';
      document.querySelector('#page-comments-btn span').textContent = 'Comments (121002)';
    });
    const clipped = await page.locator('.page-bar > button,.page-bar-home,#page-menu-btn,.page-bar .user-menu-btn').evaluateAll((buttons) =>
      buttons.filter((el) => {
        const r = el.getBoundingClientRect();
        return r.width < 24 || r.left < 0 || r.right > innerWidth || !el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
      }).map((el) => el.id || el.className));
    assert.deepEqual(clipped, [], `toolbar at ${width}px`);
    if (width === 375) {
      const names = await new AxeBuilder({ page }).include('.page-bar').withRules(['button-name']).analyze();
      assert.deepEqual(names.violations, []);
    }
  }
  await page.evaluate(() => navigator.clipboard.writeText(''));
  // Closed, it stays closed on the next page; the bar's own button is always there.
  await page.getByRole('button', { name: 'Prompt' }).click();
  await about.waitFor({ state: 'hidden' });
  await page.reload();
  await page.locator('.page-bar > .remix').waitFor();
  assert.equal(await about.isHidden(), true);
  await page.evaluate(() => localStorage.removeItem('page-about'));
  await page.locator('#page-menu-btn').click();
  await page.getByRole('menuitem', { name: 'Make it my own' }).click();
  await page.getByRole('menuitem', { name: 'Copied' }).waitFor();
  assert.equal(await clipboard(), copied);
  await page.keyboard.press('Escape');
  await page.locator('#page-menu-btn').click();
  await page.getByRole('menuitem', { name: 'How it was made' }).click();
  await page.waitForURL(base + '/history/made-here.html#made');
});

test('hearts: a card, the page bar and History each give and take back the reader\'s heart, and show the count', async () => {
  const owner = store.userForToken(token).id;
  store.putVersion(owner, 'hearted.html', Buffer.from('<title>Hearted page</title><p>x</p>'));
  store.heart(store.userForToken(store.createUser('heart-other')).id, 'hearted.html', true);
  const heart = (scope = page) => scope.locator('button.heart[data-slug="hearted.html"]').first();
  const state = async () => [await heart().getAttribute('aria-pressed'), await heart().locator('.heart-count').innerText()];

  await page.goto(base + '/');
  await page.evaluate((t) => localStorage.setItem('artifact_token', t), token);
  await page.goto(base + '/?q=Hearted');
  assert.deepEqual(await state(), ['false', '1']);
  await heart().click();
  await page.locator('button.heart[data-slug="hearted.html"][aria-pressed="true"]').waitFor();
  assert.deepEqual(await state(), ['true', '2']);
  for (const scheme of ['light', 'dark']) {
    await page.emulateMedia({ colorScheme: scheme });
    const scan = await new AxeBuilder({ page }).include('button.heart').withTags(['wcag2a', 'wcag2aa', 'wcag21aa']).analyze();
    assert.deepEqual(scan.violations.map((v) => v.id), [], scheme);
  }
  await page.emulateMedia({ colorScheme: null });

  // The bar knows the reader gave one, and takes it back.
  await page.goto(base + '/pages/hearted.html?bar=1');
  await page.locator('.page-bar button.heart[aria-pressed="true"]').waitFor();
  await heart().click();
  await page.locator('.page-bar button.heart[aria-pressed="false"]').waitFor();
  assert.deepEqual(await state(), ['false', '1']);
  assert.equal(store.describe('hearted.html', owner).hearts, 1);

  await page.goto(base + '/history/hearted.html');
  await heart().click();
  await page.locator('button.heart[aria-pressed="true"]').waitFor();
  assert.deepEqual(await state(), ['true', '2']);
});

test("Copy HTML never copies an error as if it were the page", async () => {
  await page.goto(base + '/pages/links.html?frame=1');
  await page.route('**/api/artifacts/links.html/versions/*', (r) => r.fulfill({ status: 401, contentType: 'application/json', body: '{"error":"sign in, or send a bearer token"}' }));
  const button = page.getByRole('button', { name: 'Copy HTML' });
  await button.click();
  await page.getByRole('button', { name: 'Couldn’t load it' }).waitFor(); // was "Copied", with the error on the clipboard
});

test('a replacement never absorbs offline typing, including after leaving the editor', async () => {
  const { roomHub } = await import('../src/rooms.js');
  const owner = store.userForToken(token).id, slug = 'lost-connection.md', path = base + '/review/' + slug + '?edit=1';
  const put = (text) => store.putVersion(owner, slug, Buffer.from(text));
  put('old');
  await page.goto(base + '/docs');
  await page.evaluate((t) => localStorage.setItem('artifact_token', t), token);
  await page.goto(path);
  const source = page.locator('#source');
  await page.locator('#status', { hasText: 'Saved' }).waitFor();
  const closed = roomHub(store).connections(store.find(slug).id)[0];
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  await page.route('**/room-ticket', async (route) => { await gate; await route.continue(); }, { times: 1 });
  closed.socket.close(1012, 'test');
  await page.locator('#status', { hasText: 'Offline' }).waitFor();
  await source.fill('local-old');
  await page.locator('#status', { hasText: 'Saved on this device' }).waitFor();
  put('new');
  release();
  await page.waitForFunction(() => document.getElementById('source').value === 'new');
  assert.equal(await page.locator('#local-text').inputValue(), 'local-old');
  assert.equal(await page.locator('#save').isDisabled(), true);
  assert.equal(store.find(slug).latest_version, 2);

  await page.goto(base + '/docs');
  await page.goto(path);
  await page.locator('#local-draft summary').click();
  assert.equal(await page.locator('#local-text').inputValue(), 'local-old');
  assert.equal(await source.inputValue(), 'new');
  page.once('dialog', (d) => d.accept());
  await page.locator('#discard-draft').click();
  await source.fill('edited v2');
  await page.locator('#status', { hasText: 'Draft saved to server' }).waitFor();
  assert.deepEqual(await page.evaluate(() => Object.keys(localStorage).filter((k) => k.startsWith('live-edit:'))), []);
  assert.equal(store.liveDraft(store.find(slug).id).unsaved, true);
});

test('saving an exact recovered live copy in the classic editor retires only that copy', async () => {
  const owner = store.userForToken(token).id, slug = 'classic-recovery.md';
  store.putVersion(owner, slug, Buffer.from('Published'));
  const key = store.describe(slug, owner).draft_key;
  await page.goto(base + '/docs');
  await page.evaluate(({ token, key }) => {
    localStorage.setItem('artifact_token', token);
    localStorage.setItem('live-edit:' + key + ':first', JSON.stringify({ base: 1, text: 'Other tab', at: 1 }));
    localStorage.setItem('live-edit:' + key + ':second', JSON.stringify({ base: 1, text: 'Recovered', at: 2 }));
  }, { token, key });
  await page.route('**/room-ticket', (route) => route.abort());
  await page.goto(base + '/review/' + slug + '?edit=1');
  await page.locator('#local-draft summary').click();
  page.once('dialog', (d) => d.accept());
  await page.getByRole('button', { name: 'Use this text' }).click();
  await page.locator('#save').click();
  await page.waitForURL(base + '/pages/' + slug);
  assert.equal(store.readVersion(store.find(slug), 2).source.toString(), 'Recovered');
  await page.goto(base + '/docs');
  assert.deepEqual(await page.evaluate(() => Object.keys(localStorage).filter((k) => k.startsWith('live-edit:'))
    .map((k) => JSON.parse(localStorage.getItem(k)).text)), ['Other tab']);
});

test('a tab draft can be recovered into a live note while a reader watches', async () => {
  const slug = 'live-recovery.md', path = `/review/${slug}?edit=1`;
  store.putVersion(store.userForToken(token).id, slug, Buffer.from('Published'));
  await page.goto(base + '/docs');
  await page.evaluate(({ token, slug }) => {
    localStorage.setItem('artifact_token', token);
    sessionStorage.setItem('edit:' + slug, JSON.stringify({ base: 1, text: 'Recovered' }));
  }, { token, slug });
  await page.goto(base + path);
  await page.locator('#local-draft summary').click();
  assert.equal(await page.locator('#local-text').inputValue(), 'Recovered');
  assert.equal(await page.locator('#source').inputValue(), 'Published');

  const guest = await browser.newContext();
  try {
    const watcher = await guest.newPage();
    await watcher.goto(base + path);
    await watcher.locator('#status', { hasText: 'Read only' }).waitFor();
    page.once('dialog', (d) => d.accept());
    await page.getByRole('button', { name: 'Use this text' }).click();
    await watcher.waitForFunction(() => document.querySelector('#source').value === 'Recovered');
    assert.equal(await watcher.locator('#source').evaluate((el) => el.readOnly), true);
    assert.equal(await watcher.locator('#save').isDisabled(), true);
    await page.locator('#save').click();
    await page.locator('#status', { hasText: 'Saved as v2' }).waitFor();
    await page.waitForFunction((s) => sessionStorage.getItem('edit:' + s) === null, slug);
    await page.reload();
    await page.waitForFunction(() => document.querySelector('#source').value === 'Recovered');
  } finally { await guest.close(); }
});

async function captureBoard() {
  // Capture the documented Excalidraw API passed to the component so two edits can be timed precisely.
  await page.route('**/react/umd/react.production.min.js', async (route) => {
    const response = await route.fetch();
    const hook = `;{const create = React.createElement; React.createElement = (type, props, ...children) => {
      if (props?.excalidrawAPI) { const fn = props.excalidrawAPI; props = { ...props, excalidrawAPI(api) { window.boardAPI = api; fn(api); } }; }
      return create(type, props, ...children);
    };}`;
    await route.fulfill({ response, body: (await response.text()) + hook });
  });
  await page.goto(base + '/docs');
  await page.evaluate((t) => localStorage.setItem('artifact_token', t), token);
}
test('the last starter shape stays deleted even after the tombstone is gone', async () => {
  const { renderTyped } = await import('../src/types.js');
  const owner = store.userForToken(token).id, slug = 'starter-board.html';
  const elements = [{ type: 'rectangle', id: 'first', x: 150, y: 120, width: 250, height: 180 }];
  store.putVersion(owner, slug, renderTyped('whiteboard', { title: 'Starter', elements }));
  await captureBoard();
  const open = async () => {
    await page.goto(base + '/pages/' + slug);
    await page.frameLocator('.page-frame').locator('canvas').first().waitFor();
    const frame = page.frames().find((f) => f.url().includes('embed='));
    await frame.waitForFunction(() => !!window.htmlServer.room.me() && window.boardAPI && !window.boardAPI.getAppState().viewModeEnabled);
    return frame;
  };
  const first = await open();
  const row = () => store.pageData(slug, owner, 'shared')[0];
  assert.equal(row().key, 'el/first');
  const write = page.waitForResponse((r) => r.request().method() === 'PUT' && r.url().endsWith('/data') && r.request().postDataJSON().items[0]?.value?.isDeleted);
  await first.locator('.excalidraw canvas').last().click({ position: { x: 300, y: 220 }, force: true });
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.press('Backspace');
  await write;
  assert.equal(row().value.isDeleted, true);
  await page.goto(base + '/docs');
  store.deletePageData(slug, owner, 'shared', 'el/first');
  const second = await open();
  assert.deepEqual(await second.evaluate(() => window.boardAPI.getSceneElements()), []);
  assert.equal(row(), undefined);
});

test('a whiteboard reconciles a conflicting move and fetches changes missed during reconnect', async () => {
  const { renderTyped } = await import('../src/types.js');
  const { roomHub } = await import('../src/rooms.js');
  const owner = store.userForToken(token).id, slug = 'shared-board.html';
  store.putVersion(owner, slug, renderTyped('whiteboard', { title: 'Planning' }));
  store.setPageData(slug, owner, 'shared', 'el/shape', { id: 'shape', type: 'rectangle', x: 0, y: 0, width: 60, height: 60 });
  await captureBoard();
  await page.goto(base + '/pages/' + slug);
  await page.frameLocator('.page-frame').locator('canvas').first().waitFor();
  const frame = page.frames().find((f) => f.url().includes('embed='));
  async function until(check, description) {
    const end = Date.now() + 8000;
    while (!check()) {
      if (Date.now() >= end) assert.fail(description);
      await new Promise((r) => setTimeout(r, 20));
    }
  }
  const row = () => store.pageData(slug, owner, 'shared', { key: 'el/shape' })[0];
  await frame.waitForFunction(() => !!window.htmlServer.room.me());
  await until(() => row()?.value.version > 0, 'the skeleton was not stored as a whole element');
  const before = row();
  let release;
  const gate = new Promise((r) => { release = r; });
  await page.route('**/data', async (route) => {
    if (route.request().method() === 'PUT') await gate;
    await route.continue();
  });
  const put = page.waitForRequest((r) => r.method() === 'PUT' && r.url().endsWith('/data'));
  await frame.evaluate(() => {
    const elements = window.boardAPI.getSceneElements().map((e) => ({ ...e, x: 80, version: e.version + 1, versionNonce: 10 }));
    window.boardAPI.updateScene({ elements });
  });
  const write = await put;
  assert.equal(write.postDataJSON().items[0].if_rev, before.rev);
  store.setPageData(slug, owner, 'shared', 'el/shape', { ...before.value, x: 40, version: before.value.version + 1, versionNonce: 20 });
  release();
  await until(() => row()?.value.x === 80, 'the winning move did not reach storage');
  assert.equal(row().value.versionNonce, 10);

  // Keep the next join waiting until two ordinary page data writes have landed.
  let resume;
  const reconnect = new Promise((r) => { resume = r; });
  await page.route('**/room-ticket', async (route) => { await reconnect; await route.continue(); });
  const ticket = page.waitForRequest('**/room-ticket');
  const id = store.find(slug).id, hub = roomHub(store);
  hub.connections(id)[0].socket.close(1012, 'restarting');
  await ticket;
  const other = { ...row().value, id: 'other', x: 120 };
  store.setPageDataBatch(slug, owner, 'shared', [{ key: 'el/shape', delete: true }, { key: 'el/other', value: other }]);
  resume();
  await frame.waitForFunction(() => window.boardAPI.getSceneElements().map((e) => e.id).join() === 'other');
  const embed = frame.url();
  await Promise.all([
    page.waitForEvent('framedetached', (f) => f === frame),
    frame.evaluate(() => { setTimeout(() => location.reload(), 0); }),
  ]);
  const board = page.frameLocator('.page-frame');
  await board.locator('canvas').first().waitFor();
  await until(() => hub.connections(id).length === 1, 'the reloaded board did not join');
  const current = page.frames().find((f) => f.url() === embed);
  await current.waitForFunction(() => window.htmlServer.room.me() && window.boardAPI?.getSceneElements().some((e) => e.id === 'other'));
  await page.goto(base + '/docs');
  await until(() => !hub.connections(id).length, 'room stayed open after the board left');
});

test('comment drafts follow their account, version and thread across review, the page bar and failed writes', async () => {
  const owner = store.userForToken(token), name = 'discussion.html', other = store.createUser('discussion-reader');
  for (const title of ['First', 'Second']) store.putVersion(owner.id, name, Buffer.from('<title>' + title + '</title>'));
  const [one, two] = ['First thread', 'Second thread'].map((text) => store.addComment(owner.id, name, text, 2));
  const reply = (id) => page.locator('[data-replyform="' + id + '"] textarea');
  const main = page.locator('#body');
  await page.goto(base + '/docs');
  await page.evaluate((t) => localStorage.setItem('artifact_token', t), other);
  await page.goto(base + '/review/' + name);
  await page.locator('#list [data-reply]').first().waitFor();
  assert.equal(await page.locator('#list [data-del], #list [data-resolve]').count(), 0);
  await main.fill('General thoughts');
  for (const { id } of [one, two]) {
    await page.locator('[data-reply="' + id + '"]').click();
    await reply(id).fill('Draft for ' + id);
  }
  await page.locator('#ver').selectOption('1');
  await page.locator('#ctitle', { hasText: 'Comments on v1' }).waitFor();
  assert.equal(await main.inputValue(), '');
  await main.fill('Only on one');
  await page.locator('#ver').selectOption('2');
  await reply(one.id).waitFor();
  assert.equal(await main.inputValue(), 'General thoughts');
  assert.equal(await reply(one.id).inputValue(), 'Draft for ' + one.id);
  await page.route('**/api/artifacts/discussion.html/comments', (route) => route.fulfill({
    status: 409, contentType: 'application/json', body: JSON.stringify({ error: 'Retry that reply' }),
  }), { times: 1 });
  const send = page.locator('#reply-' + one.id + ' button');
  await send.click();
  await page.locator('#comment-' + one.id + ' .err', { hasText: 'Retry that reply' }).waitFor();
  assert.equal(await page.locator('#err').textContent(), '');
  await send.click();
  await page.locator('#list .r .b', { hasText: 'Draft for ' + one.id }).waitFor();
  assert.equal(await reply(one.id).inputValue(), '');
  assert.equal(await reply(two.id).inputValue(), 'Draft for ' + two.id);
  assert.equal(await main.inputValue(), 'General thoughts');
  assert.equal(await page.locator('.r [data-del]').count(), 1);
  await page.goto(base + '/pages/' + name + '?bar=1&v=2#comments');
  await reply(two.id).waitFor();
  assert.equal(await reply(two.id).inputValue(), 'Draft for ' + two.id);
  assert.equal(await main.inputValue(), 'General thoughts');
  await page.evaluate((t) => localStorage.setItem('artifact_token', t), token);
  await page.reload();
  await page.locator('#list [data-resolve]').first().waitFor();
  assert.equal(await page.locator('#list [data-del]').count(), 3);
  assert.equal(await reply(two.id).inputValue(), '');
  assert.equal(await main.inputValue(), '');
});

test('open feedback previews unresolved threads and links back to the exact version without share keys', async () => {
  const owner = store.userForToken(token).id, name = 'feedback/decisions.md';
  const put = (text) => store.putVersion(owner, name, Buffer.from('# ' + text), { visibility: 'private' });
  put('Version one');
  const share = store.describe(name, owner).share_url;
  const original = store.addComment(owner, name, 'Check growth ' + base + share, 1);
  const reply = store.addComment(owner, name, 'What about Friday?', 1, original.id);
  const closed = store.addComment(owner, name, 'Already handled', 1);
  store.addComment(owner, name, 'Closed reply', 1, closed.id);
  store.resolveComment(owner, closed.id, true);
  put('Decisions');
  store.addComment(owner, name, 'Check totals', 2);
  await page.setViewportSize({ width: 375, height: 812 });
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await page.goto(base + '/docs');
  await page.evaluate((t) => localStorage.setItem('artifact_token', t), token);
  await page.goto(base + '/review/' + name);
  await page.getByRole('button', { name: 'Copy open feedback' }).click();
  const preview = page.getByLabel('Feedback preview');
  await preview.waitFor();
  const text = await preview.inputValue();
  assert.ok(await preview.evaluate((el) => el.scrollHeight > el.clientHeight && el.scrollTop === 0),
    'a long feedback preview starts at its heading');
  const link = base + '/review/' + name + '?v=1#comment-' + original.id;
  for (const expected of ['Decisions', name, link, 'Thread #' + original.id + ' · v1 · stale', 'Reply #' + reply.id, 'browser-owner', 'What about Friday?', 'Check totals']) {
    assert.ok(text.includes(expected), expected);
  }
  assert.ok(!text.includes(share.slice(3)));
  assert.doesNotMatch(text, /Already handled|Closed reply/);
  await page.getByRole('button', { name: 'Copy text' }).click();
  await page.getByText('Feedback copied.').waitFor();
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), text);
  put('Version three');
  await page.goto(link);
  await page.waitForFunction((id) => document.activeElement.id === 'comment-' + id, original.id);
  assert.equal(page.url(), link);
  assert.equal(await page.locator('#ver').inputValue(), '1');
  await page.locator('[data-reply="' + original.id + '"]').click();
  await page.locator('#reply-' + original.id + ' textarea').fill('Still on one');
  await page.locator('#reply-' + original.id + ' button').click();
  await page.locator('.r .b', { hasText: 'Still on one' }).waitFor();
  assert.equal(store.comments(name, owner, 1).at(-1).parent, original.id);
});

test('a heart count agrees with its pressed state when a cached card comes back', async () => {
  const name = 'meadowlark.html';
  store.putVersion(store.userForToken(token).id, name, Buffer.from('<title>Meadowlark</title>'));
  await page.addInitScript((t) => { if (window === window.top) localStorage.setItem('artifact_token', t); }, token);
  await page.goto(base + '/?q=Meadowlark');
  const card = page.locator('.card[data-slug="meadowlark.html"]:visible');
  await card.locator('button.heart').click();
  await card.locator('button[aria-pressed=true]').waitFor();
  for (const q of ['Alpha', 'Beta', 'Meadowlark']) {
    await page.locator('#q').fill(q);
    await page.locator('.card:visible h2 mark', { hasText: q }).first().waitFor();
  }
  assert.equal(await card.locator('button.heart').getAttribute('aria-pressed'), 'true');
  assert.equal(await card.locator('.heart-count').textContent(), '1');
  await card.locator('button.heart').click();
  await card.locator('button[aria-pressed=false]').waitFor();
  assert.equal(store.describe(name).hearts, 0);
});

test('comments on particular words: a selection is quoted, the page marks it, and each leads to the other', async () => {
  const owner = store.userForToken(token).id;
  store.putVersion(owner, 'quoted.html', Buffer.from('<title>Quoted</title><h1>Plan</h1><p id="a">We leave on Friday morning.</p><p id="b">We leave on <b>Saturday</b> night instead.</p>'));
  // One from an agent, by its words alone, with what follows them to tell the second "We leave on" from the first.
  store.addComment(owner, 'quoted.html', 'Which Saturday?', undefined, undefined, { quote: 'We leave on', suffix: ' Saturday' });
  await page.goto(base + '/docs');
  await page.evaluate((t) => localStorage.setItem('artifact_token', t), token);
  await page.goto(base + '/pages/quoted.html?bar=1');
  const frame = page.frameLocator('.page-frame');
  await frame.locator('#a').waitFor();
  const inner = () => page.frames().find((f) => f.url().includes('embed=bar'));
  const marked = () => inner().evaluate(() => [...(CSS.highlights.get('html-server-quote') ?? [])].map((r) => [r.toString(), r.startContainer.parentElement.id]));
  await assert.doesNotReject(page.waitForFunction(() => document.querySelector('#page-comments-btn span').textContent === 'Comments (1)'));
  await inner().waitForFunction(() => CSS.highlights.get('html-server-quote')?.size === 1);
  assert.deepEqual(await marked(), [['We leave on', 'b']]); // the second one, by its suffix

  // Select words in the page: the form quotes them, and the comment keeps them.
  await page.click('#page-comments-btn');
  await inner().evaluate(() => {
    const text = document.querySelector('#a').firstChild, range = document.createRange();
    range.setStart(text, text.nodeValue.indexOf('Friday')); range.setEnd(text, text.nodeValue.indexOf('Friday') + 'Friday morning'.length);
    getSelection().removeAllRanges(); getSelection().addRange(range);
  });
  await page.locator('#quoting:not([hidden]) q', { hasText: 'Friday morning' }).waitFor();
  for (const scheme of ['light', 'dark']) {
    await page.emulateMedia({ colorScheme: scheme });
    const axe = await new AxeBuilder({ page }).include('#page-comments').analyze();
    assert.deepEqual(axe.violations.map((v) => `${scheme}: ${v.id} ${v.nodes.map((n) => n.html.slice(0, 120)).join(' | ')}`), []);
  }
  await page.fill('#body', 'Too early');
  await page.click('#new button:not([type])');
  const card = page.locator('#list .c', { hasText: 'Too early' });
  await card.locator('.quote q', { hasText: 'Friday morning' }).waitFor();
  assert.equal(await page.locator('#quoting').isHidden(), true);
  const saved = store.comments('quoted.html', owner).find((c) => c.body === 'Too early');
  assert.deepEqual(saved.anchor, { quote: 'Friday morning', prefix: 'PlanWe leave on ', suffix: '.We leave on Saturday night inst' });
  await inner().waitForFunction(() => CSS.highlights.get('html-server-quote')?.size === 2);

  // The card shows its words on the page; the words on the page lead back to the card.
  await card.locator('.quote').click();
  await inner().waitForFunction(() => [...(CSS.highlights.get('html-server-quote-shown') ?? [])][0]?.toString() === 'Friday morning');
  await page.click('#page-comments-btn'); // closed
  assert.equal(await page.locator('#page-comments').isHidden(), true);
  await frame.locator('#b').click({ position: { x: 20, y: 8 } }); // on "We leave on"
  await page.locator('#page-comments:not([hidden])').waitFor();
  assert.match(await page.evaluate(() => document.activeElement.textContent), /Which Saturday\?/);

  // A reply quotes nothing, a resolved comment is no longer marked, and words a later version dropped are said to be gone.
  await page.locator('#list .c', { hasText: 'Which Saturday?' }).locator('[data-resolve]').click();
  await inner().waitForFunction(() => CSS.highlights.get('html-server-quote')?.size === 1);
  store.putVersion(owner, 'quoted.html', Buffer.from('<title>Quoted</title><p>We leave on Sunday.</p>'));
  store.addComment(owner, 'quoted.html', 'Still Friday?', undefined, undefined, 'Friday morning');
  await page.goto(base + '/pages/quoted.html?bar=1#comments');
  await page.reload(); // the address differs only by its fragment
  await page.locator('#list .quote.gone', { hasText: 'Friday morning' }).waitFor();
});

test('limited links: the owner makes one on the review page or in the page bar, copies it, and revokes it; it asks its password', async () => {
  const owner = store.userForToken(token).id;
  store.putVersion(owner, 'handout.html', Buffer.from('<title>Handout</title><p>For Sam only</p>'), { visibility: 'private' });
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await page.goto(base + '/docs');
  await page.evaluate((t) => localStorage.setItem('artifact_token', t), token);
  // A private page has no bar in a tab that sends no token: its owner reviews it, signed in by this browser's saved token.
  await page.goto(base + '/review/handout.html');
  await page.locator('#share-links:not([hidden])').click();
  const dialog = page.locator('dialog.link-dialog[open]');
  await dialog.locator('.link-list', { hasText: 'None yet.' }).waitFor();
  for (const scheme of ['light', 'dark']) {
    await page.emulateMedia({ colorScheme: scheme });
    const axe = await new AxeBuilder({ page }).include('dialog.link-dialog').analyze();
    assert.deepEqual(axe.violations.map((v) => `${scheme}: ${v.id} ${v.nodes.map((n) => n.html.slice(0, 100)).join(' | ')}`), []);
  }
  // No limit at all is the page's own share link, not one of these.
  await dialog.locator('select[name="expires"]').selectOption('');
  await dialog.locator('button[type="submit"]').click();
  await dialog.locator('.move-error', { hasText: 'Choose a limit' }).waitFor();
  await dialog.locator('select[name="expires"]').selectOption('1d');
  await dialog.locator('input[name="password"]').fill('for sam');
  await dialog.locator('input[name="views"]').fill('3');
  await dialog.locator('button[type="submit"]').click();
  await dialog.locator('.link-made:not([hidden])').waitFor();
  const url = await dialog.locator('input[name="made"]').inputValue();
  assert.match(url, new RegExp(`^${base}/v/[\\w-]{24}$`));
  await dialog.locator('.link-list li', { hasText: '0 of 3 views · password' }).waitFor();
  await dialog.locator('[data-copy]').click();
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), url);

  // Someone with the link, signed in nowhere: the password first, then the page.
  const guest = await browser.newContext();
  const tab = await guest.newPage();
  const first = await tab.goto(url);
  assert.equal(first.status(), 401);
  await tab.locator('#link-password').fill('wrong');
  await tab.locator('button[type="submit"]').click();
  await tab.locator('.err', { hasText: 'That password is not right.' }).waitFor();
  const axe = await new AxeBuilder({ page: tab }).analyze();
  assert.deepEqual(axe.violations.map((v) => `${v.id} ${v.nodes.map((n) => n.html.slice(0, 100)).join(' | ')}`), []);
  await tab.locator('#link-password').fill('for sam');
  await tab.locator('button[type="submit"]').click();
  await tab.locator('p', { hasText: 'For Sam only' }).waitFor();

  // Revoked, it's gone from the list and opens nothing.
  await dialog.locator('[data-revoke]').click();
  await dialog.locator('.link-list', { hasText: 'None yet.' }).waitFor();
  assert.equal((await tab.goto(url)).status(), 404);
  await guest.close();
  await dialog.locator('[data-cancel]').click();
  await page.locator('dialog.link-dialog').waitFor({ state: 'detached' });

  // A public page's bar has it in the menu, for its owner.
  store.putVersion(owner, 'open-handout.html', Buffer.from('<title>Open handout</title><p>For all</p>'));
  await page.goto(base + '/pages/open-handout.html?bar=1');
  await page.locator('#page-menu-btn').click();
  await page.locator('#page-menu [data-act="links"]:not([hidden])').click();
  await page.locator('dialog.link-dialog[open] .link-list', { hasText: 'None yet.' }).waitFor();
});

test('who is reading: a page that asks only that learns the reader, and whether the page is theirs; it keeps no data', async () => {
  const owner = store.userForToken(token).id;
  const reader = store.createUser('reader-two');
  store.putVersion(owner, 'whoami.html', Buffer.from(`<!doctype html><title>Who am I</title><meta name="html-server-viewer">
<p id="who">asking</p><p id="data"></p>
<script>
document.getElementById('data').textContent = String(window.htmlServer.data.available);
window.htmlServer.viewer().then((v) => { document.getElementById('who').textContent = JSON.stringify(v); });
</script>`));
  const who = page.frameLocator('.page-frame').locator('#who');
  const answer = async () => { await who.filter({ hasNotText: 'asking' }).waitFor(); return JSON.parse(await who.textContent()); };
  await page.goto(base + '/pages/whoami.html');
  await page.evaluate(() => localStorage.removeItem('artifact_token'));
  await page.reload();
  assert.equal(await answer(), null);
  assert.equal(await page.frameLocator('.page-frame').locator('#data').textContent(), 'false');
  await page.evaluate((t) => localStorage.setItem('artifact_token', t), reader);
  await page.reload();
  assert.deepEqual(await answer(), { name: 'reader-two', owner: false, editor: false });
  await page.evaluate((t) => localStorage.setItem('artifact_token', t), token);
  await page.reload();
  assert.deepEqual(await answer(), { name: 'browser-owner', owner: true, editor: true });
  // The page can't keep data by asking only who reads it.
  const frame = page.frames().find((f) => f.url().includes('whoami.html') && f.url().includes('embed='));
  await assert.rejects(frame.evaluate(() => window.htmlServer.data.set('x', 1)), /keeps no data/);
  // Alone there is nobody to ask.
  await page.goto(base + '/pages/whoami.html?raw=1');
  await page.locator('#who', { hasText: 'null' }).waitFor();
});

test('Share lists who can open the page and what they may do, and follows changes to it', async () => {
  const owner = store.userForToken(token).id, slug = 'plans/shared.html';
  const tokens = Object.fromEntries(['share-viewer', 'share-editor', 'share-member'].map((name) => [name, store.createUser(name)]));
  store.putVersion(owner, slug, Buffer.from('<title>Shared plan</title><p>Plan</p>'), { visibility: 'private' });
  store.setCollaborator(owner, slug, 'share-viewer', 'viewer');
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await page.goto(base + '/docs');
  // A saved token opens a private or team page in Review; the page bar has the public one.
  const as = async (who, at = '/review/' + slug) => {
    await page.evaluate((t) => { if (t) localStorage.setItem('artifact_token', t); else localStorage.removeItem('artifact_token'); }, who);
    await page.goto(base + at);
    await page.locator('#page-share-btn, #share-page').click();
    await dialog.locator('li').first().waitFor();
  };
  const dialog = page.getByRole('dialog', { name: 'Share “Shared plan”' });
  const rows = () => dialog.locator('li').evaluateAll((items) => items.map((li) => [li.firstChild.firstChild.textContent,
    li.querySelector('select')?.selectedOptions[0].textContent ?? li.lastChild.textContent].join(': ')));
  const copied = () => page.evaluate(() => navigator.clipboard.readText());

  // The owner of a private page: everyone invited, and the link that needs no invitation.
  await as(token);
  assert.deepEqual(await rows(), ['browser-owner: Owner', 'share-viewer: Can read', 'Anyone with the share link: Can read']);
  await dialog.getByRole('button', { name: 'Copy link', exact: true }).click();
  await dialog.getByText('Share link copied. Anyone who has it can read this page.').waitFor();
  assert.equal(await copied(), base + store.describe(slug, owner).share_url);
  const audit = await new AxeBuilder({ page }).include('dialog[open]').withTags(['wcag2a', 'wcag2aa', 'wcag21aa']).analyze();
  assert.deepEqual(audit.violations.map((v) => [v.id, v.nodes.map((n) => n.target)]), []);

  // Inviting someone and making a limited link from here both show up in the list.
  await dialog.getByLabel('Username to invite').fill('share-editor');
  await dialog.getByRole('combobox', { name: 'Role', exact: true }).selectOption('editor');
  await page.keyboard.press('Tab');
  await dialog.getByLabel('Username to invite').press('Enter'); // Invite, not Done
  await dialog.getByText('share-editor is invited: can edit.').waitFor();
  await dialog.locator('li', { hasText: 'share-editor' }).waitFor();
  await dialog.getByRole('button', { name: 'Limited links…' }).click();
  await page.locator('dialog.link-dialog button[type=submit]').click();
  await page.locator('dialog.link-dialog .link-made:not([hidden])').waitFor();
  await page.locator('dialog.link-dialog [data-cancel]').click();
  await dialog.locator('li', { hasText: '1 active' }).waitFor();
  assert.deepEqual(await rows(), ['browser-owner: Owner', 'share-editor: Can edit', 'share-viewer: Can read',
    'Anyone with the share link: Can read', 'Anyone with a limited link: Can read']);
  await page.setViewportSize({ width: 375, height: 812 });
  assert.ok(await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth));
  await page.setViewportSize({ width: 1280, height: 900 });

  // Someone invited learns neither who else is nor the owner's link.
  await as(tokens['share-viewer']);
  assert.deepEqual(await rows(), ['browser-owner: Owner', 'You: Can read']);
  await dialog.getByText('Only browser-owner can see who else has access.').waitFor();
  assert.equal(await dialog.getByLabel('Username to invite').isVisible(), false);
  assert.equal(await dialog.getByRole('button', { name: 'Limited links…' }).isVisible(), false);
  await dialog.getByRole('button', { name: 'Copy link', exact: true }).click();
  await dialog.getByText('It opens only for people with access.').waitFor();
  assert.equal(await copied(), `${base}/${slug}`);

  // A team's page: its members. The invitations are suspended, so they are not listed; the links still work.
  const admin = store.userForToken(token);
  store.createTeam(admin, 'share-team');
  for (const name of ['browser-owner', 'share-member']) store.setTeamMember(admin, 'share-team', name);
  store.setVisibility(owner, slug, 'team', 'share-team');
  await as(token);
  assert.deepEqual(await rows(), ['browser-owner: Owner', 'share-member: Can edit', 'Site admins: Can read',
    'Anyone with the share link: Can read', 'Anyone with a limited link: Can read']);

  // Public: a guest sees that everyone can read it, and the team without its members.
  store.setVisibility(owner, slug, 'public');
  await as(null, `/pages/${slug}?bar=1`);
  assert.deepEqual(await rows(), ['browser-owner: Owner', 'Members of share-team: Can edit', 'Everyone: Can read']);
  store.setEditing('open');
  try {
    await as(null, `/pages/${slug}?bar=1`);
    assert.ok((await rows()).includes('Anyone signed in: Can edit'));
  } finally { store.setEditing('owner'); }
});

test('in Share the owner changes who can open the page and resets its link, after being asked', async () => {
  const admin = store.userForToken(token), owner = admin.id, slug = 'plans/audience.html';
  store.putVersion(owner, slug, Buffer.from('<title>Audience</title><p>Plan</p>'), { visibility: 'private' });
  store.createUser('audience-guest');
  store.setCollaborator(owner, slug, 'audience-guest', 'editor');
  store.createTeam(admin, 'audience-team');
  store.createTeam(admin, 'audience-others'); // an admin sees it, but isn't in it
  store.setTeamMember(admin, 'audience-team', 'browser-owner');
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await page.goto(base + '/docs');
  await page.evaluate((t) => localStorage.setItem('artifact_token', t), token);
  await page.goto(base + '/review/' + slug);
  await page.locator('#share-page').click();
  const dialog = page.getByRole('dialog', { name: 'Share “Audience”' });
  const audience = dialog.getByRole('combobox', { name: 'Who can access' });
  const link = () => store.describe(slug, owner).share_url;
  let asked;
  const question = page.locator('dialog.ask-dialog');
  const answer = async (yes) => {
    asked = await question.innerText();
    await question.locator(yes ? 'button.primary' : 'button:not(.primary)').click();
    await question.waitFor({ state: 'detached' });
  };
  await audience.waitFor();
  const options = await audience.locator('option').allTextContents();
  assert.ok(options.includes('Team · audience-team') && !options.includes('Team · audience-others'));

  // Refused, nothing changes. Escape refuses too, and leaves Share open.
  await audience.selectOption('public');
  const scan = await new AxeBuilder({ page }).include('dialog.ask-dialog').withTags(['wcag2a', 'wcag2aa', 'wcag21aa']).analyze();
  assert.deepEqual(scan.violations.map((v) => [v.id, v.nodes.map((n) => n.target)]), []);
  await page.keyboard.press('Escape');
  await question.waitFor({ state: 'detached' });
  assert.deepEqual([await dialog.isVisible(), await audience.inputValue()], [true, 'private']);
  const first = link();
  store.createShareLink(owner, slug, { expiresIn: 3600 });
  await dialog.getByRole('button', { name: 'Reset share link' }).click();
  await answer(false);
  assert.equal(link(), first);
  await audience.selectOption('public');
  await answer(false);
  assert.match(asked, /Everyone who can reach this site[^]*roles you gave people by name are paused/);
  assert.equal(await audience.inputValue(), 'private');
  assert.match(asked, /Make this page public\?[^]*Private[^]*Public/);
  assert.equal(store.describe(slug, owner).visibility, 'private');

  // Reset: the old link and the limited one stop, and Copy link gives the new one.
  await dialog.getByRole('button', { name: 'Reset share link' }).click();
  await answer(true);
  await dialog.getByText('Share link reset.').waitFor();
  assert.notEqual(link(), first);
  assert.equal(store.shareLinks(owner, slug).length, 0);
  assert.equal(await dialog.locator('li', { hasText: 'limited link' }).count(), 0);
  assert.equal((await page.request.get(base + first)).status(), 404);
  await dialog.getByRole('button', { name: 'Copy link', exact: true }).click();
  await dialog.getByText('Share link copied.').waitFor();
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), base + link());

  // A team, then everyone: Review keeps up behind the dialog.
  await audience.selectOption('team:audience-team');
  await answer(true);
  await dialog.getByText('Shared with audience-team.').waitFor();
  assert.ok(!/stop working/.test(asked));
  assert.deepEqual((({ visibility, team }) => [visibility, team])(store.describe(slug, owner)), ['team', 'audience-team']);
  assert.equal(await dialog.getByLabel('Username to invite').isVisible(), false); // only a private page has invitations
  const audit = await new AxeBuilder({ page }).include('dialog[open]').withTags(['wcag2a', 'wcag2aa', 'wcag21aa']).analyze();
  assert.deepEqual(audit.violations.map((v) => [v.id, v.nodes.map((n) => n.target)]), []);
  await audience.selectOption('public');
  await answer(true);
  await dialog.getByText('This page is now public.').waitFor();
  assert.equal(await dialog.getByRole('button', { name: 'Reset share link' }).count(), 0);

  // Back to private from the page bar: its own Copy link must not hand out the public address or a dead link.
  await page.goto(`${base}/pages/${slug}?bar=1`);
  await page.locator('#page-share-btn').click();
  await audience.waitFor();
  const open = link();
  await audience.selectOption('private');
  await answer(true);
  await dialog.getByText('This page is now private.').waitFor();
  assert.match(asked, /share link and any limited links will stop working/);
  assert.notEqual(link(), open);
  await dialog.locator('li', { hasText: 'audience-guest' }).waitFor();
  await dialog.getByRole('button', { name: 'Done' }).click();
  await page.locator('#page-menu-btn').click();
  await page.getByRole('menuitem', { name: 'Copy link' }).click();
  await page.locator('.page-bar-status', { hasText: 'Link copied' }).waitFor();
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), base + link());
});

test('typing in Share suggests people to invite, by keyboard or pointer, and Escape closes only the list', async () => {
  const owner = store.userForToken(token).id, slug = 'plans/suggest.html';
  store.putVersion(owner, slug, Buffer.from('<title>Suggest</title><p>Plan</p>'), { visibility: 'private' });
  for (const name of ['typed-anna', 'typed-ben']) store.createUser(name);
  await page.goto(base + '/docs');
  await page.evaluate((t) => localStorage.setItem('artifact_token', t), token);
  await page.goto(base + '/review/' + slug);
  await page.locator('#share-page').click();
  const dialog = page.getByRole('dialog', { name: 'Share “Suggest”' });
  const user = dialog.getByRole('combobox', { name: 'Username to invite' });
  const list = dialog.getByRole('listbox', { name: 'People to invite' }), options = list.getByRole('option');
  await user.pressSequentially('typed');
  await options.nth(1).waitFor();
  assert.deepEqual(await options.allTextContents(), ['typed-anna', 'typed-ben']);
  const audit = await new AxeBuilder({ page }).include('dialog[open]').withTags(['wcag2a', 'wcag2aa', 'wcag21aa']).analyze();
  assert.deepEqual(audit.violations.map((v) => [v.id, v.nodes.map((n) => n.target)]), []);
  if (process.env.SUGGEST_SHOT) await page.screenshot({ path: process.env.SUGGEST_SHOT });
  await user.press('Escape');
  await list.waitFor({ state: 'hidden' });
  assert.equal(await dialog.isVisible(), true);

  // Arrows choose, Enter fills the field, and a second Enter invites.
  await user.press('-');
  await options.nth(1).waitFor();
  await user.press('ArrowDown'); await user.press('ArrowDown');
  assert.equal(await user.getAttribute('aria-activedescendant'), await options.nth(1).getAttribute('id'));
  await user.press('Enter');
  assert.equal(await user.inputValue(), 'typed-ben');
  assert.deepEqual(store.collaborators(owner, slug), []);
  await user.press('Enter');
  await dialog.getByLabel('Role for typed-ben').waitFor();

  // Someone already invited is no longer suggested. A click picks too.
  await user.pressSequentially('typed');
  await options.first().waitFor();
  assert.deepEqual(await options.allTextContents(), ['typed-anna']);
  await options.first().click();
  assert.equal(await user.inputValue(), 'typed-anna');
  await list.waitFor({ state: 'hidden' });
  await user.press('Escape');
  await dialog.waitFor({ state: 'detached' });
});

test('named access in Share lets only the owner invite, change roles and revoke', async () => {
  const slug = 'team/invites.md', name = 'browser-guest';
  const owner = store.userForToken(token).id;
  store.putVersion(owner, slug, Buffer.from('# Invitations'), { visibility: 'private' });
  store.createUser(name);
  await page.addInitScript((t) => { if (top === window) localStorage.setItem('artifact_token', t); }, token);
  await page.goto(base + '/review/' + slug);
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await page.locator('#share-page').click();
  const dialog = page.getByRole('dialog', { name: 'Share “Invitations”' });
  const username = dialog.getByLabel('Username to invite'), invite = dialog.getByRole('button', { name: 'Invite', exact: true });
  await username.fill('missing-account');
  await invite.click();
  await dialog.getByText(/no such user/i).waitFor();
  assert.equal(await username.inputValue(), 'missing-account');
  await username.fill(name);
  await dialog.getByRole('combobox', { name: 'Role', exact: true }).selectOption('commenter');
  await invite.click();
  const role = dialog.getByLabel('Role for ' + name);
  await role.waitFor();
  assert.equal(await role.inputValue(), 'commenter');
  for (const user of ['browser-reader', 'browser-second-editor']) {
    store.createUser(user);
    store.setCollaborator(owner, slug, user, 'viewer');
  }
  await role.selectOption('editor');
  await dialog.getByText(name + ' is invited: can edit.').waitFor();
  assert.equal(await role.evaluate((el) => el === document.activeElement), true);
  await dialog.getByRole('button', { name: 'Copy link for invited people' }).click();
  await dialog.getByText('It opens only for invited people, signed in.').waitFor();
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), base + '/review/' + slug);
  assert.equal(store.collaborators(owner, slug)[0].role, 'editor');
  await page.setViewportSize({ width: 375, height: 812 });
  assert.ok(await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth));
  await dialog.getByLabel('Role for browser-reader').waitFor();
  assert.ok(await dialog.evaluate((el) => {
    const actions = el.querySelector('.move-buttons').getBoundingClientRect();
    return actions.top > 0 && actions.bottom <= el.getBoundingClientRect().bottom;
  }), 'the copy and close actions should stay in the dialog on mobile');
  const audit = await new AxeBuilder({ page }).include('dialog[open]').withTags(['wcag2a', 'wcag2aa', 'wcag21aa']).analyze();
  assert.deepEqual(audit.violations.map((v) => [v.id, v.nodes.map((n) => n.target)]), []);
  await dialog.getByRole('button', { name: 'Remove ' + name }).click();
  await role.waitFor({ state: 'detached' });
  assert.deepEqual(store.collaborators(owner, slug).map((u) => u.name), ['browser-reader', 'browser-second-editor']);
  await dialog.getByRole('button', { name: 'Done' }).click();
  assert.equal(await dialog.isVisible(), false);
});

test('named reviewers see sandboxed current and older pages and only actions their role permits', async () => {
  const slug = 'team/review.html', name = 'browser-reviewer', guest = store.createUser(name);
  const owner = store.userForToken(token).id;
  store.putVersion(owner, slug, Buffer.from('<title>Progress</title><p>First round</p>'), { visibility: 'private' });
  const { share_url } = store.describe(slug, owner, { summary: true });
  store.putVersion(owner, slug, Buffer.from(`<title>Progress</title><p>Second round</p>
    <script>try{document.body.append(parent.document.title)}catch{document.body.append('Blocked parent.')}
    try{document.body.append(localStorage.artifact_token)}catch{document.body.append('Blocked storage.')}</script>`));
  store.addComment(owner, slug, 'Please check.');
  store.setCollaborator(owner, slug, name, 'viewer');
  await page.addInitScript((t) => { if (top === window) localStorage.setItem('artifact_token', t); }, guest);
  await page.goto(base + '/review/' + slug);
  const frame = page.frameLocator('#frame');
  await frame.getByText('Second round', { exact: true }).waitFor();
  assert.match(await frame.locator('body').innerText(), /Blocked parent\.Blocked storage\./);
  assert.ok(!(await page.content()).includes(share_url.slice(3)));
  await page.getByText('Please check.').waitFor();
  for (const id of ['share-links', 'move-page', 'new', 'mark-reviewed']) assert.equal(await page.locator('#' + id).isVisible(), false, id);
  assert.equal(await page.locator('#list button').count(), 0);
  await page.locator('#ver').selectOption('1');
  await frame.getByText('First round').waitFor();
  assert.equal(await page.locator('#restore').isVisible(), false);
  const [tab] = await Promise.all([context.waitForEvent('page'), page.locator('#open').click()]);
  await tab.frameLocator('#frame').getByText('First round').waitFor({ timeout: 5000 });
  await tab.close();
  store.setCollaborator(owner, slug, name, 'commenter');
  await page.goto(base + '/review/' + slug);
  const mark = page.getByRole('button', { name: 'Mark reviewed' });
  await mark.waitFor();
  await page.locator('#body').fill('One question');
  await page.locator('#new button[type=submit], #new button:not([type])').click();
  await page.getByText('One question').waitFor();
  await mark.waitFor({ state: 'hidden' });
  page.once('dialog', (dialog) => dialog.accept());
  await page.locator('[data-del]').click();
  await mark.waitFor({ timeout: 3000 });
  await mark.click();
  await mark.waitFor({ state: 'hidden' });
  assert.equal(store.describe(slug, store.userForToken(guest).id).needs_review, false);
  await page.getByRole('button', { name: 'Reply', exact: true }).click();
  assert.equal(await page.locator('[data-resolve], [data-del]').count(), 0);
  await page.getByPlaceholder('Reply').fill('Looks good');
  await page.locator('[data-replyform] button').click();
  await page.getByText('Looks good').waitFor();
  assert.equal(await page.locator('[data-del]').count(), 1);
  store.setCollaborator(owner, slug, name, 'editor');
  await page.goto(base + '/review/' + slug + '?v=1');
  await page.locator('#restore').waitFor();
  await page.locator('#hist').click();
  await page.locator('#history').getByText(/owned by browser-owner/).waitFor();
  store.revokeCollaborator(owner, slug, name);
  await page.locator('#ver').selectOption('2');
  await page.locator('#err').filter({ hasText: /no such artifact/i }).waitFor();
  assert.equal(await page.locator('#frame').count(), 0);
  assert.equal(await page.locator('#history').textContent(), '');
  assert.equal(await page.locator('#new').isVisible(), false);
});

test('Shared with me and Needs my review keep the active account and scope across searches and history', async () => {
  const owner = store.userForToken(token).id, name = 'browser-invitee', guest = store.createUser(name);
  const mine = store.userForToken(guest).id, slug = 'drawings/lunar.md';
  store.putVersion(owner, slug, Buffer.from('---\ntags: [horizon]\n---\n# Lunar route\n\nSite survey'), { visibility: 'private' });
  store.putVersion(owner, 'reference.md', Buffer.from('# Lunar chart'), { visibility: 'private' });
  store.putVersion(mine, 'notes-for-me.md', Buffer.from('# Lunar secret'), { visibility: 'private' });
  store.setCollaborator(owner, slug, name, 'commenter');
  store.setCollaborator(owner, 'reference.md', name, 'viewer');
  await page.goto(base + '/');
  await page.getByRole('link', { name: 'Shared with me', exact: true }).click();
  assert.equal(await page.locator('#results .card').count(), 0);
  await page.locator('#scope-signin button').click();
  await page.getByLabel('Sign in with your token').fill(guest);
  await page.locator('[data-token-form] button').click();
  const cards = page.locator('#results .card:visible'), current = cards.filter({ hasText: 'Lunar route' });
  await current.getByText(/commenter/i).first().waitFor();
  assert.equal(await cards.count(), 2);
  await current.frameLocator('iframe').getByText('Site survey').waitFor();
  await page.locator('#sort').selectOption('title');
  await page.locator('#q').fill('Lunar');
  await page.locator('#count').filter({ hasText: '2 matches' }).waitFor();
  assert.equal(new URL(page.url()).searchParams.get('scope'), 'shared');
  await page.locator('details.filters:not(.types) summary').click();
  await page.locator('.chips').getByRole('link', { name: /Horizon/ }).click();
  await page.locator('#count').filter({ hasText: '1 match' }).waitFor();
  assert.equal(new URL(page.url()).searchParams.get('scope'), 'shared');
  await page.getByRole('link', { name: 'Needs my review', exact: true }).click();
  await current.waitFor();
  assert.equal(await cards.count(), 1);
  assert.equal(new URL(page.url()).searchParams.get('scope'), 'review');
  await current.getByRole('link', { name: /History of/ }).click();
  await page.locator('#history').getByText(/owned by browser-owner/).waitFor();
  await page.getByRole('button', { name: 'Mark reviewed' }).click();
  await page.locator('#mark-reviewed').waitFor({ state: 'hidden' });
  await page.goto(base + '/?scope=review');
  await page.getByText(/No pages need your review/).waitFor();
  await page.goto(base + '/docs');
  await page.keyboard.press('Control+k');
  await page.locator('.search-modal input').fill('route');
  await page.locator('.search-results a').filter({ hasText: 'Lunar route' }).click();
  await page.frameLocator('#frame').getByText('Site survey').waitFor();
  store.revokeCollaborator(owner, slug, name);
  await page.goto(base + '/?scope=shared');
  await cards.filter({ hasText: 'Lunar chart' }).waitFor();
  assert.equal(await current.count(), 0);
  assert.equal(await page.locator('.chips').getByText(/Horizon/).count(), 0);
  await page.setViewportSize({ width: 375, height: 812 });
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
});

test('Shared with me shows a private SQL thumbnail without starting a worker or downloading the runtime', async () => {
  const slug = 'reports/shop.html', reader = store.createUser('shop-reader');
  const { typeNamed } = await import('../src/types.js');
  const response = await fetch(base + '/api/artifacts/' + slug + '/content?visibility=private', {
    method: 'PUT', headers: { Authorization: 'Bearer ' + token },
    body: JSON.stringify({ type: 'sql', content: typeNamed('sql').example }),
  });
  assert.equal(response.status, 201);
  store.setCollaborator(store.userForToken(token).id, slug, 'shop-reader', 'viewer');
  await page.addInitScript((t) => { if (top === window) localStorage.setItem('artifact_token', t); }, reader);
  const external = [];
  await page.route('https://**/*', (route) => { external.push(route.request().url()); return route.abort(); });
  await page.goto(base + '/?scope=shared');
  const card = page.frameLocator('.card[data-slug="reports/shop.html"] iframe');
  await card.locator('#statusText').filter({ hasText: /Preview|Offline/ }).waitFor();
  assert.deepEqual(external, []);
  assert.equal(await card.locator('#statusText').textContent(), 'Preview');
  assert.equal(await card.locator('#studio').evaluate((el) => el.inert), true);
});

test('private bookmarks use the browser account, clear on sign-out in another tab and never carry credentials', async () => {
  const owner = store.userForToken(token).id;
  const name = 'bookmarks-reader', slug = 'plans/Private.html', guest = store.createUser(name);
  store.putVersion(owner, slug, Buffer.from('<title>Old heading</title><p>Archived plan</p>'), { visibility: 'private' });
  const pageInfo = store.describe(slug, owner, { summary: true });
  store.putVersion(owner, slug, Buffer.from('<title>Team planning</title><p>Current plan</p>'));
  store.setCollaborator(owner, slug, name, 'viewer');
  await page.goto(base + '/docs');
  await page.evaluate((value) => localStorage.setItem('artifact_token', value), guest);
  const requests = [];
  page.on('request', (request) => requests.push(request.url()));
  await page.goto(base + '/pages/' + slug + '?v=1');
  await page.frameLocator('#frame').getByText('Archived plan').waitFor();
  await page.goto(base + '/' + slug);
  await page.frameLocator('#frame').getByText('Current plan').waitFor();
  await page.goto(base + '/history/' + slug);
  await page.locator('#history').getByText(/owned by browser-owner/).waitFor();
  const other = await context.newPage();
  await other.goto(base + '/?scope=shared');
  await other.getByText('Team planning', { exact: true }).first().waitFor({ timeout: 5000 });
  await other.locator('.user-menu-btn').first().click();
  await other.locator('[data-sign-out]').first().click({ timeout: 5000 });
  await page.locator('#err').filter({ hasText: 'no such artifact' }).waitFor();
  assert.equal(await page.locator('#history').textContent(), '');
  assert.equal(await page.locator('#frame').count(), 0);
  await other.locator('#scope-signin button').waitFor({ timeout: 5000 });
  assert.equal(await other.locator('#results .card').count(), 0);
  assert.ok(!requests.some((url) => url.includes(guest) || url.includes(pageInfo.share_url.slice(3))));
});

test('a new gallery result drops editor actions and selections after a downgrade', async () => {
  const owner = store.userForToken(token).id, name = 'browser-demoted', guest = store.createUser(name);
  const slug = 'roadmap.md';
  store.putVersion(owner, slug, Buffer.from('# Roadmap'), { visibility: 'private' });
  store.setCollaborator(owner, slug, name, 'editor');
  await page.addInitScript((t) => { if (top === window) localStorage.setItem('artifact_token', t); }, guest);
  await page.goto(base + '/?scope=shared');
  await page.locator('.card[data-role=editor]').waitFor();
  await page.locator('#select').click();
  await page.locator('.pick input').check();
  await page.getByText('1 selected').waitFor();
  for (const action of ['pin', 'unpin', 'move']) assert.equal(await page.locator('[data-act=' + action + ']').isVisible(), false);
  await page.locator('#q').fill('no matches here');
  await page.getByText('No matches.', { exact: true }).waitFor();
  assert.equal(await page.locator('[data-act=move]').isVisible(), false);
  store.setCollaborator(owner, slug, name, 'viewer');
  await page.locator('#q').fill('Roadmap');
  await page.locator('.card[data-role=viewer]').waitFor();
  assert.equal(await page.locator('#bulk-count').innerText(), '0 selected');
  assert.equal(await page.locator('.pick input').count(), 0);
  await page.locator('[data-act=done]').click();
  assert.equal(await page.locator('#select').isVisible(), false);
});

test('a rejected browser token clears personal results and still permits anonymous public search', async () => {
  const owner = store.userForToken(token).id, name = 'browser-expired', guest = store.createUser(name);
  const slug = 'expired.md';
  store.putVersion(owner, 'mapreading.md', Buffer.from('# Cartography'));
  store.putVersion(owner, slug, Buffer.from('---\ntags: [onlymine]\n---\n# Cartography private'), { visibility: 'private' });
  store.setCollaborator(owner, slug, name, 'viewer');
  await page.addInitScript((t) => { if (top === window) localStorage.setItem('artifact_token', t); }, guest);
  await page.goto(base + '/?scope=shared');
  await page.locator('.card[data-slug="expired.md"]').waitFor();
  store.resetToken(name);
  await page.locator('#q').fill('Cartography');
  await page.getByText('Sign in again to view these pages.').waitFor({ timeout: 3000 });
  assert.equal(await page.locator('[data-role], [data-category=onlymine]').count(), 0);
  await page.goto(base + '/docs');
  await page.keyboard.press('Control+k');
  await page.locator('.search-modal input').fill('Cartography');
  await page.locator('.search-results .r-title').filter({ hasText: /^Cartography$/ }).waitFor();
  assert.equal(await page.locator('.search-results li').count(), 1);
  await page.goto(base + '/?scope=shared');
  await page.getByText('Sign in again to view these pages.').waitFor();
  assert.equal(await page.locator('#results .card').count(), 0);
  assert.equal(await page.locator('#results').getAttribute('aria-busy'), 'false');
  assert.equal(await page.locator('#scope-signin').isVisible(), true);
});

test('private browser reviews run bundle files, authorized assets and page data under the current grant', async () => {
  const owner = store.userForToken(token).id, name = 'bundle-editor', guest = store.createUser(name);
  const slug = 'team/board.html', html = Buffer.from(`<!doctype html>
<meta name="html-server-data" content=""><title>Project board</title>
<img id="plot" src="/assets/plot.svg?colour=red#chart"><p id="data"></p><button>Save</button><p id="saved"></p>
<script type="module" src="./app.js"></script>`);
  const app = Buffer.from(`const data = window.htmlServer.data;
document.body.dataset.loaded = await (await fetch('./asset.txt')).text();
document.querySelector('button').onclick = async () => {
  try {
    await data.set('entry', 'changed', { scope: 'shared' });
    document.querySelector('#saved').textContent = 'Saved';
  } catch(e) { document.querySelector('#saved').textContent = e.message; }
};
document.querySelector('#data').textContent = (await data.get('entry', { scope: 'shared' })).value;`);
  store.putAsset(owner, 'plot.svg', Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="17" height="24"></svg>'));
  store.putVersion(owner, slug, html, { visibility: 'private',
    bundle: new Map([['index.html', html], ['app.js', app], ['asset.txt', Buffer.from('bundle')]]) });
  const { share_url } = store.describe(slug, owner, { summary: true });
  store.setPageData(slug, owner, 'shared', 'entry', 'owner value');
  store.setCollaborator(owner, slug, name, 'viewer');
  const files = [];
  page.on('request', (req) => {
    const path = new URL(req.url()).pathname;
    if (/\/(app\.js|asset\.txt)$/.test(path)) files.push(path);
  });
  await page.addInitScript((token) => { if (top === window) localStorage.setItem('artifact_token', token); }, guest);
  await page.goto(base + '/review/' + slug);
  const frame = page.frameLocator('#frame');
  await frame.locator('body[data-loaded="bundle"]').waitFor();
  await frame.getByText('owner value').waitFor({ timeout: 3000 });
  assert.equal(await frame.locator('#plot').evaluate((el) => el.naturalWidth), 17);
  assert.ok(files.length >= 2 && files.every((path) => path.startsWith('/_bundle/')), files.join(', '));
  const screenshotAsset = await frame.locator('#plot').getAttribute('src');
  const asset = new URL(screenshotAsset, base);
  assert.equal(asset.searchParams.get('colour'), 'red');
  assert.equal(asset.hash, '#chart');
  assert.ok(asset.searchParams.has('from'));
  assert.ok(!asset.href.includes(share_url.slice(3)));
  await frame.getByRole('button', { name: 'Save' }).click();
  await frame.getByText(/need editor access/).waitFor();
  store.setCollaborator(owner, slug, name, 'editor');
  await page.reload();
  await frame.getByText('owner value').waitFor();
  await frame.getByRole('button', { name: 'Save' }).click();
  await frame.getByText('Saved', { exact: true }).waitFor();
  store.revokeCollaborator(owner, slug, name);
  await frame.getByRole('button', { name: 'Save' }).click();
  await frame.getByText(/no such artifact/).waitFor();
  assert.equal((await fetch(asset)).status, 404);
});

test('a named editor can save a private note, then loses editing and the open note on downgrade and revocation', async () => {
  const owner = store.userForToken(token).id, name = 'browser-note-editor', guest = store.createUser(name);
  const slug = 'team/private-note.markdown';
  store.putVersion(owner, slug, Buffer.from('# Private note'), { visibility: 'private' });
  store.setCollaborator(owner, slug, name, 'editor');
  await page.addInitScript((t) => { if (top === window) localStorage.setItem('artifact_token', t); }, guest);
  await page.goto(base + '/review/' + slug);
  await page.locator('#edit-note').click();
  await page.waitForURL(base + '/review/' + slug + '?edit=1');
  const source = page.locator('#source'), save = page.locator('#save');
  await page.locator('#status', { hasText: 'Saved' }).waitFor();
  await source.fill('# Private changes');
  await save.click();
  await page.locator('#status', { hasText: 'v2' }).waitFor();
  assert.equal(store.find(slug).owner_id, owner);
  await source.fill('# Unfinished changes');
  await page.waitForFunction(() => !document.getElementById('save').disabled);

  store.setCollaborator(owner, slug, name, 'viewer');
  await page.locator('#status', { hasText: 'Read only' }).waitFor();
  assert.equal(await source.isEditable(), false);
  assert.equal(await save.isDisabled(), true);
  store.setCollaborator(owner, slug, name, 'editor');
  await page.waitForFunction(() => !document.getElementById('source').readOnly);
  await page.frameLocator('#preview').getByText('Unfinished changes').waitFor();

  store.revokeCollaborator(owner, slug, name);
  await page.locator('#problem', { hasText: 'This note is missing or private' }).waitFor();
  assert.equal(await source.inputValue(), '');
  assert.equal(await page.locator('#title').textContent(), '');
  assert.equal(await page.locator('#preview').getAttribute('srcdoc'), '');
  assert.equal(await save.isDisabled(), true);
  assert.equal(store.find(slug).latest_version, 2);
});

function publishDashboard(slug, n, visibility = 'public') {
  const entry = Buffer.from(`<!doctype html><html lang="en"><title>Prototype</title>
    <link rel="stylesheet" href="ui.css"><button onclick="this.textContent='Selected'">Select</button>
    <output>Loading</output><script type="module" src="ui.js"></script></html>`);
  const files = new Map([
    ['index.html', entry],
    ['ui.css', Buffer.from(`body { height: 3000px; color: rgb(${n}, 22, 33) } @media(max-width:500px){output{display:block}}`)],
    ['data.json', Buffer.from(JSON.stringify({ number: n }))],
    ['ui.js', Buffer.from(`const data = await (await fetch('./data.json')).json();
      document.querySelector('output').textContent = 'Draft ' + data.number;
      window.revision = ${n};`)],
    ['<img src=x onerror=bad()>.txt', Buffer.from(`<script>window.bad = ${n}</script>`)],
  ]);
  store.putVersion(store.userForToken(token).id, slug, entry, { visibility, bundle: files, note: `Iteration ${n}` });
}

test('visual History comparison keeps the same live frames at three real viewport sizes, with a draggable keyboard slider', async () => {
  const slug = 'work/dashboard.html';
  for (const n of [1, 2, 3]) publishDashboard(slug, n);
  await page.goto(base + '/history/' + slug);
  await page.getByLabel('From version').selectOption('1');
  await page.getByRole('button', { name: 'Compare visually' }).click();
  const before = page.frameLocator('#before-pane iframe'), after = page.frameLocator('#after-pane iframe');
  await before.getByText('Draft 1').waitFor();
  await after.getByText('Draft 3').waitFor();
  assert.equal(await page.locator('#comparison iframe').count(), 2);
  assert.equal(await before.locator('body').evaluate((e) => getComputedStyle(e).color), 'rgb(1, 22, 33)');
  assert.equal(await after.locator('body').evaluate((e) => getComputedStyle(e).color), 'rgb(3, 22, 33)');
  const rect = async (id) => page.locator('#' + id + '-pane').boundingBox();
  assert.ok((await rect('before')).x < (await rect('after')).x);
  assert.equal(store.views(store.userForToken(token).id, slug).views, 0);
  await before.getByRole('button').click();
  const frame = page.frames().find((f) => f.url().includes('?v=1&preview=1'));
  const next = page.frames().find((f) => f.url().includes('?v=3&preview=1'));
  await frame.evaluate(() => scrollTo(0, 240));
  await next.waitForFunction(() => scrollY === 240);
  await page.getByLabel('Sync scroll').uncheck();
  await frame.evaluate(() => scrollTo(0, 0));
  await frame.waitForFunction(() => scrollY === 0);
  assert.equal(await next.evaluate(() => scrollY), 240);
  await page.getByLabel('Sync scroll').check();
  await next.waitForFunction(() => scrollY === 0);
  const choose = (name) => page.getByRole('button', { name, exact: true }).click();
  for (const [name, width, height] of [['Desktop', 1440, 900], ['Tablet', 768, 1024], ['Mobile', 390, 844]]) {
    await choose(name);
    for (const f of [frame, next]) {
      assert.deepEqual(await f.evaluate(() => [innerWidth, innerHeight]), [width, height]);
      assert.equal(await f.evaluate(() => getComputedStyle(document.querySelector('output')).display), name === 'Mobile' ? 'block' : 'inline');
    }
  }
  await choose('Toggle');
  assert.equal(await before.getByText('Draft 1').isVisible(), false);
  await choose('Before · v1');
  await before.getByText('Selected').waitFor();
  assert.equal(await after.getByText('Draft 3').isVisible(), false);
  await page.keyboard.press('ArrowRight');
  await after.getByText('Draft 3').waitFor();
  await choose('Slider');
  const a = await rect('before'), b = await rect('after');
  assert.deepEqual(a, b);
  const slider = page.getByRole('slider', { name: 'Before and after' });
  await page.mouse.move(a.x + a.width / 2, a.y + a.height / 2);
  await page.mouse.down();
  await page.mouse.move(a.x + a.width * .77, a.y + a.height / 2, { steps: 8 });
  await page.mouse.up();
  assert.ok(Math.abs(Number(await slider.inputValue()) - 77) <= 1);
  await slider.press('Home');
  await slider.press('ArrowRight');
  assert.equal(await slider.inputValue(), '1');
  assert.equal(new URL(page.url()).searchParams.get('split'), '1');
  assert.match(await page.locator('#before-pane').evaluate((e) => getComputedStyle(e).clipPath), /99%/);
  await page.setViewportSize({ width: 375, height: 812 });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  assert.equal(await page.locator('#compare-scroll').evaluate((e) => e.scrollWidth <= e.clientWidth), true);
  await page.reload();
  await before.getByText('Draft 1').waitFor();
  assert.equal(await slider.inputValue(), '1');
  assert.equal(await page.locator('[data-viewport="mobile"]').getAttribute('aria-pressed'), 'true');
  assert.equal(await page.locator('#comparison').getAttribute('data-mode'), 'slider');
  publishDashboard(slug, 4);
  assert.equal(await page.locator('#open').getAttribute('href'), '/' + slug + '?v=3');
  await page.getByRole('button', { name: 'Reload both previews' }).click();
  await after.getByText('Draft 3').waitFor();
  assert.equal(await page.locator('#after-version').inputValue(), '3');
  assert.equal(await page.locator('#after-version option').count(), 4);
  assert.equal(await slider.inputValue(), '1');
  const audit = await new AxeBuilder({ page }).include('#comparison').exclude('iframe').withTags(['wcag2a', 'wcag2aa', 'wcag21aa']).analyze();
  assert.deepEqual(audit.violations.map((v) => [v.id, v.nodes.map((n) => n.target)]), []);
});

test('standalone design changes stay visible when text is unchanged, with a mobile default on phones', async () => {
  const slug = 'standalone-draft.html';
  for (const size of [20, 30]) {
    const html = `<!doctype html><title>Landing</title><style>p{font-size:${size}px}</style>
      <p>Conversion</p><a href="#detail">Inspect</a><div style="height:1200px"></div><h2 id="detail">Metrics</h2>`;
    store.putVersion(store.userForToken(token).id, slug, Buffer.from(html));
  }
  await page.setViewportSize({ width: 375, height: 812 });
  await page.goto(base + '/review/standalone-draft?of=visual');
  for (const [side, size] of [['before', '20px'], ['after', '30px']]) {
    const text = page.frameLocator('#' + side + '-pane iframe').getByText('Conversion');
    assert.deepEqual(await text.evaluate((e) => [innerWidth, getComputedStyle(e).fontSize]), [390, size]);
  }
  assert.equal(new URL(page.url()).pathname, '/review/' + slug);
  assert.equal(await page.locator('#compare-files').isVisible(), false);
  await page.frameLocator('#before-pane iframe').getByText('Inspect').click();
  await page.frames().find((f) => f.url().includes('?v=1&preview=1')).waitForFunction(() => location.hash === '#detail');
  await page.frames().find((f) => f.url().includes('?v=2&preview=1')).waitForFunction(() => scrollY > 0);
  await page.getByRole('button', { name: 'Visible text' }).click();
  await page.frameLocator('#frame').getByText('No differences between v1 and v2.').waitFor();
  await page.locator('#hist').click();
  await page.getByLabel('From version').selectOption('2');
  await page.getByLabel('To version').selectOption('1');
  await page.locator('#history button[value="visual"]').click();
  await page.frameLocator('#after-pane iframe').getByText('Conversion').waitFor();
  assert.equal(await page.locator('#after-version').inputValue(), '1');
  assert.equal(await page.locator('#hist').getAttribute('aria-expanded'), 'false');
});

test('a missing version never silently substitutes a newer page into a visual pair', async () => {
  await page.goto(base + '/review/versions.md?of=visual&from=1&to=999');
  await page.getByRole('alert').filter({ hasText: 'That comparison is unavailable. Showing v2.' }).waitFor();
  assert.equal(await page.locator('#comparison iframe').count(), 0);
  await page.locator('#visual').click();
  await page.frameLocator('#before-pane iframe').getByRole('heading', { name: 'Version one' }).waitFor();
  await page.frameLocator('#after-pane iframe').getByRole('heading', { name: 'Version two' }).waitFor();
  assert.equal(await page.locator('#compare-notice').isVisible(), false);
});

test('private review compares by token, keeps uploaded code out of the shell, and comments on the after version', async () => {
  const slug = 'private-prototype.html';
  publishDashboard(slug, 1, 'private');
  const pageInfo = store.describe(slug, store.userForToken(token).id);
  for (const n of [2, 3]) publishDashboard(slug, n, 'private');
  const assets = [];
  page.on('request', (request) => {
    const path = new URL(request.url()).pathname;
    if (/\/(ui\.(css|js)|data\.json)$/.test(path)) assets.push({ path, signed: !!request.headers().authorization });
  });
  await page.goto(base + '/review/' + slug + '?of=visual&from=1&to=2');
  await page.locator('#err').filter({ hasText: 'no such artifact' }).waitFor();
  assert.equal(await page.locator('#comparison iframe').count(), 0);
  await page.locator('#signin summary').click();
  await page.locator('#tok').fill(token);
  await page.locator('#save').click();
  await page.frameLocator('#before-pane iframe').getByText('Draft 1').waitFor();
  await page.frameLocator('#after-pane iframe').getByText('Draft 2').waitFor();
  assert.ok(assets.length >= 6);
  assert.ok(assets.every((a) => a.path.startsWith('/_bundle/') && !a.signed), 'preloads use only version-scoped files');
  for (const el of await page.locator('#compare-stage iframe').all()) {
    assert.equal(await el.getAttribute('sandbox'), 'allow-scripts');
    const probe = await el.contentFrame().locator('body').evaluate(() => {
      const result = [window.origin];
      try { result.push(parent.document.title); } catch (e) { result.push(e.name); }
      try { result.push(localStorage.getItem('artifact_token')); } catch (e) { result.push(e.name); }
      parent.postMessage({ htmlServer: 'go', href: 'https://example.invalid/' }, '*');
      return result;
    });
    assert.deepEqual(probe, ['null', 'SecurityError', 'SecurityError']);
    const html = await el.getAttribute('srcdoc');
    assert.ok(!html.includes(token) && !html.includes(pageInfo.share_url.slice(3)));
  }
  await page.getByRole('button', { name: 'Swap versions' }).click();
  await page.getByText('Comments on v1', { exact: true }).waitFor();
  assert.equal(await page.locator('#ver').inputValue(), '1');
  await page.frameLocator('#before-pane iframe').getByText('Draft 2').waitFor();
  await page.locator('#compare-files summary').filter({ hasText: '<img' }).click();
  await page.frameLocator('#compare-files iframe').getByText('<script>window.bad = 1</script>').waitFor();
  assert.equal(await page.locator('#compare-files iframe').getAttribute('sandbox'), '');
  assert.equal(await page.locator('#compare-files img').count(), 0);
  assert.equal(await page.evaluate(() => window.bad), undefined);
  await page.locator('#body').fill('Align the graph');
  await page.getByRole('button', { name: 'Post', exact: true }).click();
  await page.getByText('Align the graph', { exact: true }).waitFor();
  assert.equal(store.comments(slug, store.userForToken(token).id, 1)[0].body, 'Align the graph');
  await page.evaluate(() => { Object.defineProperty(navigator, 'clipboard', { value: { writeText: async (link) => { window.copied = link; } } }); });
  await page.getByRole('button', { name: 'Copy link' }).click();
  const link = await page.evaluate(() => window.copied);
  assert.equal(link, base + '/review/' + slug + '?of=visual&from=2&to=1&mode=side&viewport=desktop');
  await page.locator('#comparison [data-diff-type="source"]').click();
  await page.frameLocator('#frame').getByText('Changed files (4)').waitFor();
  await page.locator('#visual').click();
  await page.frameLocator('#after-pane iframe').getByText('Draft 1').waitFor();
  await page.locator('#changes').click();
  await page.frameLocator('#frame').getByText('Draft 1').waitFor();
  assert.equal(await page.locator('#comparison iframe').count(), 0);
});

test('large bundle reviews filter by path and status, loading only the selected diff', async () => {
  const name = 'many-files.html', owner = store.userForToken(token).id;
  const entry = Buffer.from('<title>Components</title>');
  const bundle = new Map([['index.html', entry], ['base.css', Buffer.from('body { color: navy }')]]);
  store.putVersion(owner, name, entry, { bundle });
  bundle.set('base.css', Buffer.from('body { color: blue }'));
  for (let i = 0; i < 10; i++) bundle.set(`components/${i}.js`, Buffer.from(`render(${i})`));
  bundle.set('components/card.css', Buffer.from('.card { margin: 12px }'));
  store.putVersion(owner, name, entry, { bundle });
  const reads = [];
  page.on('request', (r) => {
    const file = new URL(r.url()).searchParams.get('file');
    if (file) reads.push(file);
  });
  await page.goto(base + '/review/' + name + '?of=visual');
  const filter = page.getByRole('searchbox', { name: 'Filter changed files' });
  const paths = page.locator('#compare-files summary:visible code');
  await filter.fill('ADDED css');
  assert.deepEqual(await paths.allTextContents(), ['components/card.css']);
  assert.deepEqual(reads, []);
  await paths.click();
  await page.frameLocator('#compare-files iframe').getByText('.card { margin: 12px }').waitFor();
  await filter.fill('missing');
  await page.getByText('No matching files').waitFor();
  await page.locator('#compare-files iframe').waitFor({ state: 'detached' });
  await filter.clear();
  assert.equal(await paths.count(), 12);
  assert.deepEqual(reads, ['components/card.css']);
});

test('superseded comparison summaries cannot replace the latest pair or reopen the visual panel', async () => {
  await deferReads(['/api/artifacts/versions.md/diff?']);
  await page.goto(base + '/review/versions.md');
  await page.locator('#visual').click();
  await page.waitForFunction(() => testReads.length === 1);
  await page.getByRole('button', { name: 'Swap versions' }).click();
  await page.waitForFunction(() => testReads.length === 2);
  await page.evaluate(() => testReads[1].respond(JSON.stringify({ bundled: true, files: [{ path: 'correct.css', status: 'modified' }] })));
  await page.getByText('correct.css').waitFor();
  await page.evaluate(() => testReads[0].respond(JSON.stringify({ bundled: true, files: [{ path: 'obsolete.js', status: 'added' }] })));
  assert.deepEqual(await page.locator('#compare-files code').allTextContents(), ['correct.css']);
  await page.locator('#after-version').selectOption('2');
  await page.waitForFunction(() => testReads.length === 3);
  await page.locator('#changes').click();
  await page.evaluate(() => testReads[2].fail());
  await page.frameLocator('#frame').getByRole('heading', { name: 'Version two', exact: true }).waitFor();
  assert.equal(await page.locator('#comparison').isVisible(), false);
  assert.equal(await page.locator('#comparison iframe').count(), 0);
});

test('the page menu compares a pinned dashboard with the current version and keeps the typed content diff', async () => {
  const { renderTyped } = await import('../src/types.js');
  const name = 'snapshots/signups.html', owner = store.userForToken(token).id;
  const publish = (value) => store.putVersion(owner, name, renderTyped('dashboard', {
    title: 'Launch', tiles: [{ label: 'Signups', value }],
  }), { made: { model: 'Model ' + value, tool: 'Designer' } });
  for (const n of [115, 123, 147]) publish(n);
  await page.goto(base + '/pages/' + name + '?bar=1&v=1');
  await page.locator('#page-menu-btn').click();
  const link = page.getByRole('menuitem', { name: 'Compare visually' });
  assert.equal(await link.getAttribute('href'), '/review/' + name + '?of=visual&from=1&to=3');
  publish(199);
  await link.click();
  await page.frameLocator('#before-pane iframe').locator('.tile').getByText('115').waitFor();
  await page.frameLocator('#after-pane iframe').locator('.tile').getByText('147').waitFor();
  assert.match(await page.locator('#after-label').textContent(), /Model 147 · Designer/);
  await page.locator('#comparison [data-diff-type="text"]').click();
  const changes = await page.frameLocator('#frame').locator('table').innerText();
  assert.match(changes, /"value": 115/);
  assert.match(changes, /"value": 147/);
  assert.doesNotMatch(changes, /199|<script>/);
});

test('a private visual review isolates page data, scopes drafts to After and clears both panes when accounts change', async () => {
  const slug = 'live/forecast.html', owner = store.userForToken(token).id;
  for (const n of [1, 2]) store.putVersion(owner, slug, Buffer.from(`<!doctype html><title>Forecast</title>
    <meta name="html-server-data"><meta name="html-server-room"><p>Model ${n}</p>`), { visibility: 'private' });
  await page.goto(base + '/docs');
  await page.evaluate((t) => localStorage.setItem('artifact_token', t), token);
  await page.goto(base + '/review/' + slug + '?of=visual&from=1&to=2');
  for (const [pane, n] of [['before', 1], ['after', 2]]) {
    const rendered = page.frameLocator('#' + pane + '-pane iframe').getByText('Model ' + n);
    assert.deepEqual(await rendered.evaluate(async () => {
      const { data, room, viewer } = window.htmlServer;
      return [data.available, room.available, await viewer(), await data.set('review', 'changed').then(() => true, () => false)];
    }), [false, false, null, false]);
  }
  await page.locator('#body').fill('Check the v2 scale');
  await page.locator('#swap-versions').click();
  assert.equal(await page.locator('#body').inputValue(), '');
  await page.locator('#swap-versions').click();
  assert.equal(await page.locator('#body').inputValue(), 'Check the v2 scale');
  await page.locator('#share-links').click();
  await page.locator('dialog.link-dialog').waitFor();
  const other = await context.newPage();
  await other.goto(base + '/docs');
  await other.evaluate(() => localStorage.removeItem('artifact_token'));
  await page.locator('#compare-notice').filter({ hasText: 'check your access' }).waitFor();
  assert.equal(await page.locator('#comparison iframe, dialog.link-dialog').count(), 0);
  assert.equal(await page.locator('#open').getAttribute('href'), null);
  assert.equal(await page.locator('#body').inputValue(), '');
  assert.ok(!(await page.locator('main').textContent()).includes('Forecast'));
  await other.evaluate((t) => localStorage.setItem('artifact_token', t), token);
  await page.frameLocator('#before-pane iframe').getByText('Model 1').waitFor();
  assert.equal(await page.locator('#body').inputValue(), 'Check the v2 scale');
  // A dialog's close event comes later. What it showed must be gone as the account changes.
  await page.locator('#share-links').click();
  await page.locator('dialog.link-dialog').waitFor();
  assert.equal(await page.evaluate(async () => {
    const auth = (await import('/_static/signin.js')).browserSignIn();
    auth.save('');
    return document.querySelectorAll('dialog.link-dialog').length;
  }), 0);
});

test('restoring After appends a complete bundle and leaves the original comparison link unchanged', async () => {
  const slug = 'private/restore-dashboard.html', owner = store.userForToken(token).id;
  for (const n of [1, 2, 3]) publishDashboard(slug, n, 'private');
  await page.goto(base + '/docs');
  await page.evaluate((t) => localStorage.setItem('artifact_token', t), token);
  await page.goto(base + '/review/' + slug + '?of=visual&from=2&to=1&mode=slider&viewport=tablet&split=42');
  const before = page.frameLocator('#before-pane iframe'), after = page.frameLocator('#after-pane iframe');
  await after.getByText('Draft 1').waitFor();
  const pinned = page.url();
  await page.locator('#compare-zoom').selectOption('1');
  assert.deepEqual(await page.locator('#before-pane').evaluate((e) => [e.offsetWidth, e.offsetHeight]), [768, 1024]);
  page.once('dialog', (dialog) => dialog.accept());
  await page.getByRole('button', { name: 'Make v1 current' }).click();
  await page.frameLocator('#frame').getByText('Draft 1').waitFor();
  assert.equal(await page.locator('#ver').inputValue(), '4');
  assert.equal(await page.locator('#comparison iframe').count(), 0);
  assert.deepEqual(store.diff(slug, owner, 1, 4, 'files').files, []);
  await page.goto(pinned);
  await before.getByText('Draft 2').waitFor();
  await after.getByText('Draft 1').waitFor();
  assert.equal(await page.locator('#reveal').inputValue(), '42');
  assert.equal(await page.locator('#after-version option').count(), 4);
});

test('visual comparison keeps unpublished proposals out of live previews and approval controls out of version diffs', async () => {
  const name = 'work/maintained.html', owner = store.userForToken(token).id;
  publishDashboard(name, 1, 'private');
  publishDashboard(name, 2, 'private');
  const plan = store.maintenance.configure(owner, name, {
    purpose: 'Review metrics', data_sources: ['Weekly export'], instructions: 'Check totals',
    freshness_days: 7, validation_criteria: ['Match the export'],
  });
  const pending = store.maintenance.propose(owner, name, {
    ...plan, source: '<h1>Unpublished</h1><script>document.body.textContent="Ran"</script>',
    summary: 'New report', checks: [{ passed: true, evidence: 'Checked totals' }],
  });
  await page.goto(base + '/docs');
  await page.evaluate((t) => localStorage.setItem('artifact_token', t), token);
  await page.goto(base + pending.review_url);
  const frame = page.frameLocator('#frame');
  await frame.getByText('Unpublished').waitFor();
  await page.getByRole('button', { name: 'Compare published versions' }).click();
  await page.frameLocator('#before-pane iframe').getByText('Draft 1').waitFor();
  await page.frameLocator('#after-pane iframe').getByText('Draft 2').waitFor();
  assert.equal(await page.locator('[data-decision], #frame').count(), 0);
  assert.equal(await page.locator('#after-version option').count(), 2);
  assert.doesNotMatch(page.url(), /proposal/);
  await page.locator('[data-diff-type=source]').click();
  await frame.getByText('Changed files (4)').waitFor();
  assert.equal(await page.locator('[data-decision], #comparison iframe').count(), 0);
  assert.doesNotMatch(await frame.locator('body').innerText(), /Unpublished|Proposed update/);
  await page.getByRole('button', { name: 'Show page' }).click();
  await frame.getByText('Draft 2').waitFor();
  assert.equal(new URL(page.url()).searchParams.get('proposal'), pending.proposal_id);
  await page.locator('#update-banner [data-mode=preview]').click();
  await frame.getByText('Unpublished').waitFor();
  assert.equal(await page.locator('#frame').getAttribute('sandbox'), '');
  assert.equal(await page.locator('[data-decision=approve]').count(), 1);
  assert.equal(store.find(name).latest_version, 2);
});

test('living artifact owners set a plan, inspect isolated proposals and publish only the revision they reviewed', async (t) => {
  const name = 'experiments/adoption.html', owner = store.userForToken(token).id;
  store.putVersion(owner, name, Buffer.from('<title>Adoption</title><h1>Week one</h1>'));
  await page.goto(base + '/docs');
  await page.evaluate((t) => localStorage.setItem('artifact_token', t), token);
  const reader = base + '/pages/' + name + '?bar=1';
  await page.goto(reader);
  await page.locator('#page-menu-btn').click();
  await page.getByRole('menuitem', { name: 'Maintenance…' }).click();
  const dialog = page.getByRole('dialog', { name: 'Maintenance' });
  await dialog.getByLabel('Purpose').fill('Review adoption');
  await dialog.getByLabel('Data sources').fill('Weekly data\nSupport export');
  await dialog.getByLabel('Update instructions').fill('Calculate both rates');
  await dialog.getByLabel('Validation criteria').fill('Totals match');
  await dialog.getByRole('button', { name: 'Save plan' }).click();
  await page.locator('.freshness[data-status=unverified]').waitFor();
  await page.locator('#maintain').click();
  await dialog.getByText('Agent access', { exact: true }).click();
  await dialog.getByRole('button', { name: 'Create agent key' }).click();
  const field = dialog.locator('[name=key]');
  await field.waitFor();
  const agent = await field.inputValue();
  assert.match(agent, /^hm_/);
  await dialog.getByRole('button', { name: 'Close' }).click();
  const plan = store.maintenance.read(owner, name);
  assert.deepEqual(plan.spec.data_sources, ['Weekly data', 'Support export']);
  assert.equal(plan.spec.freshness_days, 7);
  const submit = async (source) => {
    const res = await fetch(base + '/api/maintenance/proposals/' + name, {
      method: 'POST', headers: { Authorization: 'Bearer ' + agent },
      body: JSON.stringify({ source, summary: 'Updated <b>metrics</b>', base_version: 1, spec_revision: plan.spec_revision,
        checks: [{ passed: true, evidence: 'Totals match 250 <img src=x>' }] }),
    });
    assert.equal(res.status, 201);
    return (await res.json()).review_url;
  };
  let contacted = false;
  const monitor = (req) => { if (req.url === '/preview-probe') contacted = true; };
  server.on('request', monitor);
  t.after(() => server.off('request', monitor));
  const initial = await submit('<h1>Draft</h1><img src="/preview-probe"><script>document.querySelector("h1").remove()</script>');
  await page.goto(reader);
  await page.frameLocator('.page-frame').getByText('Week one').waitFor();
  const blocked = page.waitForEvent('requestfailed', (r) => r.url().endsWith('/preview-probe'));
  await page.getByRole('link', { name: 'Review proposed update' }).click();
  const frame = page.frameLocator('#frame');
  await frame.getByText('Draft', { exact: true }).waitFor();
  assert.equal(await page.locator('#frame').getAttribute('sandbox'), '');
  assert.match((await blocked).failure().errorText, /csp|blocked/i);
  assert.equal(contacted, false);
  assert.equal(await page.locator('#proposal img, #proposal b').count(), 0);
  assert.match(await page.locator('#proposal').textContent(), /Totals match 250 <img/);
  assert.equal(await page.locator('#update-banner [data-mode=preview]').getAttribute('aria-pressed'), 'true');
  await page.locator('[data-mode=page]').click();
  await frame.getByText('Week one').waitFor();
  await page.locator('[data-mode=source]').click();
  await frame.getByText(/preview-probe/).first().waitFor();
  page.once('dialog', (d) => d.accept());
  await page.locator('[data-decision=reject]').click();
  await page.locator('#update-result', { hasText: 'rejected' }).waitFor();
  assert.equal(store.find(name).latest_version, 1);
  const next = await submit('<h1>Week two</h1>');
  await page.goto(base + initial);
  await page.getByText(/no longer pending/).waitFor();
  assert.equal(await page.locator('[data-decision]').count(), 0);
  await page.goto(base + next);
  await frame.getByText('Week two').waitFor();
  await page.locator('[data-mode=changes]').click();
  await frame.getByText(/Week two/).first().waitFor();
  page.once('dialog', (d) => d.accept());
  await page.locator('[data-decision=approve]').click();
  await page.locator('#update-result', { hasText: 'published v2' }).waitFor();
  await frame.getByText('Week two').waitFor();
  await page.goto(reader);
  const strip = page.locator('.freshness[data-status=fresh]');
  await strip.waitFor();
  assert.match(await strip.textContent(), /Updated <b>metrics<\/b>/);
  assert.equal(await strip.locator('time').count(), 2);
  assert.equal(await strip.locator('b, #pending-update').count(), 0);
  await page.goto(base + '/history/' + name);
  await page.locator('table.versions').getByText(/Verified/).waitFor();
});

test('switching from owner to named editor clears the pending proposal and reviews only the published page', async () => {
  const owner = store.userForToken(token).id, slug = 'metrics/reviewer.html';
  const name = 'metrics-editor', guest = store.createUser(name);
  store.putVersion(owner, slug, Buffer.from('<h1>Published totals</h1>'), { visibility: 'private' });
  store.setCollaborator(owner, slug, name, 'editor');
  const plan = store.maintenance.configure(owner, slug, {
    purpose: 'Report totals', data_sources: ['Private source'], freshness_days: 7,
    instructions: 'Update the total', validation_criteria: ['The total matches'],
  });
  const { proposal_id } = store.maintenance.propose(owner, slug, {
    ...plan, source: '<h1>Proposed totals</h1>', summary: 'New totals', checks: [{ passed: true, evidence: 'Private evidence' }],
  });
  await page.goto(base + '/docs');
  const signIn = (value) => localStorage.setItem('artifact_token', value);
  await page.evaluate(signIn, token);
  await page.goto(base + '/review/' + slug);
  await page.frameLocator('#frame').getByText('Proposed totals').waitFor();
  await page.locator('#share-links').waitFor();
  assert.equal(new URL(page.url()).searchParams.get('proposal'), proposal_id);
  const other = await context.newPage();
  await other.goto(base + '/docs');
  await other.evaluate(signIn, guest);
  await page.frameLocator('#frame').getByText('Published totals').waitFor();
  assert.equal(await page.locator('#proposal').textContent(), '');
  for (const id of ['maintain', 'share-links', 'proposal']) assert.equal(await page.locator('#' + id).isVisible(), false, id);
  assert.doesNotMatch(await page.content(), /Private evidence|Private source|Proposed totals/);
  assert.equal(new URL(page.url()).searchParams.has('proposal'), false);
  await page.locator('#mark-reviewed').click();
  await page.locator('#mark-reviewed').waitFor({ state: 'hidden' });
  assert.equal(store.maintenance.read(owner, slug).pending.id, proposal_id);
  assert.equal(store.find(slug).latest_version, 1);
});

test('named comparison readers see only published files and lose both panes when access is revoked', async () => {
  const owner = store.userForToken(token).id, slug = 'metrics/compare-private.html';
  const name = 'private-comparison-reader', guest = store.createUser(name);
  publishDashboard(slug, 1, 'private');
  const first = store.describe(slug, owner, { summary: true });
  publishDashboard(slug, 2, 'private');
  store.setCollaborator(owner, slug, name, 'viewer');
  await page.addInitScript((value) => { if (top === window) localStorage.setItem('artifact_token', value); }, guest);
  await page.goto(base + '/review/' + slug + '?of=visual&from=1&to=2');
  await page.frameLocator('#before-pane iframe').getByText('Draft 1').waitFor();
  await page.frameLocator('#after-pane iframe').getByText('Draft 2').waitFor();
  await page.locator('#compare-files summary').getByText('ui.js', { exact: true }).click();
  await page.frameLocator('#compare-files iframe').getByText(/window.revision = 2/).waitFor();
  for (const id of ['mark-reviewed', 'share-links', 'restore', 'new']) {
    assert.equal(await page.locator('#' + id).isVisible(), false, id);
  }
  assert.ok(!(await page.content()).includes(first.share_url.slice(3)));
  store.setCollaborator(owner, slug, name, 'commenter');
  await page.locator('#reload-comparison').click();
  const mark = page.locator('#mark-reviewed');
  await mark.waitFor();
  await page.locator('#swap-versions').click();
  await mark.waitFor({ state: 'hidden' });
  await page.locator('#swap-versions').click();
  await mark.click();
  await mark.waitFor({ state: 'hidden' });
  assert.equal(store.describe(slug, store.userForToken(guest).id).needs_review, false);
  store.revokeCollaborator(owner, slug, name);
  await page.locator('#reload-comparison').click();
  await page.getByText(/This comparison is unavailable/).waitFor();
  assert.equal(await page.locator('#comparison iframe').count(), 0);
  assert.equal(await page.locator('#compare-files').textContent(), '');
  assert.doesNotMatch(await page.locator('main').textContent(), /Prototype|Iteration 2|ui\.js/);
});

test('Copy this view filters frame parameters only for a real, valid view declaration', async () => {
  const owner = store.userForToken(token).id;
  const meta = '<meta name="html-server-view" content="anchor">';
  for (const [label, markup, optedIn] of [
    ['plain', '', false],
    ['comment', `<!-- ${meta} -->`, false],
    ['script', `<script>const example = '${meta}';</script>`, false],
    ['attribute', `<div title='${meta}'></div>`, false],
    ['template', `<template>${meta}</template>`, false],
    ['invalid', '<meta name="html-server-view" content="bad key">', false],
    ['quoted', meta, true],
    ['unquoted', '<meta content=anchor name=html-server-view>', true],
    ['angle', '<META data-label="a > b" NAME=html-server-view CONTENT=" anchor ">', true],
  ]) {
    const slug = 'view-' + label + '.html';
    store.putVersion(owner, slug, Buffer.from(`<!doctype html>${markup}<h1 id="overview">Overview</h1>`));
    await page.goto(base + '/pages/' + slug + '?frame=1&region=west#overview');
    const child = page.frameLocator('.page-frame');
    const state = await child.locator('#overview').evaluate(() => [new URLSearchParams(location.search).get('region'), location.hash]);
    assert.deepEqual(state, [optedIn ? null : 'west', '#overview'], label);
    assert.equal(await page.locator('#copy-view').count(), Number(optedIn), label);
  }
});

test('Copy this view restores an opted-in anchor on first load, reload, Back and authorized private reads', async () => {
  const { exampleHtml } = await import('../src/examples.js');
  const owner = store.userForToken(token).id;
  const rules = exampleHtml('rules-of-ml.html');
  store.putVersion(owner, 'rules.html', rules);
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await page.goto(base + '/pages/rules.html?frame=1&v=1&extra=secret#rule-7');
  const child = page.frameLocator('.page-frame');
  await child.locator('#rule-7.flash').waitFor();
  assert.equal(await child.locator('body').evaluate(() => location.hash), '#rule-7');
  assert.equal(await child.locator('body').evaluate(() => location.search), '?v=1&embed=1');
  await page.reload();
  await child.locator('#rule-7.flash').waitFor();
  await page.evaluate(() => { location.hash = 'rule-9'; });
  await child.locator('#rule-9.flash').waitFor();
  await page.goBack();
  await child.locator('#rule-7.flash').waitFor();
  await child.locator('#rule-8 .num').click();
  await page.locator('#copy-view').click();
  await page.getByText('Copied', { exact: true }).waitFor();
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), base + '/pages/rules.html?v=1#rule-8');

  store.putVersion(owner, 'private-rules.html', rules, { visibility: 'private' });
  await page.evaluate(t => localStorage.setItem('artifact_token', t), token);
  await page.goto(base + '/review/private-rules.html');
  await page.frameLocator('#frame').locator('#rule-7 .num').click();
  await page.locator('#copy-view').click();
  await page.getByText('Copied', { exact: true }).waitFor();
  const url = await page.evaluate(() => navigator.clipboard.readText());
  assert.equal(url, base + '/pages/private-rules.html?v=1#rule-7');
  await page.goto(url);
  await page.frameLocator('#frame').locator('#rule-7.flash').waitFor();
});

test('Copy this view keeps the selected threshold and costs on the displayed version only', async () => {
  const { exampleHtml } = await import('../src/examples.js');
  const owner = store.userForToken(token).id;
  store.putVersion(owner, 'spam.html', exampleHtml('precision-recall-threshold.html'));
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await page.goto(base + '/pages/spam.html#secret=hidden&threshold=0.65&cost=3');
  const child = page.frameLocator('.page-frame');
  await child.locator('#plot[aria-valuenow="0.65"]').waitFor();
  assert.equal(await child.locator('body').evaluate(() => location.hash), '#threshold=0.65&cost=3');
  await child.locator('#plot').press('ArrowRight');
  await child.locator('#ratio').press('ArrowLeft');
  store.putVersion(owner, 'spam.html', Buffer.from('<p>v2</p>'));
  await page.locator('#page-menu-btn').click();
  await page.locator('#copy-view').click();
  await page.getByText('Copied', { exact: true }).waitFor();
  const url = await page.evaluate(() => navigator.clipboard.readText());
  assert.equal(url, base + '/pages/spam.html?v=1#threshold=0.70&cost=2');
  await page.goto(url);
  await child.locator('#plot[aria-valuenow="0.70"]').waitFor();
  assert.equal(await child.locator('#ratio').inputValue(), '2');
  assert.equal(await child.locator('#pv').textContent(), '75%');
  assert.equal(await child.locator('#rv').textContent(), '60%');
  await page.goto(base + '/pages/spam.html#secret=hidden');
  assert.equal(await page.locator('#copy-view').count(), 0);
  assert.equal(await child.locator('body').evaluate(() => location.hash), '#secret=hidden'); // Ordinary pages keep their own hash handling.
});

test('Remix previews only on request, preserves the source and saves a new private page with provenance', async () => {
  const { exampleHtml } = await import('../src/examples.js');
  const { createHash } = await import('node:crypto');
  const source = exampleHtml('rules-of-ml.html');
  await page.goto(base + '/gallery/rules-of-ml.html?frame=1');
  await page.evaluate(t => localStorage.setItem('artifact_token', t), token);
  await page.locator('#remix').click();
  const dialog = page.getByRole('dialog', { name: 'Remix HTML' });
  await dialog.locator('form').waitFor();
  assert.equal(await dialog.getByLabel('HTML', { exact: true }).inputValue(), source.toString());
  assert.equal(await dialog.locator('iframe').count(), 0);
  const changed = '<title>Private copy</title><p>Hello</p><script>try { document.body.append(parent.localStorage.artifact_token) } catch { document.body.append("blocked") }</script>';
  await dialog.locator('textarea').fill(changed);
  await dialog.getByText('Preview HTML').click();
  await dialog.frameLocator('iframe').getByText('blocked').waitFor();
  await dialog.getByLabel('New page name').fill('links.html');
  await dialog.getByText('Save private copy').click();
  await dialog.getByText(/name is taken/).waitFor();
  assert.equal(store.find('links.html').latest_version, 1);
  await dialog.getByLabel('New page name').fill('drafts/first.html');
  await dialog.getByText('Save private copy').click();
  await dialog.getByText('Open private copy').click();
  const copy = store.describe('drafts/first.html', store.userForToken(token).id);
  assert.equal(copy.visibility, 'private');
  assert.equal(copy.versions[0].note, 'Remixed from gallery/rules-of-ml.html · sha256:' + createHash('sha256').update(source).digest('hex'));
  assert.equal(store.readVersion(store.find(copy.slug), 1).source.toString(), changed);
  await page.locator('#remix').click();
  await page.locator('.remix-dialog form').waitFor();
  assert.equal(await page.locator('.remix-dialog textarea').inputValue(), changed);
  assert.match(await page.locator('.remix-dialog .meta').first().textContent(), /drafts\/first.html v1/);
});

test('Claims review links to the right thread and keeps Source and Visible text available', async () => {
  const { withEvidence } = await import('../src/evidence.js');
  const owner = store.userForToken(token).id;
  for (const value of [749, 553]) {
    const claims = {
      high: { title: 'Eligible customers', definition: 'Above cutoff', value },
      pilot: { title: 'Pilot <img src=x>', definition: 'Outreach', dependsOn: ['high'] },
    };
    store.putVersion(owner, 'pilot-review.html', Buffer.from(withEvidence('<p data-claim="pilot">Pilot</p>', { version: 1, root: 'pilot', claims })));
  }
  await page.goto(base + '/history/pilot-review.html');
  await page.locator('button[value="claims"]').click();
  const diff = page.locator('#claim-comparison');
  await diff.getByText('Eligible customers', { exact: true }).waitFor();
  assert.equal(await diff.locator('img').count(), 0);
  assert.match(await diff.innerText(), /input changed/);
  assert.deepEqual(await diff.locator('td').allTextContents(), ['749', '553 (-196)']);
  await page.locator('[data-kind="source"]').click();
  await page.frameLocator('#frame').getByText(/749/).first().waitFor();
  await page.locator('[data-kind="text"]').click();
  await page.locator('[data-kind="text"][aria-pressed="true"]').waitFor();
  await page.locator('[data-kind="claims"]').click();
  await diff.getByText('Pilot <img src=x>').click();
  await page.locator('#claim-filter').waitFor();
  assert.match(page.url(), /\?v=2&claim=pilot/);
  assert.equal(await page.locator('#claim-open').textContent(), 'View evidence · pilot');
});

test('Show your work uses the trusted versioned reviewer for comments and restores claim evidence', async () => {
  const owner = store.userForToken(token).id, slug = 'test-work.html';
  const body = '<title>Work</title><table data-claim="risk"><tr><td>42%</td></tr></table>' +
    '<script id=show-work type="application/json">' + JSON.stringify({
      version:1,claims:{risk:{title:'Risk',definition:'<img src=x>',code:{language:'sql',text:'SELECT 42'},
        artifacts:[{label:'Bad link',href:'javascript:alert(1)'}]}}
    }) + '</script>';
  store.putVersion(owner, slug, Buffer.from(body));
  store.putVersion(owner, slug, Buffer.from(body + 'second'));
  store.addComment(owner, slug, 'General feedback', 1);
  await page.addInitScript((t) => { if (top === window) localStorage.setItem('artifact_token', t); }, token);
  await page.goto(base + '/pages/' + slug + '?v=1');
  const frame = page.frameLocator('.page-frame');
  await frame.locator('[data-work]').click();
  await frame.getByText('<img src=x>',{exact:true}).waitFor();
  await frame.getByText('SQL query').waitFor();
  assert.equal(await frame.getByRole('link',{name:'Bad link'}).count(), 0);
  await frame.getByRole('button',{name:'Comments'}).click();
  await page.waitForURL(base + '/review/' + slug + '?v=1&claim=risk');
  await page.getByText('No comments on this claim yet.').waitFor();
  await page.locator('#body').fill('Verify the SQL');
  await page.locator('#new').getByRole('button', { name: 'Post' }).click();
  await page.getByText('Verify the SQL').waitFor();
  assert.equal(store.comments(slug, owner, 1).at(-1).claim, 'risk');
  assert.equal(await page.getByText('General feedback').isVisible(),false);
  await page.locator('#claim-clear').click();
  await page.getByText('General feedback').waitFor();
  await page.locator('[data-filter=risk]').click();
  await page.locator('#claim-open').click();
  const preview = page.frameLocator('#frame');
  await preview.getByText('SELECT 42').waitFor();
  await preview.getByRole('button',{name:'Comments'}).click();
  await preview.getByRole('dialog').waitFor({state:'hidden'});
  await page.locator('#body:focus').waitFor();
  await page.locator('#claim-filter').waitFor();
  await page.locator('#ver').selectOption('2');
  await page.getByText('Comments on v2').waitFor();
  assert.equal(await page.locator('#claim-filter').isVisible(),false);
});

test('automatic evidence controls preserve the report grid, flex row and table at both breakpoints', async () => {
  const { withEvidence } = await import('../src/evidence.js');
  const claims = Object.fromEntries(['rate', 'pilot', 'chart', 'plans', 'manual'].map(id => [id, { title: id, definition: 'Definition of ' + id }]));
  const report = withEvidence(
    '<!doctype html><meta name="viewport" content="width=device-width"><style>' +
    'body{margin:20px;font:16px/1.5 system-ui}header{display:grid;grid-template-columns:1fr 2fr;gap:24px;align-items:center}' +
    'section{display:flex;gap:20px}article{flex:1}header,article{padding:16px}strong{display:block;font-size:40px}' +
    'button{width:100%;padding:40px} @media(max-width:620px){header{grid-template-columns:auto}section{flex-direction:column}}</style>' +
    '<header><div data-claim="rate">Churn<strong>9.8%</strong></div><div data-claim="pilot"><h2>Prioritize Starter</h2>' +
    '<p>Run a randomized pilot and compare 30-day churn with the control group.</p></div></header>' +
    '<section><article data-claim="chart">By plan<br><canvas width="160" height="45"></canvas></article>' +
    '<article><table data-claim="plans"><tr><td>Starter</td><td>16%</td></tr></table></article></section>' +
    '<div data-claim="manual"><button data-work>My button</button></div>',
    { version: 1, root: 'pilot', claims });
  store.putVersion(store.userForToken(token).id, 'work-grid.html', Buffer.from(report));
  // Use only the report's light DOM, excluding the viewer's own dialog headings and sections.
  const boxes = () => page.evaluate(() => [...document.querySelectorAll('header, section, article, [data-claim], canvas, td')].map(el => {
    const { x, y, width, height } = el.getBoundingClientRect();
    return [x, y, width, height, el.childElementCount];
  }));
  const widths = [1280, 375, 850];
  const expected = [];
  await page.goto(base + '/pages/work-grid.html?preview=1');
  for (const width of widths) {
    await page.setViewportSize({ width, height: 900 });
    expected.push(await boxes());
  }
  await page.goto(base + '/pages/work-grid.html?raw=1');
  for (const [i, width] of widths.entries()) {
    await page.setViewportSize({ width, height: 900 });
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    assert.deepEqual(await boxes(), expected[i], 'claim geometry and child counts at ' + width);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    assert.equal(await page.locator('[data-work]').count(), 5);
    for (const id of Object.keys(claims)) {
      const control = page.getByRole('button', { name: 'Show your work for ' + id, exact: true });
      if (id === 'manual') assert.equal(await control.innerText(), 'My button');
      else {
        const rect = await control.boundingBox();
        assert.ok(rect && rect.x >= 0 && rect.x + rect.width <= width && rect.width < 150, id);
        assert.equal(await control.evaluate(b => {
          const box = b.getBoundingClientRect(), range = document.createRange();
          const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
          for (let node; (node = walker.nextNode());) {
            range.selectNodeContents(node);
            for (const line of range.getClientRects()) {
              if (line.left < box.right && line.right > box.left && line.top < box.bottom && line.bottom > box.top) {
                return node.textContent;
              }
            }
          }
          return null;
        }), null, id + ' overlaps report text');
      }
      await control.click();
      await page.getByRole('dialog').getByText('Definition of ' + id, { exact: true }).waitFor();
      await page.keyboard.press('Escape');
    }
  }
});

test('evidence for a full-width graphic stays reachable without covering the graphic', async () => {
  const { withEvidence } = await import('../src/evidence.js');
  const report = withEvidence('<!doctype html><style>body{margin:0}canvas{width:100%}</style>' +
    '<canvas height="48" data-claim="trend"></canvas>', {
    version: 1, claims: { trend: { title: 'Trend', definition: 'Monthly cancellations' } },
  });
  store.putVersion(store.userForToken(token).id, 'dense-chart.html', Buffer.from(report));
  await page.goto(base + '/pages/dense-chart.html?raw=1');
  await page.getByText('Show your work', { exact: true }).click();
  const control = page.getByRole('button', { name: 'Show your work for Trend' });
  await control.focus();
  await control.press('Enter');
  await page.getByRole('dialog').getByText('Monthly cancellations').waitFor();
  await page.keyboard.press('Escape');
  await control.evaluate(b => { document.querySelector('canvas').style.width = '50%'; });
  await page.locator('details.more').waitFor({ state: 'hidden' });
  assert.ok((await control.boundingBox()).x >= (await page.locator('canvas').boundingBox()).width);
});

test('opening evidence below the fold reveals its close button in mobile Review', async () => {
  const { withEvidence } = await import('../src/evidence.js');
  const report = withEvidence('<!doctype html><div style="height:85vh"></div><div data-claim="rate">9.8%</div>', {
    version: 1, claims: { rate: { title: 'Churn', definition: 'Thirty-day churn' } },
  });
  store.putVersion(store.userForToken(token).id, 'mobile-evidence.html', Buffer.from(report));
  await page.setViewportSize({ width: 375, height: 812 });
  await page.goto(base + '/review/mobile-evidence.html');
  const frame = page.frameLocator('#frame');
  await frame.locator('[data-work]').waitFor();
  await page.locator('#frame').evaluate(el => window.scrollBy(0, el.getBoundingClientRect().top + 60));
  assert.ok((await page.locator('#frame').boundingBox()).y < 0);
  await frame.getByRole('button', { name: 'Show your work for Churn' }).click();
  const close = frame.getByRole('button', { name: 'Close', exact: true });
  await close.waitFor();
  await page.waitForFunction(() => document.getElementById('frame').getBoundingClientRect().top >= -1);
  await close.click();
  await frame.getByRole('dialog').waitFor({ state: 'hidden' });
});

test('the bell counts what is unread, lists the history, and follows a comment to its place', async (t) => {
  const { store, base, token, owner } = await isolatedSite(t);
  const guest = store.userForToken(store.createUser('guest')).id;
  store.putVersion(owner, 'plan.html', Buffer.from('<title>The <b>plan</title><p>Plan</p>'));
  for (let i = 1; i <= 25; i++) store.addComment(guest, 'plan.html', `Note ${i} <img src=x onerror=window.pwned=1>`);
  await page.goto(base + '/');
  assert.equal(await page.locator('.notice-btn').isVisible(), false, 'nobody is signed in');
  await page.evaluate(async (value) => (await import('/_static/signin.js')).browserSignIn().save(value), token);
  const bell = page.locator('.notice-btn'), panel = page.locator('.notice-panel'), rows = panel.locator('li');
  const unread = (n) => page.getByRole('button', { name: n ? `Notifications, ${n} unread` : 'Notifications', exact: true }).waitFor();
  await unread(25);
  await bell.click();
  await rows.first().waitFor();
  assert.equal(await rows.count(), 20);
  assert.match(await rows.first().innerText(), /guest commented on The <b>plan\s+Note 25 <img/);
  assert.equal(await page.evaluate(() => window.pwned), undefined);
  for (const colorScheme of ['light', 'dark']) {
    await page.emulateMedia({ colorScheme });
    const axe = await new AxeBuilder({ page }).include('.notice-menu').withTags(['wcag2a', 'wcag2aa', 'wcag21aa']).analyze();
    assert.deepEqual(axe.violations.map((v) => `${colorScheme}: ${v.id} ${v.nodes.map((n) => n.html.slice(0, 100)).join(' | ')}`), []);
  }
  await panel.getByRole('button', { name: 'Show older' }).click();
  await rows.nth(24).waitFor();
  assert.equal(await panel.getByRole('button', { name: 'Show older' }).isVisible(), false);

  // One read, then unread again; the button keeps the focus.
  await rows.nth(3).getByRole('button', { name: /^Mark as read/ }).click();
  await unread(24);
  assert.match(await page.evaluate(() => document.activeElement.getAttribute('aria-label')), /^Mark as unread/);
  await page.keyboard.press('Enter');
  await unread(25);

  await rows.nth(1).locator('a').click();
  await page.waitForURL(/\/review\/plan\.html\?v=1#comment-24$/);
  await page.waitForFunction(() => document.activeElement?.id === 'comment-24');
  await unread(24);
  // From the review page itself, one that arrived since is loaded, not just scrolled to.
  store.addComment(guest, 'plan.html', 'Just in');
  await bell.click();
  await rows.filter({ hasText: 'Just in' }).locator('a').click();
  await page.locator('#comment-26', { hasText: 'Just in' }).waitFor();
  await unread(24);

  await bell.click();
  await rows.first().waitFor();
  store.addComment(guest, 'plan.html', 'Arrived while reading');
  await panel.getByRole('button', { name: 'Mark all as read' }).click();
  await unread(1);
  await panel.getByRole('button', { name: 'Unread', exact: true }).click();
  await rows.filter({ hasText: 'Arrived while reading' }).waitFor();
  assert.equal(await rows.count(), 1);
  await page.keyboard.press('Escape');
  assert.equal(await panel.isVisible(), false);
  assert.equal(await bell.evaluate((el) => el === document.activeElement), true);

  for (const [path, width] of [['/', 320], ['/', 375], ['/pages/plan.html?bar=1', 320], ['/pages/plan.html?bar=1', 375]]) {
    await page.setViewportSize({ width, height: 700 });
    await page.goto(base + path);
    await bell.click();
    await rows.first().waitFor();
    const box = await panel.boundingBox();
    assert.ok(box.x >= 0 && box.x + box.width <= width && box.y + box.height <= 700, `${path} at ${width}: ${JSON.stringify(box)}`);
  }
  await page.evaluate(async () => (await import('/_static/signin.js')).browserSignIn().save(''));
  assert.equal(await bell.isVisible(), false);
});

test('slides: a new deck is written, saved, presented and downloaded in the browser', async (t) => {
  const site = await isolatedSite(t);
  await page.goto(site.base + '/docs');
  await page.evaluate((x) => localStorage.setItem('artifact_token', x), site.token);
  await page.goto(site.base + '/?view=list');
  await page.locator('#new-page').click();
  await page.locator('.new-dialog [value="slides"]').check();
  await page.getByLabel('Title', { exact: true }).fill('Team plan');
  await page.getByRole('button', { name: 'Create', exact: true }).click();
  await page.waitForURL(site.base + '/review/team-plan.html?edit=deck');
  const stage = page.locator('#deck-stage'), status = page.locator('#status'), thumbs = page.locator('.deck-thumb');
  const part = (path) => stage.locator(`[data-path="${path}"]`);
  const content = () => page.evaluate(() => fetch('/api/artifacts/team-plan.html/content', { headers: { Authorization: `Bearer ${localStorage.getItem('artifact_token')}` } }).then((r) => r.json()));
  await part('title').getByText('Team plan').waitFor();
  assert.equal(await page.locator('#save').isDisabled(), true);

  await thumbs.nth(1).click();
  await part('title').click();
  await page.keyboard.type('Goals');
  await page.getByRole('button', { name: 'Add bullets' }).click();
  await page.keyboard.type('One');
  await page.keyboard.press('Enter');
  await page.keyboard.type('Two <b>');
  await page.locator('#deck-notes').fill('Say hello');
  await page.locator('#deck-new').click();
  await page.locator('[data-layout="table"]').click();
  await page.keyboard.type('Costs');
  await part('table.columns.0').click();
  for (const text of ['Item', 'USD', 'GPU', '12,500']) { await page.keyboard.type(text); await page.keyboard.press('Tab'); }
  await page.locator('#deck-up').click();
  await page.locator('#save').click();
  await status.getByText('Saved v2').waitFor();
  assert.deepEqual((await content()).content, { title: 'Team plan', slides: [
    { title: 'Costs', table: { columns: ['Item', 'USD'], rows: [['GPU', 12500], ['', '']] } }, { title: 'Goals', bullets: ['One', 'Two <b>'], notes: 'Say hello' }] });

  // Undo and redo take back whole steps; deleting is one.
  await thumbs.nth(1).click();
  await thumbs.nth(1).press('Delete');
  assert.equal(await thumbs.count(), 2);
  await page.keyboard.press('Control+z');
  assert.equal(await thumbs.count(), 3);
  await page.keyboard.press('Control+Shift+z');
  assert.equal(await thumbs.count(), 2);
  await page.keyboard.press('Control+z');
  assert.equal(await page.locator('#save').isDisabled(), true); // as it was saved

  // An unsaved draft outlives a reload; a version saved meanwhile is never overwritten unasked.
  await part('title').click();
  await page.keyboard.press('End');
  await page.keyboard.type(' in Q3');
  await page.waitForFunction(() => Object.values(sessionStorage).some((v) => v.includes('Costs in Q3')));
  page.once('dialog', (d) => d.accept());
  await page.reload();
  await status.getByText('Unsaved changes from before were put back').waitFor();
  const { renderTyped } = await import('../src/types.js');
  site.store.putTypedVersion(site.owner, 'team-plan.html', { doc: renderTyped('slides', { title: 'Theirs', slides: [{ title: 'x' }] }) }, {});
  await page.locator('#save').click();
  await page.getByText('Someone saved v3 while you were editing v2').waitFor();
  assert.equal((await content()).content.title, 'Theirs');
  await page.getByRole('button', { name: 'Save mine as the newest' }).click();
  await status.getByText('Saved v4').waitFor();
  assert.equal((await content()).content.slides[0].title, 'Costs in Q3');

  for (const [width, scheme] of [[1280, 'light'], [375, 'dark']]) {
    await page.setViewportSize({ width, height: 900 }); await page.emulateMedia({ colorScheme: scheme });
    const found = await new AxeBuilder({ page }).analyze();
    assert.deepEqual(found.violations.map((v) => [v.id, v.nodes[0].html.slice(0, 120)]), [], `${width} ${scheme}`);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, `${width} fits`);
  }
  await page.setViewportSize({ width: 1280, height: 900 });

  // The bar edits, presents and downloads it.
  await page.goto(site.base + (await page.locator('#cancel').getAttribute('href')));
  if (!(await page.locator('.page-bar').count())) { site.store.setVisibility(site.owner, 'team-plan.html', 'public'); await page.goto(site.base + '/pages/team-plan.html?bar=1'); }
  await page.locator('#page-edit-btn').waitFor();
  const deck = page.frameLocator('.page-frame');
  await page.locator('#page-present-btn').click();
  await deck.locator('body.presenting').waitFor();
  assert.equal(await deck.locator('#bar').isVisible(), false);
  await page.keyboard.press('3');
  assert.equal(await deck.locator('.slide.on h2').textContent(), 'Goals');
  await page.evaluate(() => document.exitFullscreen());
  await deck.locator('body:not(.presenting)').waitFor();
  await page.locator('#page-menu-btn').click();
  const [file] = await Promise.all([page.waitForEvent('download'), page.locator('[data-act="pptx"]').click()]);
  assert.equal(file.suggestedFilename(), 'team-plan.pptx');
});
