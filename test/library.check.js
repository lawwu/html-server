// Library, search, navigation, uploads, accounts and statistics in Chromium.
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { test } from 'node:test';
import AxeBuilder from '@axe-core/playwright';
import {
  base, browser, context, deferReads, errors, home, isolatedSite, makeServer, page, store, Store, token,
} from './browser-fixture.js';

test('search contains keyboard focus, restores it, and activates a result', async () => {
  await page.goto(base + '/docs');
  const invoker = page.locator('a.brand'); await invoker.focus();
  await page.keyboard.press('Control+k');
  for (const key of ['Tab', 'Shift+Tab', 'Tab']) {
    await page.keyboard.press(key);
    assert.equal(await page.evaluate(() => !!document.activeElement.closest('.search-modal')), true);
  }
  await page.keyboard.press('Escape');
  assert.equal(await invoker.evaluate((el) => document.activeElement === el), true);
  await page.keyboard.press('Control+k');
  await page.locator('.search-modal input').fill('Beta');
  await page.locator('.search-results a').first().waitFor();
  await page.keyboard.press('Enter');
  await page.waitForURL(base + '/pages/beta.md');
});

test('⌘Enter, ⌘-click and a middle click on a search result open it alone in a new tab', async () => {
  const search = async () => {
    await page.goto(base + '/about');
    await page.keyboard.press('Control+k');
    await page.locator('.search-modal input').fill('Links');
    await page.locator('.search-results a', { hasText: 'Links' }).first().waitFor();
  };
  for (const how of ['enter', 'click', 'middle']) {
    await search();
    const opened = context.waitForEvent('page');
    if (how === 'enter') await page.keyboard.press('ControlOrMeta+Enter');
    else await page.locator('.search-results a', { hasText: 'Links' }).first().click(how === 'click' ? { modifiers: ['ControlOrMeta'] } : { button: 'middle' });
    const tab = await opened;
    await tab.waitForLoadState();
    assert.equal(tab.url(), base + '/pages/links.html?bar=1', how);
    await tab.frameLocator('.page-frame').locator('#local').waitFor();
    assert.equal(await tab.locator('#left-sidebar').count(), 0, how);
    assert.equal(page.url(), base + '/about', how); // this tab stays where it was
    await tab.close();
  }
});

test('⌘K finds the docs after artifacts, first when searching from the docs, and opens the section', async () => {
  const search = async (path, words) => {
    await page.goto(base + path);
    await page.keyboard.press('Control+k');
    await page.locator('.search-modal input').fill(words);
    await page.locator('.search-results .page-kind', { hasText: 'Docs' }).first().waitFor();
    return page.locator('.search-results a').evaluateAll((all) => all.map((a) => a.getAttribute('href').startsWith('/docs')));
  };
  const outside = await search('/stats', 'note');
  assert.deepEqual([outside[0], outside.at(-1)], [false, true]);
  const inside = await search('/docs/guide/teams', 'note');
  assert.deepEqual([inside[0], inside.at(-1)], [true, false]);
  await search('/stats', 'webhook');
  assert.match(await page.locator('.search-status').textContent(), /No artifacts match/);
  await page.keyboard.press('Enter');
  await page.waitForURL(base + '/docs/guide/operations#webhooks');
  assert.equal(await page.locator('#left-sidebar a[aria-current="page"]').textContent(), 'Running a server');
  assert.equal(await page.locator('#left-sidebar a.on').evaluate((a) => a.getBoundingClientRect().bottom <= innerHeight), true);
  assert.deepEqual((await new AxeBuilder({ page }).include('#left-sidebar').analyze()).violations, []);
  await page.setViewportSize({ width: 375, height: 812 });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
});

test('MCP tools have linked groups with independent sorting on desktop and mobile', async () => {
  await page.goto(base + '/docs#tools'); // where the tools were
  await page.waitForURL(base + '/docs/mcp#tools');
  const links = page.locator('#tools + ul a');
  const contents = page.locator('.toc');
  for (const link of await links.all()) {
    const hash = await link.getAttribute('href');
    const heading = page.locator('article h3' + hash);
    assert.equal(await heading.count(), 1);
    assert.equal(await heading.textContent(), await link.textContent());
    assert.equal(await contents.locator(`a[href="${hash}"]`).count(), 1);
  }
  await links.getByText('Share pages', { exact: true }).click();
  await page.waitForURL(base + '/docs/mcp#share-pages');
  const sharing = page.getByRole('table', { name: 'Share pages' });
  await sharing.getByRole('button', { name: 'Tool', exact: true }).click();
  const names = () => sharing.locator('tbody td:first-child').allTextContents();
  const ascending = ['create_share_link', 'get_share_link', 'list_collaborators', 'list_share_links', 'list_teams', 'revoke_collaborator', 'revoke_share_link', 'rotate_share_link', 'set_collaborator', 'set_page_visibility'];
  assert.deepEqual(await names(), ascending);
  await contents.getByRole('link', { name: 'Review comments' }).click();
  await page.waitForURL(base + '/docs/mcp#review-comments');
  await page.setViewportSize({ width: 375, height: 812 });
  const comments = page.getByRole('table', { name: 'Review comments' });
  await comments.getByRole('button', { name: 'Title' }).press('Enter');
  assert.equal(await comments.locator('tbody tr:first-child code').textContent(), 'add_comment');
  await sharing.getByRole('button', { name: 'Tool', exact: true }).click();
  assert.deepEqual(await names(), ascending.toReversed());
  assert.equal(await comments.locator('[aria-sort]').getAttribute('aria-sort'), 'ascending');
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
});

test('Docs links to endpoint groups from both indexes and sorts each table independently', async () => {
  await page.goto(base + '/docs/api#endpoints');
  const contents = page.locator('.toc');
  const index = page.locator('#endpoints + ul');
  const groups = await page.locator('#endpoints ~ h3').allTextContents();
  assert.deepEqual(await index.getByRole('link').allTextContents(), groups);
  await index.getByRole('link', { name: 'Users and tokens' }).click();
  await page.waitForURL(base + '/docs/api#users-and-tokens');
  const users = page.getByRole('table', { name: 'Users and tokens' });
  assert.equal(await users.count(), 1);
  await users.getByRole('columnheader', { name: 'Method' }).click();
  assert.equal(await users.locator('tbody tr:first-child td:first-child').textContent(), 'DELETE');
  await contents.getByRole('link', { name: 'Assets', exact: true }).click();
  await page.waitForURL(base + '/docs/api#assets');
  const assets = page.getByRole('table', { name: 'Assets', exact: true });
  await assets.getByRole('button', { name: 'Method' }).press('Space');
  assert.deepEqual(await assets.locator('tbody td:first-child').allTextContents(), ['DELETE', 'GET', 'GET', 'PUT']);
  assert.equal(await users.locator('[aria-sort]').getAttribute('aria-sort'), 'ascending');
  assert.equal(await page.locator('article table thead th:not(:has(button))').count(), 0);
  await page.setViewportSize({ width: 375, height: 812 });
  await assets.getByRole('button', { name: 'Method' }).click();
  assert.deepEqual(await assets.locator('tbody td:first-child').allTextContents(), ['PUT', 'GET', 'GET', 'DELETE']);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
});

test('an empty library offers upload and examples, while a filtered miss offers Clear filters', async () => {
  const fresh = new Store(join(home, 'empty.db')), app = makeServer(fresh);
  await new Promise((r) => app.listen(0, '127.0.0.1', r));
  const site = `http://127.0.0.1:${app.address().port}`;
  try {
    await page.setViewportSize({ width: 375, height: 812 });
    await page.goto(site + '/');
    assert.equal(await page.locator('#q, #sort, #select, .vt').evaluateAll((els) => els.some((el) => el.offsetWidth)), false);
    assert.equal(await page.locator('[data-publish-signin]').isVisible(), true);
    await page.getByRole('button', { name: 'Upload your first page' }).click();
    await page.locator('.upload-dialog').waitFor();
    await page.keyboard.press('Escape');
    await page.getByRole('link', { name: 'Browse gallery' }).click();
    await page.locator('.card').first().waitFor();
    await page.goto(site + '/?concept_type=Metric');
    await page.getByText('No matches.', { exact: true }).waitFor();
    await page.getByRole('link', { name: 'Clear filters' }).click();
    await page.waitForURL(site + '/');
    await page.locator('[data-first-upload]').waitFor();
  } finally {
    await page.goto('about:blank');
    await new Promise((r) => app.close(r));
    fresh.close();
  }
});

test('the logo opens independent page windows with keyboard, pause and reduced motion controls', async () => {
  for (const [i, slug] of ['alpha.md', 'beta.md'].entries()) store.countView(store.find(slug), 1, [`192.0.2.${i + 1}`, 'Browser'], 'url');
  await page.clock.install();
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.goto(base + '/');
  await page.locator('a.brand').click();
  await page.waitForURL(base + '/?home=1');
  const recent = page.getByRole('region', { name: 'Recently uploaded' });
  const popular = page.getByRole('region', { name: 'Popular pages' });
  const current = (group) => group.getByRole('link').getAttribute('href');
  const first = await current(recent), other = await current(popular);
  const history = await page.evaluate(() => window.history.length);
  await page.evaluate(() => scrollTo(0, document.body.scrollHeight));
  assert.equal(await page.locator('.windows iframe').count(), 2);
  assert.equal(await page.getByRole('button', { name: 'Play rotation' }).count(), 2);
  await page.clock.fastForward(20000);
  assert.equal(await current(recent), first);
  await recent.getByRole('button', { name: 'Next preview' }).click();
  assert.notEqual(await current(recent), first);
  assert.equal(await current(popular), other);
  await page.keyboard.press('ArrowLeft');
  assert.equal(await current(recent), first);
  await recent.getByRole('button', { name: 'Play rotation' }).click();
  await page.clock.fastForward(8500);
  assert.notEqual(await current(recent), first);
  await recent.getByRole('button', { name: 'Pause rotation' }).click();
  const paused = await current(recent);
  await page.clock.fastForward(20000);
  assert.equal(await current(recent), paused);
  assert.equal(await page.evaluate(() => window.history.length), history);
  await page.getByRole('navigation', { name: 'Site' }).getByRole('link', { name: 'Artifacts' }).click();
  await page.waitForURL(base + '/');
  assert.equal(await page.locator('#results').count(), 1);
});

test('first publish copies the CLI command and waits for the upload results to be dismissed', async (t) => {
  const library = new Store(':memory:');
  const key = library.createUser('publisher', true);
  const app = makeServer(library);
  await new Promise((r) => app.listen(0, '127.0.0.1', r));
  t.after(async () => { await new Promise((r) => app.close(r)); library.close(); });
  const origin = `http://127.0.0.1:${app.address().port}`;
  await page.setViewportSize({ width: 375, height: 812 });
  await page.emulateMedia({ reducedMotion: 'reduce', colorScheme: 'dark' });
  await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin });
  await page.goto(origin);
  const heading = page.getByRole('heading', { name: 'Publish your first page' });
  await heading.waitFor();
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  assert.equal(await page.locator('.hero__media img').evaluate((img) => img.naturalWidth > 0), true);
  assert.equal(await page.locator('.hero').evaluate((el) => el.getAnimations({ subtree: true }).length), 0);
  await page.keyboard.press('Tab');
  assert.equal(await page.locator('.skip-link').evaluate((el) => el === document.activeElement), true);
  await page.keyboard.press('Enter');
  await page.keyboard.press('Tab');
  assert.equal(await page.evaluate(() => document.activeElement.id), 'upload');
  const scan = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21aa']).analyze();
  assert.deepEqual(scan.violations.map((v) => v.id), []);
  await page.getByRole('button', { name: 'Copy command' }).click();
  await page.locator('.command[data-feedback]').waitFor();
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), 'html-server put index.html');

  await page.locator('#upload').click();
  const dialog = page.locator('dialog.upload-dialog[open]');
  await dialog.getByRole('button', { name: 'Copy CLI command' }).click();
  await dialog.getByText('Copied', { exact: true }).waitFor();
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), 'html-server put index.html');
  await dialog.getByRole('button', { name: 'Close' }).click();
  assert.equal(await heading.isVisible(), true);
  assert.equal(await drop([['private.md', '# Only me']]), true);
  await dialog.getByLabel('Sign-in token').fill(key);
  await dialog.getByRole('checkbox', { name: /Private/ }).check();
  await dialog.getByRole('button', { name: 'Upload', exact: true }).click();
  const share = dialog.getByRole('link', { name: 'Open private.md' });
  await share.waitFor();
  assert.match(await share.getAttribute('href'), /^\/v\/[^/]+\?v=1$/);
  assert.equal(await heading.isVisible(), true);
  assert.equal(await page.locator('[data-publish-signin]').isHidden(), true);
  await drop([['public.md', '# Released']]);
  await dialog.getByRole('checkbox', { name: /Private/ }).uncheck();
  await dialog.getByRole('button', { name: 'Upload', exact: true }).click();
  await dialog.getByRole('link', { name: 'Open public.md' }).waitFor();
  await dialog.getByRole('button', { name: 'Close' }).click();
  await page.locator('.card[data-slug="public.md"]').waitFor();
  assert.equal(await heading.count(), 0);
  assert.equal(await page.locator('.card[data-slug="private.md"]').count(), 0);
});

test('Docs opens a menu of its pages on hover and focus; Escape puts it away; phones list them', async () => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(base + '/gallery');
  const docs = page.locator('.has-sub > a');
  const api = page.locator('.subnav a', { hasText: 'API' });
  assert.equal(await api.isVisible(), false);
  await docs.hover();
  assert.equal(await api.isVisible(), true);
  await page.keyboard.press('Escape');
  assert.equal(await api.isVisible(), false);
  await page.mouse.move(640, 600);
  await docs.focus();
  await page.keyboard.press('Tab');
  await page.keyboard.press('Tab');
  assert.equal(await api.evaluate((el) => el === document.activeElement), true);
  await page.keyboard.press('Escape');
  assert.equal(await api.isVisible(), false);
  assert.equal(await docs.evaluate((el) => el === document.activeElement), true);
  await docs.hover();
  await page.mouse.move(640, 600);
  await docs.hover();
  await api.click();
  await page.waitForURL(base + '/docs/api');
  await page.setViewportSize({ width: 390, height: 844 });
  await page.locator('[data-menu-toggle]').click();
  await page.locator('.subnav a', { hasText: 'MCP' }).click();
  await page.waitForURL(base + '/docs/mcp');
});

test('mobile navigation, search and filters return focus and preserve the chosen layout', async () => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(base + '/');
  const menu = page.locator('[data-menu-toggle]');
  await menu.click();
  const link = page.locator('.site-nav').getByText('Gallery');
  await link.focus();
  await page.keyboard.press('Escape');
  assert.equal(await link.isVisible(), false);
  assert.equal(await menu.evaluate((el) => el === document.activeElement), true);
  await menu.click();
  await link.click();
  await page.waitForURL(base + '/gallery');
  const tags = page.locator('.filters summary');
  await tags.click();
  const tag = page.locator('.chip[data-category="machine-learning"]');
  await tag.focus();
  await page.keyboard.press('Escape');
  assert.equal(await tags.evaluate((el) => el === document.activeElement), true);
  assert.equal(await tag.isVisible(), false);
  await page.getByRole('link', { name: 'List view' }).click();
  await tags.click();
  await tag.click();
  await page.waitForURL(/category=machine-learning/);
  assert.equal(await page.locator('#results').getAttribute('class'), 'list');
  assert.equal(await tags.textContent(), 'Machine learning');
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  const search = page.locator('[data-quick-search]');
  await search.click();
  await page.locator('.search-modal input').fill('Beta');
  await page.locator('.search-results a[role=option][aria-selected=true]').first().waitFor();
  const scan = await new AxeBuilder({ page }).include('.search-modal').analyze();
  assert.deepEqual(scan.violations.map((v) => v.id), []);
  await page.getByRole('button', { name: 'Close search' }).click();
  assert.equal(await search.evaluate((el) => el === document.activeElement), true);
});

test('the tag filter and note menu fit a narrow phone with a scrollbar', async () => {
  await page.setViewportSize({ width: 320, height: 640 });
  await page.goto(base + '/gallery');
  await page.locator('.filters summary').click();
  assert.equal(await page.locator('.library-tools').evaluate((tools) => {
    const panel = tools.querySelector('.chips').getBoundingClientRect();
    const row = tools.getBoundingClientRect();
    return panel.left >= row.left - 1 && panel.right <= row.right + 1;
  }), true);

  await page.goto(base + '/pages/alpha.md');
  await page.evaluate(() => document.fonts.ready);
  const brand = await page.locator('.brand').boundingBox();
  const toggle = await page.locator('[data-menu-toggle]').boundingBox();
  assert.ok(toggle.y < brand.y + brand.height, 'navigation stays beside the logo');
  await page.locator('.reading-menu summary').click();
  const menu = await page.locator('.user-menu-panel').boundingBox();
  assert.ok(menu.x > 0 && menu.x + menu.width < 320, 'the account menu has space on both sides');
});

test('the explorer and tag filter work as links and disclosures without JavaScript', async (t) => {
  store.putVersion(store.userForToken(token).id, 'manual/check.md', Buffer.from('# Manual check'));
  const noJS = await browser.newPage({ javaScriptEnabled: false, viewport: { width: 375, height: 812 } });
  t.after(() => noJS.close());
  await noJS.goto(base + '/');
  const folder = noJS.locator('.tree a[href="/manual/"]');
  await folder.focus();
  await noJS.keyboard.press('Tab');
  await noJS.keyboard.press('Enter');
  await noJS.locator('.tree a[href="/manual/check.md"]').waitFor();
  await folder.click();
  await noJS.waitForURL(base + '/manual/');
  await noJS.goto(base + '/gallery?q=example&view=list');
  await noJS.locator('.filters summary').click();
  await noJS.locator('.chip[data-category="machine-learning"]').click();
  const params = new URL(noJS.url()).searchParams;
  assert.equal(params.get('category'), 'machine-learning');
  assert.equal(params.get('view'), 'list');
  assert.equal(params.get('q'), 'example');
});

test('fallback search leaves Enter for all pages until a title is selected', async () => {
  await page.route('**/api/search?*', (r) => r.fulfill({ status: 429, headers: { 'Retry-After': '12' }, body: '' }));
  await page.goto(base + '/');
  await page.keyboard.press('Control+k');
  await page.locator('.search-modal input').fill('Beta');
  await page.locator('.search-status', { hasText: 'Retry in 12s' }).waitFor();
  assert.equal(await page.locator('.search-results [aria-selected=true]').count(), 0);
  await page.keyboard.press('Enter');
  await page.waitForURL(base + '/?q=Beta');
  await page.unroute('**/api/search?*');
  await page.route('**/api/search?*', (r) => r.abort());
  await page.keyboard.press('Control+k');
  await page.locator('.search-modal input').fill('Beta');
  await page.locator('.search-status', { hasText: 'Titles only' }).waitFor();
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Enter');
  await page.waitForURL(base + '/pages/beta.md');
});

test('a search starting with no results reports its newly inserted card', async () => {
  await page.goto(base + '/?q=zzznomatches');
  await page.locator('#q').fill('Alpha');
  await page.waitForFunction(() => document.getElementById('count').textContent === '1 match');
  assert.equal(await page.locator('.card:visible').count(), 1);
});

test('Upload offers the CLI before file selection and copies only the current, valid folder', async () => {
  store.putVersion(store.userForToken(token).id, 'cli-demo/notes/title.md', Buffer.from('# Title'));
  await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: base });
  await page.setViewportSize({ width: 320, height: 640 });
  await page.goto(base + '/cli-demo/notes/');
  await page.locator('#upload').click();
  const dialog = page.getByRole('dialog', { name: 'Upload' });
  const copy = dialog.getByRole('button', { name: 'Copy CLI command' });
  const folder = dialog.getByLabel('Folder for artifacts');
  const code = dialog.locator('#upload-command');
  assert.equal(await code.textContent(), 'html-server put index.html --folder cli-demo/notes');
  const guide = dialog.getByRole('link', { name: 'Setup guide' });
  assert.equal(await guide.getAttribute('href'), '/docs#command-line');
  const [docs] = await Promise.all([page.waitForEvent('popup'), guide.click()]);
  await docs.locator('#command-line').waitFor();
  await docs.close();
  await dialog.getByLabel('Sign-in token').fill('never-copy-this');
  await dialog.getByLabel('Version note').fill('keep this in the form');
  await folder.fill('/projects/発表/');
  assert.equal(await dialog.evaluate((d) => d.scrollWidth <= d.clientWidth), true);
  await copy.click();
  await dialog.getByText('Copied', { exact: true }).waitFor();
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), 'html-server put index.html --folder projects/発表');
  for (const invalid of ['team reports', 'api/notes', 'a/../b', '--private', 'x;echo', 'X'.repeat(101)]) {
    await folder.fill(invalid);
    assert.equal(await copy.isVisible(), false, invalid);
    assert.doesNotMatch(await code.textContent(), /html-server/);
  }
  await folder.fill('');
  assert.equal(await code.textContent(), 'html-server put index.html');
  await dialog.getByLabel('Sign-in token').fill('');
  await drop([['upload.md', '# A page']]);
  assert.equal(await copy.isVisible(), false);
  await dialog.getByRole('button', { name: 'Remove upload.md' }).click();
  assert.equal(await copy.isVisible(), true);
  assert.equal(await dialog.getByLabel('Version note').inputValue(), 'keep this in the form');
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'hidden' });
});

test('uploads distinguish the folder default from explicitly choosing no team', async () => {
  const owner = store.userForToken(token);
  store.createTeam(owner, 'browser-docs');
  store.setTeamMember(owner, 'browser-docs', owner.name);
  store.setFolderTeam(owner, 'browser-handbook', 'browser-docs', { teamOnly: true });
  await page.addInitScript((t) => { if (window === window.top) localStorage.setItem('artifact_token', t); }, token);
  await page.goto(base + '/');
  for (const [name, team] of [['shared.md', 'browser-docs'], ['personal.md', null]]) {
    await page.locator('#upload').click();
    const dialog = page.locator('.upload-dialog');
    await dialog.locator('[name=folder]').fill('browser-handbook');
    await dialog.locator('input[type=file]:not([webkitdirectory])').setInputFiles({ name, mimeType: 'text/markdown', buffer: Buffer.from('# Notes') });
    if (!team) await dialog.locator('[name=team]').selectOption({ label: 'No team' });
    await dialog.getByRole('button', { name: 'Upload', exact: true }).click();
    await dialog.getByText('Uploaded 1.', { exact: true }).waitFor();
    const saved = store.find('browser-handbook/' + name);
    assert.deepEqual([saved.team, saved.visibility], [team, team ? 'team' : 'private']);
    await dialog.getByRole('button', { name: 'Close' }).click();
  }
});

test('uploading a new version refreshes its gallery preview and preserves unchanged previews', async () => {
  const slug = 'preview-refresh.html';
  store.putVersion(store.userForToken(token).id, slug, Buffer.from('<title>Preview draft</title><p>First preview</p>'));
  await page.addInitScript((t) => { if (window === window.top) localStorage.setItem('artifact_token', t); }, token);
  await page.goto(base + '/docs');
  await page.goto(base + '/');
  const card = page.locator(`.card[data-slug="${slug}"]`);
  const preview = card.frameLocator('iframe');
  const draft = preview.getByText('First preview', { exact: true });
  await draft.evaluate((p) => { p.dataset.loaded = 'yes'; });
  const alpha = page.frameLocator('.card[data-slug="alpha.md"] iframe').getByRole('heading', { name: 'Alpha', exact: true });
  await alpha.evaluate((h) => { h.dataset.loaded = 'yes'; });

  await page.locator('#q').fill('Alpha');
  await card.waitFor({ state: 'hidden' });
  await page.locator('#q').fill('');
  await card.waitFor();
  await page.locator('#sort').selectOption('title');
  await page.locator('#results[aria-busy="false"]').waitFor();
  assert.equal(await draft.getAttribute('data-loaded'), 'yes');

  await page.locator('#upload').click();
  const dialog = page.locator('.upload-dialog');
  await dialog.locator('input[type="file"]:not([webkitdirectory])').setInputFiles({
    name: slug, mimeType: 'text/html', buffer: Buffer.from('<title>Preview revised</title><p>Second preview</p>'),
  });
  await dialog.getByRole('button', { name: 'Upload', exact: true }).click();
  await dialog.getByText('Uploaded 1.').waitFor();
  await dialog.getByRole('button', { name: 'Close' }).click();
  await card.getByRole('heading', { name: 'Preview revised' }).waitFor();
  await preview.getByText('Second preview', { exact: true }).waitFor();
  assert.equal(await alpha.getAttribute('data-loaded'), 'yes');
  await page.goBack();
  assert.equal(page.url(), base + '/docs');
});

for (const [change, replace] of [['a new version', false], ['a replacement page at the same address', true]]) {
  test(`gallery filters keep ${change} after discovering it on a hidden card`, async () => {
    const owner = store.userForToken(token).id;
    const slug = replace ? 'replace-ledger.html' : 'revise-ledger.html';
    const put = (title, body) => store.putVersion(owner, slug, Buffer.from(`<title>${title}</title><p>${body}</p>`));
    put('Ledger totals draft', 'First amount');
    await page.goto(base + '/?q=Ledger');
    const card = page.locator(`.card[data-slug="${slug}"]`);
    const preview = card.frameLocator('iframe');
    await preview.getByText('First amount').waitFor();
    await page.locator('#q').fill('Alpha');
    await card.waitFor({ state: 'hidden' });

    if (replace) { store.apply(owner, slug, 'trash'); store.apply(owner, slug, 'purge'); }
    put('Ledger totals revised', 'New amount');
    await page.locator('#q').fill('totals');
    await card.getByRole('heading', { name: 'Ledger totals revised' }).waitFor();
    await preview.getByText('New amount').waitFor();

    await page.locator('#q').fill('Ledger');
    await card.locator('h2 mark').filter({ hasText: 'Ledger' }).waitFor();
    assert.equal(await card.locator('h2').textContent(), 'Ledger totals revised');
    await preview.getByText('New amount').waitFor();
  });
}

test('a gallery search that discovers a moved page invalidates its old address', async () => {
  const owner = store.userForToken(token).id;
  const oldSlug = 'travel-budget.html', newSlug = 'archive/travel-budget.html';
  store.putVersion(owner, oldSlug, Buffer.from('<title>Travel budget draft</title><p>First budget</p>'));
  const reads = [];
  page.on('request', (r) => { if (new URL(r.url()).searchParams.has('fragment')) reads.push(r.url()); });
  await page.goto(base + '/?q=Travel');
  const oldCard = page.locator(`.card[data-slug="${oldSlug}"]`);
  const movedCard = page.locator(`.card[data-slug="${newSlug}"]`);
  const search = page.locator('#q');
  await oldCard.frameLocator('iframe').getByText('First budget').waitFor();
  await search.fill('Alpha');
  await oldCard.waitFor({ state: 'hidden' });
  const before = reads.length;
  await search.fill('Travel');
  await oldCard.waitFor();
  assert.equal(reads.length, before, 'an unchanged query reuses its cached results');
  await search.fill('Alpha');
  await oldCard.waitFor({ state: 'hidden' });

  store.movePages(owner, [{ from: oldSlug, to: newSlug }]);
  store.putVersion(owner, newSlug, Buffer.from('<title>Travel budget final</title><p>Revised budget</p>'));
  await search.fill('final');
  await movedCard.frameLocator('iframe').getByText('Revised budget').waitFor();
  await search.fill('Travel');
  await page.locator('.card:visible h2 mark').filter({ hasText: 'Travel' }).waitFor();
  assert.equal(await oldCard.isVisible(), false);
  assert.equal(await movedCard.isVisible(), true);
});

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
/** Drop files on the page the way a browser does (a DataTransfer of Files), after dragging them in. */
const drop = (files) => page.evaluate((files) => {
  const dt = new DataTransfer();
  for (const [name, body] of files) dt.items.add(new File([body], name));
  document.body.dispatchEvent(new DragEvent('dragenter', { dataTransfer: dt, bubbles: true }));
  const overlay = document.body.classList.contains('dropping');
  document.body.dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true }));
  return overlay && !document.body.classList.contains('dropping');
}, files);

test('late sign-in cannot replace the latest account, and the menu never requests recent pages', async () => {
  const second = store.createUser('latest-sign-in');
  await deferReads(['/api/me', '/api/recent']);
  await page.goto(base + '/docs');
  await page.locator('.user-menu-btn').click();
  const input = page.getByLabel('Sign in with your token');
  await input.fill(token);
  await input.press('Enter');
  await page.waitForFunction(() => testReads.length === 1);
  await input.fill(second);
  await input.press('Enter');
  await page.waitForFunction(() => testReads.length === 2);
  await page.evaluate(() => testReads[1].respond('{}'));
  await page.waitForFunction(() => testReads.length === 3);
  assert.deepEqual(await page.evaluate(() => testReads.map((r) => r.path)), ['/api/me', '/api/me', '/api/me']);
  await page.evaluate(() => {
    testReads[2].respond(JSON.stringify({ name: 'latest-sign-in' }));
    testReads[0].respond('{}');
  });
  await page.locator('[data-session-who]', { hasText: 'latest-sign-in' }).waitFor();
  assert.equal(await page.evaluate((t) => localStorage.getItem('artifact_token') === t, second), true);
});

test('gallery keeps the latest results when older reads fail, and recovers from a current failure', async () => {
  await deferReads(['/?fragment=1']);
  await page.goto(base + '/');
  await page.locator('#q').fill('Alpha');
  await page.waitForFunction(() => testReads.length === 1);
  await page.locator('#q').fill('Beta');
  await page.waitForFunction(() => testReads.length === 2);
  await page.evaluate(() => testReads[1].respond('<div data-count="Beta results"></div><div class="cards"></div>'));
  await page.getByText('Beta results', { exact: true }).waitFor();
  await page.evaluate(() => testReads[0].fail());
  assert.equal(await page.locator('#count').textContent(), 'Beta results');
  await page.locator('#q').fill('Gamma');
  await page.waitForFunction(() => testReads.length === 3);
  await page.evaluate(() => testReads[2].fail());
  await page.getByText('Search failed. Showing previous results. Press Enter to retry.', { exact: true }).waitFor();
  await page.locator('#q').press('Enter');
  await page.waitForFunction(() => testReads.length === 4);
  await page.evaluate(() => testReads[3].respond('<div data-count="Recovered"></div><div class="cards"></div>'));
  await page.getByText('Recovered', { exact: true }).waitFor();
  assert.equal(await page.locator('#results').getAttribute('aria-busy'), 'false');
});

test('search coalesces pending queries, clears stale selections and reuses public hits only until close', async () => {
  await deferReads(['/api/search?']);
  await page.goto(base + '/docs');
  await page.keyboard.press('Control+k');
  const input = page.locator('.search-modal input');
  const results = page.locator('.search-results');
  await input.fill('Alpha');
  await page.waitForFunction(() => testReads.length === 1);
  await input.fill(' Alpha ');
  await page.evaluate(() => testReads[0].respond(JSON.stringify({ results: [
    { visibility: 'public', title: 'Alpha notes', title_highlight: '[Alpha] notes', snippet: 'one [alpha] hit', url: '/pages/alpha.md' },
    { visibility: 'public', title: 'Plain title', url: '/pages/beta.md' },
  ] })));
  await results.locator('mark').first().waitFor();
  assert.deepEqual(await results.locator('mark').allTextContents(), ['Alpha', 'alpha']);
  await input.press('ArrowDown');
  assert.deepEqual(await results.locator('[aria-selected=true]').allTextContents(), ['Plain title']);
  await input.fill('Beta');
  assert.equal(await results.locator('li').count(), 0);
  await page.waitForFunction(() => testReads.length === 2);
  await input.fill('Alpha');
  await page.evaluate(() => testReads[1].fail());
  assert.equal(await results.locator('.r-title').first().textContent(), 'Alpha notes');
  assert.equal(await page.evaluate(() => testReads.length), 2);
  await page.keyboard.press('Escape');
  await page.keyboard.press('Control+k');
  await input.fill('Alpha');
  await page.waitForFunction(() => testReads.length === 3);
  await page.evaluate(() => {
    const tree = document.createElement('div');
    tree.className = 'tree';
    for (let i = 0; i < 30; i++) {
      const link = document.createElement('a');
      link.href = '/item-' + Math.floor(i / 2);
      link.textContent = 'MyAlphaPage ' + i;
      tree.append(link);
    }
    document.body.prepend(tree);
    testReads[2].fail();
  });
  await results.locator('li').first().waitFor();
  assert.deepEqual(await results.locator('.r-title').allTextContents(), Array.from({ length: 12 }, (_, i) => 'MyAlphaPage ' + 2 * i));
});

test('closing and reopening search invalidates old results, including the same query', async () => {
  await deferReads(['/api/search?']);
  await page.goto(base + '/docs');
  await page.keyboard.press('Control+k');
  await page.locator('.search-modal input').fill('Beta');
  await page.waitForFunction(() => testReads.length === 1);
  await page.keyboard.press('Escape');
  await page.keyboard.press('Control+k');
  await page.locator('.search-modal input').fill('Beta');
  await page.waitForFunction(() => testReads.length === 2);
  await page.evaluate(() => testReads[1].respond(JSON.stringify({ results: [{ title: 'Current Beta', url: '/pages/beta.md' }] })));
  await page.getByText('Current Beta', { exact: true }).waitFor();
  await page.evaluate(() => testReads[0].respond(JSON.stringify({ results: [{ title: 'Obsolete Beta', url: '/pages/alpha.md' }] })));
  assert.equal(await page.locator('.search-results').textContent(), 'Current Beta');
  await page.keyboard.press('Enter');
  await page.waitForURL(base + '/pages/beta.md');
});

test('upload freezes a batch, refuses repeated submission and closing, and queues dropped files', async () => {
  await page.addInitScript((t) => { if (window === window.top) localStorage.setItem('artifact_token', t); }, token);
  await page.goto(base + '/');
  await drop([['batch-one.md', '# One'], ['batch-two.md', '# Two']]);
  const dialog = page.locator('.upload-dialog');
  await dialog.getByLabel('Folder for artifacts').fill('batch');
  let release;
  const held = new Promise((r) => { release = r; });
  await page.route('**/api/artifacts/batch/batch-one.md?summary=1', async (route) => { await held; await route.continue(); });
  await dialog.locator('[type="submit"]').click();
  await page.waitForFunction(() => document.querySelector('.upload-dialog form').getAttribute('aria-busy') === 'true');
  assert.equal(await dialog.getByLabel('Folder for artifacts').isDisabled(), true);
  await dialog.locator('form').evaluate((form) => form.dispatchEvent(new SubmitEvent('submit', { cancelable: true })));
  await page.keyboard.press('Escape');
  assert.equal(await dialog.isVisible(), true);
  await drop([['batch-next.md', '# Next']]);
  release();
  await dialog.getByText('Uploaded 2.', { exact: true }).waitFor();
  for (const name of ['batch-one.md', 'batch-two.md']) assert.equal(store.describe('batch/' + name).latest_version, 1);
  assert.equal(store.find('batch/batch-next.md'), undefined);
  await dialog.locator('[type="submit"]').click();
  await dialog.getByText('Uploaded 1.', { exact: true }).waitFor();
  assert.equal(store.describe('batch/batch-next.md').latest_version, 1);
});

test('upload refreshes partial successes after sign-in fails and retries only unfinished files', async () => {
  await page.addInitScript((t) => { if (window === window.top) localStorage.setItem('artifact_token', t); }, token);
  await page.goto(base + '/');
  await drop([['partial-one.md', '# Partial one'], ['partial-two.md', '# Partial two']]);
  let attempts = 0;
  await page.route('**/api/artifacts/partial-two.md?summary=1', (route) => ++attempts === 1
    ? route.fulfill({ status: 401, contentType: 'application/json', body: '{"error":"expired token"}' }) : route.continue());
  const dialog = page.locator('.upload-dialog');
  await dialog.locator('[type="submit"]').click();
  await dialog.getByText(/Uploaded 1\. That token/).waitFor();
  await page.locator('.card[data-slug="partial-one.md"]').waitFor({ state: 'attached' });
  assert.equal(await dialog.getByLabel('Sign-in token').isVisible(), true);
  await dialog.locator('[type="submit"]').click();
  await dialog.getByText('Uploaded 1.', { exact: true }).waitFor();
  assert.equal(store.describe('partial-one.md').latest_version, 1);
  assert.equal(store.describe('partial-two.md').latest_version, 1);
});

test('an admin can sign in from Select, feature a page and unfeature it on a later visit', async () => {
  store.putVersion(store.userForToken(token).id, 'spotlight.md', Buffer.from('# Spotlight'));
  await page.goto(base + '/');
  await page.locator('#select').click();
  const bulk = page.locator('#bulk');
  const feature = bulk.getByRole('button', { name: 'Feature', exact: true });
  const unfeature = bulk.getByRole('button', { name: 'Unfeature' });
  assert.equal(await feature.isVisible(), false);
  assert.equal(await unfeature.isVisible(), false);

  await bulk.getByLabel('Token').fill(token);
  await bulk.getByRole('button', { name: 'Save' }).click();
  await page.locator('.card[data-slug="spotlight.md"] .pick input').check();
  await feature.click();
  await page.locator('.card.pinned[data-slug="spotlight.md"]').waitFor();

  await page.reload(); // the top bar now has a cached name, but Select still needs the role
  await page.locator('#select').click();
  await page.locator('.card.pinned[data-slug="spotlight.md"] .pick input').check();
  await unfeature.click();
  await page.locator('.card[data-slug="spotlight.md"]:not(.pinned)').waitFor();
});

test('bulk feature and unfeature each send one request for the selection', async () => {
  await page.addInitScript(t => { if (window === window.top) localStorage.setItem('artifact_token', t); }, token);
  const sent = [];
  page.on('request', r => { if (['POST', 'DELETE'].includes(r.method()) && /\/pins?$/.test(r.url())) sent.push(new URL(r.url()).pathname); });
  for (const slug of ['feature-one.md', 'feature-two.md']) store.putVersion(store.userForToken(token).id, slug, '# Spotlight');
  await page.goto(base + '/');
  await page.locator('#select').click();
  for (const slug of ['feature-one.md', 'feature-two.md']) await page.locator(`.card[data-slug="${slug}"] .pick input`).check();
  await page.locator('#bulk [data-act="pin"]').click();
  await page.getByText('Featured 2 of 2.', { exact: true }).waitFor();
  await page.locator('#bulk [data-act="unpin"]').click();
  await page.getByText('Unfeatured 2 of 2.', { exact: true }).waitFor();
  assert.deepEqual(sent, ['/api/pins', '/api/pins']);
});

test('bulk actions recover from rejected credentials and hide pin controls for the next non-admin', async () => {
  const expiring = store.createUser('temporary-admin', true);
  await page.addInitScript((t) => { if (window === window.top) localStorage.setItem('artifact_token', t); }, expiring);
  await page.goto(base + '/?q=Alpha'); // the home page shows 24 cards, and this one isn't among the newest
  await page.locator('#select').click();
  const bulk = page.locator('#bulk');
  await bulk.getByRole('button', { name: 'Unfeature' }).waitFor();
  store.resetToken('temporary-admin');
  await page.locator('.card[data-slug="alpha.md"] .pick input').check();
  await page.locator('#bulk-tag').fill('test');
  await page.locator('#bulk [data-act="add"]').click();
  await bulk.getByLabel('Token').fill(store.createUser('regular-user'));
  await bulk.getByRole('button', { name: 'Save' }).click();
  await page.getByTitle('Signed in as regular-user').waitFor();
  assert.equal(await bulk.getByRole('button', { name: 'Feature', exact: true }).isVisible(), false);
  assert.equal(await bulk.getByRole('button', { name: 'Unfeature' }).isVisible(), false);
  assert.equal(await bulk.getByRole('button', { name: 'Add tag' }).isEnabled(), true);
});

test('move guards pending writes, then allows correcting a failed destination', async () => {
  await page.addInitScript((t) => { if (window === window.top) localStorage.setItem('artifact_token', t); }, token);
  await page.goto(base + '/review/versions.md?move=1');
  const dialog = page.locator('.move-dialog');
  let release, attempts = 0;
  const held = new Promise((r) => { release = r; });
  await page.route('**/api/moves', async (route) => {
    attempts++;
    await held;
    await route.fulfill({ status: 409, contentType: 'application/json', body: '{"error":"Address is occupied"}' });
  });
  await dialog.locator('[type="submit"]').click();
  await dialog.locator('form').evaluate((form) => form.dispatchEvent(new SubmitEvent('submit', { cancelable: true })));
  await page.keyboard.press('Escape');
  assert.equal(await dialog.isVisible(), true);
  assert.equal(await dialog.getByLabel('Folder', { exact: true }).isDisabled(), true);
  release();
  await dialog.getByText('Address is occupied', { exact: true }).waitFor();
  assert.equal(attempts, 1);
  assert.equal(await dialog.getByLabel('Folder', { exact: true }).isEnabled(), true);
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'detached' });
});

async function retentionSite(t) {
  const site = await isolatedSite(t);
  await page.setViewportSize({ width: 375, height: 812 });
  await page.addInitScript((t) => localStorage.setItem('artifact_token', t), site.token);
  return site;
}

test('People sorts every column, including formatted calls and relative times, and keeps names interactive', async (t) => {
  const { store, base, owner } = await retentionSite(t);
  store.putVersion(owner, 'alpha.md', Buffer.from('# Alpha'));
  store.putVersion(owner, 'beta.md', Buffer.from('# Beta'));
  const names = ['sort-amy', 'sort-ben', 'sort-cam'];
  const [amy, ben, cam] = names.map((name) => store.userForToken(store.createUser(name)).id);
  store.putVersion(ben, 'one.md', Buffer.from('# One'));
  store.putVersion(ben, 'two.md', Buffer.from('# Two'));
  store.putVersion(cam, 'three.md', Buffer.from('# Three'));
  const now = Date.now() / 1000;
  const day = new Date((now - 5 * 86400) * 1000).toLocaleDateString('en-CA');
  for (const [id, calls, errors] of [[amy, 10, 0], [ben, 1200, 10], [cam, 2, 1]]) {
    store.run("INSERT INTO api_calls_user_daily VALUES (?, ?, 'cli', 'ls', ?, ?)", day, id, calls, errors);
  }
  const view = (id, slug, minutes) => store.run("INSERT INTO views (artifact_id, n, at, visitor, via, viewer_id) VALUES (?, 1, ?, 'sort-test', 'url', ?)",
    store.exact(slug).id, now - minutes * 60, id);
  view(amy, 'alpha.md', 5); view(amy, 'alpha.md', 6); view(amy, 'alpha.md', 7);
  view(cam, 'beta.md', 10); view(cam, 'alpha.md', 120);
  await page.goto(base + '/stats#usage');
  const people = page.getByRole('table', { name: 'People' });
  const order = () => people.getByRole('button', { name: /^sort-/ }).allTextContents();
  const uploaded = people.getByRole('columnheader', { name: 'Pages uploaded' });
  assert.ok(await uploaded.evaluate((th) => th.getBoundingClientRect().right <= th.closest('.scroll').getBoundingClientRect().right));
  for (const [label, ascending] of [
    ['Person', names], ['API calls', ['sort-cam', 'sort-amy', 'sort-ben']],
    ['Errors', ['sort-amy', 'sort-cam', 'sort-ben']], ['Pages uploaded', ['sort-amy', 'sort-cam', 'sort-ben']],
    ['Pages viewed', ['sort-ben', 'sort-amy', 'sort-cam']],
    ['Views', ['sort-ben', 'sort-cam', 'sort-amy']], ['Last seen', ['sort-ben', 'sort-cam', 'sort-amy']],
  ]) {
    const header = people.getByRole('columnheader', { name: label, exact: true });
    await header.click();
    assert.deepEqual(await order(), ascending, label);
    assert.equal(await header.getAttribute('aria-sort'), 'ascending');
    await header.getByRole('button').press('Enter');
    assert.deepEqual(await order(), ascending.toReversed(), label);
    assert.equal(await people.locator('[aria-sort]').getAttribute('aria-sort'), 'descending');
  }
  await people.getByRole('button', { name: 'sort-cam' }).click();
  const detail = page.locator('#person-detail');
  await detail.getByRole('heading', { name: 'sort-cam' }).waitFor();
  assert.match(await detail.getByRole('list', { name: "sort-cam's totals" }).textContent(), /1 page uploaded/);
  await detail.getByRole('columnheader', { name: 'Last viewed' }).click();
  assert.deepEqual(await detail.getByRole('link').allTextContents(), ['Alpha', 'Beta']);
  assert.equal(await people.locator('[aria-sort]').textContent(), 'Last seen');
  await detail.getByRole('button', { name: /Close/ }).click();
  assert.equal(await page.locator(':focus').textContent(), 'sort-cam');
  await page.getByRole('link', { name: '30 days' }).click();
  await page.waitForURL(base + '/stats?days=30#usage');
  await people.getByRole('button', { name: 'Person', exact: true }).click();
  assert.deepEqual(await order(), names);
});

test('admin statistics refresh unique users and return rates with the selected period', async (t) => {
  const { store, base, owner } = await retentionSite(t);
  const other = store.userForToken(store.createUser('earlier-user')).id;
  const call = (id, ago) => {
    const d = new Date();
    d.setDate(d.getDate() - ago);
    store.run("INSERT INTO api_calls (at, client, method, route, status, user_id) VALUES (?, 'http', 'GET', '/api/retention-test', 200, ?)",
      d.getTime() / 1000, id);
  };
  call(owner, 45); call(other, 45); call(owner, 15);
  await page.goto(base + '/stats#usage');
  const report = page.getByRole('region', { name: 'User retention' });
  await report.waitFor();
  const rates = report.locator('tbody b');
  assert.equal(await page.locator('.range-picker [aria-current]').textContent(), '90 days');
  assert.deepEqual(await report.locator('.hero-tile b').allTextContents(), ['2', '—']);
  assert.deepEqual(await rates.allTextContents(), ['0%', '0%', '50%']);
  await page.getByRole('link', { name: '30 days' }).click();
  await page.waitForURL(base + '/stats?days=30#usage');
  assert.deepEqual(await report.locator('.hero-tile b').allTextContents(), ['1', '50%']);
  assert.deepEqual(await rates.allTextContents(), ['—', '—', '50%']);
  await report.getByRole('row', { name: /Day 30/ }).focus();
  const tip = page.getByRole('tooltip');
  assert.match(await tip.textContent(), /^First active .*\d{4}$/);
  await page.keyboard.press('Tab');
  assert.equal(await tip.isVisible(), false);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  const axe = await new AxeBuilder({ page }).include('.retention').withTags(['wcag2a', 'wcag2aa', 'wcag21aa']).analyze();
  assert.deepEqual(axe.violations.map((v) => v.id), []);
  // The bar shares the Return day header. Both measures after it must put unavailable days last.
  for (const name of ['Returned', 'Rate']) {
    const column = report.getByRole('columnheader', { name, exact: true });
    await column.click();
    assert.deepEqual(await rates.allTextContents(), ['50%', '—', '—']);
    await column.click();
    assert.deepEqual(await rates.allTextContents(), ['50%', '—', '—']);
    await report.getByRole('columnheader', { name: 'Return day' }).click();
    assert.deepEqual(await rates.allTextContents(), ['—', '—', '50%']);
  }
});

test('cohort heatmap weights eligible users, distinguishes zero from pending and supports keyboard navigation', async (t) => {
  const { store, base } = await retentionSite(t);
  const [a, b, c] = ['cohort-a', 'cohort-b', 'cohort-c'].map((name) => store.userForToken(store.createUser(name)).id);
  const monday = new Date();
  monday.setHours(12, 0, 0, 0);
  monday.setDate(monday.getDate() - (monday.getDay() + 6) % 7);
  const call = (id, weeks) => {
    const d = new Date(monday);
    d.setDate(d.getDate() - 7 * weeks);
    store.run("INSERT INTO api_calls (at, client, method, route, status, user_id) VALUES (?, 'cli', 'GET', '/api/cohort-test', 200, ?)",
      d.getTime() / 1000, id);
  };
  call(a, 3); call(b, 3); call(b, 1); call(c, 2); call(c, 1);
  await page.goto(base + '/stats#usage');
  const chart = page.locator('#cohorts');
  const week = chart.getByRole('table', { name: 'Weekly retention by first activity' });
  await week.waitFor();
  const rows = week.locator('tbody tr');
  const values = (i) => rows.nth(i).locator('td').allTextContents();
  assert.deepEqual(await values(0), ['3', '100%', '33.3%', '50%']); // 1/3 then 1/2
  assert.deepEqual(await values(1), ['2', '100%', '0%', '50%']);
  const colors = await rows.nth(1).locator('td.mark').evaluateAll((cells) => cells.map((cell) => getComputedStyle(cell).backgroundColor));
  assert.notEqual(colors[0], colors[1]); // the heatmap's stylesheet loaded
  assert.deepEqual(await values(2), ['1', '100%', '100%', '']);
  await week.locator('[tabindex="0"]').focus();
  await page.keyboard.press('ArrowRight');
  assert.match(await page.getByRole('tooltip').textContent(), /1 of 3 active/);
  await page.keyboard.press('Escape');
  assert.equal(await page.getByRole('tooltip').isVisible(), false);
  await page.keyboard.press('ArrowDown');
  assert.equal(await page.locator(':focus').textContent(), '0%');
  assert.match(await page.getByRole('tooltip').textContent(), /Week 1 .*0 of 2 active/);
  await page.keyboard.press('ArrowRight');
  await page.keyboard.press('ArrowDown'); // unfinished cell below stays unfocusable
  assert.equal(await page.locator(':focus').textContent(), '50%');
  await page.keyboard.press('Tab');
  assert.equal(await chart.locator(':focus').count(), 0);
  const axe = await new AxeBuilder({ page }).include('#cohorts').withTags(['wcag2a', 'wcag2aa', 'wcag21aa']).analyze();
  assert.deepEqual(axe.violations.map((v) => v.id), []);
  const users = week.getByRole('columnheader', { name: 'Users' });
  await users.click();
  assert.deepEqual(await values(0), ['3', '100%', '33.3%', '50%']); // summary stays above sorted cohorts
  assert.deepEqual(await values(1), ['1', '100%', '100%', '']);
  const weekTwo = week.getByRole('columnheader', { name: 'Week 2' });
  await weekTwo.click();
  await weekTwo.click();
  assert.deepEqual(await values(1), ['2', '100%', '0%', '50%']);
  assert.deepEqual(await values(2), ['1', '100%', '100%', '']); // pending always comes last
  await week.getByRole('columnheader', { name: 'Week 1' }).dblclick();
  assert.deepEqual(await values(1), ['1', '100%', '100%', '']);
  await rows.nth(2).locator('td:last-child').focus();
  await page.keyboard.press('ArrowUp'); // a pending period now separates two completed cells
  assert.equal(await rows.nth(0).locator('td:last-child:focus').count(), 1);
  await chart.locator('label', { hasText: 'Daily' }).click();
  const daily = chart.getByRole('table', { name: 'Daily retention by first activity' });
  assert.equal(await daily.isVisible(), true);
  assert.equal(await week.isVisible(), false);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await page.getByRole('link', { name: '30 days' }).click();
  await page.waitForURL(base + '/stats?days=30#usage');
  assert.equal(await daily.isVisible(), true); // explicit interval survives a new range
  await chart.locator('label', { hasText: 'Monthly' }).click();
  assert.equal(await daily.isVisible(), false);
  assert.equal(await chart.locator('[data-interval="month"]').isVisible(), true);
});

test('statistics ignore old person responses after selection and close, and expose failed refresh recovery', async () => {
  await page.addInitScript((t) => { if (window === window.top) localStorage.setItem('artifact_token', t); }, token);
  await deferReads(['/stats/usage']);
  await page.goto(base + '/stats#usage');
  await page.waitForFunction(() => testReads.length === 1);
  await page.evaluate(() => testReads[0].respond('<div class="range-picker"><a href="?days=90" data-days="90">90 days</a></div>'
    + '<button class="person-link" data-person="a">Person A</button><button class="person-link" data-person="b">Person B</button><div id="person-detail" hidden></div>'));
  await page.getByText('Person A', { exact: true }).click();
  await page.waitForFunction(() => testReads.length === 2);
  await page.getByText('Person B', { exact: true }).click();
  await page.waitForFunction(() => testReads.length === 3);
  await page.evaluate(() => testReads[2].respond('<button class="person-close">Close person</button><p>Current person</p>'));
  await page.getByText('Current person', { exact: true }).waitFor();
  await page.getByText('Close person', { exact: true }).click();
  await page.evaluate(() => testReads[1].respond('<p>Obsolete person</p>'));
  assert.equal(await page.locator('#person-detail').isHidden(), true);
  assert.match(await page.locator('#person-detail').textContent(), /Current person/);
  await page.getByText('90 days', { exact: true }).click();
  await page.waitForFunction(() => testReads.length === 4);
  await page.evaluate(() => testReads[3].respond('expired', 401));
  await page.locator('#usage-signin').waitFor();
  assert.equal(await page.locator('#usage-token').isEnabled(), true);
});

test('chart tables sort periods across years and remain sortable after a Popular refresh', async (t) => {
  const { store, base, owner, token } = await isolatedSite(t);
  store.putVersion(owner, 'beta.md', Buffer.from('# Beta'));
  await page.goto(base + '/pages/beta.md');
  await page.addInitScript((t) => localStorage.setItem('artifact_token', t), token);
  await page.goto(base + '/stats?days=365#usage');
  const series = page.locator('#usage .tview').first();
  await series.locator('summary').click();
  const periods = () => series.locator('tbody td:first-child').allTextContents();
  const original = await periods();
  assert.ok(original.length >= 52);
  await series.getByRole('columnheader', { name: 'Period' }).dblclick();
  assert.deepEqual(await periods(), original.toReversed());
  await page.getByRole('link', { name: 'Whole site' }).click();
  await page.locator('#popular select').selectOption('4');
  await page.waitForURL(base + '/stats?weeks=4#popular');
  const popular = page.locator('#popular');
  await popular.locator('summary').click();
  const visits = popular.getByRole('columnheader', { name: 'Visits' });
  await visits.click();
  assert.equal(await visits.getAttribute('aria-sort'), 'ascending');
  assert.equal(await series.locator('[aria-sort]').getAttribute('aria-sort'), 'descending');
});

test('Stats opens on the reader\'s own pages, keeps API usage in its own tab and links each problem to its fix', async (t) => {
  const { store, base, owner, token } = await isolatedSite(t);
  const reader = store.createUser('stats-reader'), readerId = store.userForToken(reader).id;
  const old = Date.now() / 1000 - 10 * 86400;
  for (const name of ['opened', 'ignored']) store.putVersion(owner, `${name}.md`, Buffer.from(`# ${name} page`));
  store.run('UPDATE artifacts SET created_at = ?', old);
  store.countView(store.find('opened.md'), 1, ['10.0.0.1', 'Mozilla/5.0'], 'url');
  store.addComment(readerId, 'opened.md', 'Is this current?', 1);

  // Signed out: the site first, and a way in to the rest.
  await page.goto(base + '/stats');
  const tab = (name) => page.getByRole('navigation', { name: 'Statistics' }).getByRole('link', { name });
  assert.equal(await tab('Whole site').getAttribute('aria-current'), 'true');
  assert.equal(await page.locator('#usage').isVisible(), false);
  await tab('Your pages').click();
  await page.getByRole('button', { name: 'Sign in', exact: true }).first().click();
  const menu = page.locator('[data-user-menu]');
  await menu.getByLabel('Sign in with your token').fill(token);
  await menu.getByRole('button', { name: 'Sign in' }).click();
  await page.getByRole('table', { name: 'Your pages' }).waitFor();
  await page.keyboard.press('Escape');

  const usageReads = [];
  page.on('request', (r) => { if (r.url().includes('/stats/usage')) usageReads.push(r.url()); });
  await page.goto(base + '/stats');
  await page.getByRole('table', { name: 'Your pages' }).waitFor();
  assert.equal(await tab('Your pages').getAttribute('aria-current'), 'true');
  assert.deepEqual(await page.locator('.outcomes .hero-tile b').allTextContents(), ['1 of 2', '1', '—', '1']);
  const axe = await new AxeBuilder({ page }).include('.stats').withTags(['wcag2a', 'wcag2aa', 'wcag21aa']).analyze();
  assert.deepEqual(axe.violations.map((v) => v.id), []);
  assert.deepEqual(usageReads, []); // fetched when its tab opens
  await page.locator('.outcomes').getByRole('link', { name: '30 days' }).click();
  await page.waitForURL(base + '/stats?days=30#your-pages');
  await page.locator('.outcomes .range-picker .on', { hasText: '30 days' }).waitFor();
  await tab('Usage').click();
  await page.locator('#usage-body .range-picker .on', { hasText: '30 days' }).waitFor(); // the same period
  assert.equal(await page.locator('#your-pages').isVisible(), false);
  await page.goBack();
  assert.equal(await page.locator('#your-pages').isVisible(), true);

  await page.getByRole('link', { name: 'Reply: opened page' }).click();
  await page.waitForURL(/\/review\/opened\.md\?v=1#comment-\d+$/);
  await page.goBack();
  await page.getByRole('link', { name: 'Share: ignored page' }).click();
  await page.locator('dialog.share-dialog[open]').waitFor();

  await page.evaluate((t) => { localStorage.removeItem('artifact_user'); localStorage.setItem('artifact_token', t); }, reader);
  await page.goto(base + '/stats');
  await page.getByText('You haven’t published a page yet').waitFor();
  assert.equal(await tab('Usage').isVisible(), false); // not an admin
});

test('Stats shows a member each of their teams, keeps the team across periods and opens team-only pages', async (t) => {
  const { store, base, owner, token } = await isolatedSite(t);
  const admin = { id: owner, is_admin: true };
  const member = store.createUser('team-reader');
  for (const team of ['design', 'docs']) {
    store.createTeam(admin, team);
    for (const name of [store.one('SELECT name FROM users WHERE id = ?', owner).name, 'team-reader']) store.setTeamMember(admin, team, name);
  }
  store.putVersion(owner, 'runbook.md', Buffer.from('# Team runbook'), { visibility: 'team', team: 'docs' });
  store.countView(store.find('runbook.md'), 1, ['10.0.0.1', 'Mozilla/5.0'], 'share');

  await page.goto(base + '/');
  await page.evaluate((t) => { localStorage.removeItem('artifact_user'); localStorage.setItem('artifact_token', t); }, member);
  await page.goto(base + '/stats');
  await page.getByRole('navigation', { name: 'Statistics' }).getByRole('link', { name: 'Your teams' }).click();
  await page.getByText('This team has no pages its members can read yet').waitFor(); // design comes first
  await page.getByLabel('Team', { exact: true }).selectOption('docs');
  await page.getByRole('table', { name: 'Team pages' }).waitFor();
  assert.equal(new URL(page.url()).searchParams.get('team'), 'docs');
  assert.deepEqual(await page.locator('#your-teams .hero-tile b').allTextContents(), ['1 of 1', '1', '1', '0']);
  const axe = await new AxeBuilder({ page }).include('.stats').withTags(['wcag2a', 'wcag2aa', 'wcag21aa']).analyze();
  assert.deepEqual(axe.violations.map((v) => v.id), []);
  await page.locator('#your-teams').getByRole('link', { name: '30 days' }).click();
  await page.locator('#your-teams .range-picker .on', { hasText: '30 days' }).waitFor();
  assert.equal(page.url(), base + '/stats?team=docs&days=30#your-teams');
  await page.reload();
  await page.getByRole('table', { name: 'Team pages' }).getByRole('link', { name: 'Team runbook' }).click();
  await page.waitForURL(/\/review\/runbook\.md/);
  await page.frameLocator('iframe').first().getByText('Team runbook').first().waitFor();

  await page.goto(base + '/stats?team=nope#your-teams');
  await page.getByText('There’s no such team, or you aren’t in it.').waitFor();
});

test('a stale popular-period failure cannot navigate away from the latest period', async () => {
  await deferReads(['/stats?weeks=']);
  await page.goto(base + '/stats');
  await page.locator('#popular select').selectOption('2');
  await page.waitForFunction(() => testReads.length === 1);
  await page.locator('#popular select').selectOption('4');
  await page.waitForFunction(() => testReads.length === 2);
  await page.evaluate(() => testReads[1].respond('<section id="popular"><select><option value="4">Latest period</option></select></section>'));
  await page.waitForURL(base + '/stats?weeks=4#popular');
  await page.evaluate(() => testReads[0].fail());
  assert.equal(page.url(), base + '/stats?weeks=4#popular');
  assert.equal(await page.locator('#popular select').inputValue(), '4');
});

test('a failed usage refresh does not leave cancelled person details loading', async () => {
  await page.addInitScript((t) => { if (window === window.top) localStorage.setItem('artifact_token', t); }, token);
  await deferReads(['/stats/usage']);
  await page.goto(base + '/stats#usage');
  await page.waitForFunction(() => testReads.length === 1);
  await page.evaluate(() => testReads[0].respond('<div class="range-picker"><a href="?days=90" data-days="90">90 days</a></div>'
    + '<button class="person-link" data-person="a" aria-expanded="false">Person A</button><div id="person-detail" hidden></div>'));
  await page.getByText('Person A', { exact: true }).click();
  await page.waitForFunction(() => testReads.length === 2);
  await page.getByText('90 days', { exact: true }).click();
  await page.waitForFunction(() => testReads.length === 3);
  await page.evaluate(() => testReads[2].fail());
  await page.getByText('Couldn’t reach the server.', { exact: true }).waitFor();
  assert.equal(await page.locator('#person-detail').isHidden(), true);
  assert.equal(await page.getByText('Person A', { exact: true }).getAttribute('aria-expanded'), 'false');
  await page.evaluate(() => testReads[1].respond('<p>Obsolete person</p>'));
  assert.equal(await page.locator('#person-detail').isHidden(), true);
});

test('clearing a pending usage sign-in releases its busy state without accepting the old token', async () => {
  await deferReads(['/stats/usage']);
  await page.goto(base + '/stats#usage');
  await page.locator('#usage-token').fill('old-token');
  await page.locator('#usage-signin button').click();
  await page.waitForFunction(() => testReads.length === 1);
  assert.equal(await page.locator('#usage-body').getAttribute('aria-busy'), 'true');
  await page.locator('#usage-token').fill('');
  await page.locator('#usage-signin button').click();
  assert.equal(await page.locator('#usage-body').getAttribute('aria-busy'), 'false');
  await page.evaluate(() => testReads[0].respond('<p>Obsolete usage</p>'));
  assert.equal(await page.locator('#usage-signin').isVisible(), true);
  assert.equal(await page.evaluate(() => localStorage.getItem('artifact_token')), null);
  assert.equal(await page.getByText('Obsolete usage', { exact: true }).count(), 0);
});

test('upload: choose files, sign in, publish, fix a refused name, and drop more', async () => {
  await page.goto(base + '/');
  await page.locator('#upload').click();
  const dialog = page.locator('.upload-dialog');
  assert.equal(await page.evaluate(() => document.activeElement.textContent), 'Choose files');
  await dialog.locator('input[type="file"]:not([webkitdirectory])').setInputFiles([
    { name: 'Browser Trip.html', mimeType: 'text/html', buffer: Buffer.from('<title>Browser trip</title><p>From the browser</p>') },
    { name: 'diagram.png', mimeType: 'image/png', buffer: PNG },
    { name: 'slides.pptx', mimeType: 'application/octet-stream', buffer: Buffer.from('x') },
  ]);
  assert.deepEqual(await dialog.locator('.upload-list input').evaluateAll((els) => els.map((e) => e.value)), ['Browser-Trip.html', 'diagram.png']);
  await dialog.getByText('slides.pptx: unsupported file type').waitFor();
  await dialog.getByLabel('Version note').fill('from the dialog');
  await dialog.getByRole('button', { name: 'Upload 2 files' }).click();
  await dialog.getByText('Paste your sign-in token first.').waitFor(); // nothing sent
  await dialog.getByLabel('Sign-in token').fill(token);
  await dialog.getByRole('button', { name: 'Upload 2 files' }).click();
  await dialog.getByText('Uploaded 2.').waitFor();
  const meta = await (await fetch(base + '/api/artifacts/Browser-Trip.html')).json();
  assert.deepEqual([meta.visibility, meta.versions.at(-1).note], ['public', 'from the dialog']);
  const assets = await (await fetch(base + '/api/assets', { headers: { Authorization: `Bearer ${token}` } })).json();
  assert.ok(assets.some((a) => a.name === 'diagram.png'));
  await page.locator('.card[data-slug="Browser-Trip.html"]').waitFor(); // the cards behind are redrawn
  assert.equal(await page.evaluate(() => localStorage.getItem('artifact_token')), token);
  assert.equal(await dialog.getByLabel('Sign-in token').isHidden(), true);
  assert.equal(await page.locator('.user-menu.signed-in').count(), 1); // the menu says who, from now on

  // Files dropped while it's open join it; a refused name stays to be fixed and sent again.
  assert.equal(await drop([['plan.md', '# Private plan']]), true);
  const row = dialog.locator('.upload-list li').last();
  await row.locator('input').fill('plan');
  await dialog.getByLabel('Folder for artifacts').fill('trips');
  await dialog.getByRole('checkbox', { name: /Private/ }).check();
  await row.getByText(/needs its file extension/).waitFor();
  assert.equal(await dialog.locator('[type=submit]').isDisabled(), true);
  await row.locator('input').fill('plan.md');
  await dialog.getByRole('button', { name: 'Upload', exact: true }).click();
  await dialog.getByText('Uploaded 1.').waitFor();
  const href = await row.getByRole('link', { name: 'Open trips/plan.md' }).getAttribute('href');
  assert.match(href, /\?v=1$/);
  assert.equal(await row.getByRole('link', { name: 'Review' }).getAttribute('href'), '/review/trips/plan.md?v=1');
  assert.match(href, /^\/v\//); // a private page opens by its share link: a new tab sends no token
  assert.equal((await fetch(base + '/trips/plan.md')).status, 404);
  assert.equal((await fetch(base + href)).status, 200);
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'detached' });

  // Dropped on the page itself: the drop overlay, then the dialog with the file in it.
  assert.equal(await drop([['dropped.html', '<p>Dropped</p>']]), true);
  assert.equal(await dialog.locator('.upload-list input').inputValue(), 'dropped.html');
});

test('the account menu links to history without showing page titles and keeps theme and sign-in controls', async () => {
  const signedIn = (name) => page.locator(`.user-menu.signed-in .user-menu-btn[title="Signed in as ${name}"]`).waitFor();
  const menu = page.locator('#user-menu');
  const openMenu = async () => { await page.locator('.user-menu-btn').click(); await menu.waitFor(); };
  const me = [];
  page.on('request', (r) => { if (r.url().endsWith('/api/me')) me.push(r.url()); });
  await page.goto(base + '/pages/links.html?bar=1'); // opened in a tab: the first of this browser's recent pages
  await page.goto(base + '/');
  assert.equal(await page.locator('.user-menu.signed-in').count(), 0); // nobody signed in
  assert.equal(await page.locator('.site-nav a[href="/graph"]').count(), 0);
  await openMenu();
  assert.equal(await menu.locator('[data-session-who]').textContent(), 'Not signed in');
  assert.equal(await menu.locator('[data-recent], section').count(), 0);
  assert.deepEqual(await menu.getByRole('link').allTextContents(), ['History and your pages', 'Stats']);
  assert.equal(await menu.getByRole('button', { name: 'Sign out' }).isHidden(), true);
  const scan = async () => (await new AxeBuilder({ page }).include('.user-menu').withTags(['wcag2a', 'wcag2aa', 'wcag21aa']).analyze()).violations.map((v) => v.id);
  assert.deepEqual(await scan(), []);
  // The theme switch lives here now.
  const dark = () => page.evaluate(() => document.documentElement.dataset.theme);
  await menu.getByRole('button', { name: 'Switch light or dark' }).click();
  const chosen = await dark();
  await menu.getByRole('button', { name: 'Switch light or dark' }).click();
  assert.notEqual(await dark(), chosen);
  await page.keyboard.press('Escape');
  assert.equal(await menu.isHidden(), true);
  assert.equal(await page.locator('.user-menu-btn').evaluate((el) => document.activeElement === el), true);

  // Sign in with a token, from the menu: a wrong one is refused and nothing is kept.
  await openMenu();
  await menu.getByLabel('Sign in with your token').fill('ak_wrong');
  await menu.getByRole('button', { name: 'Sign in' }).click();
  await menu.getByText('That token isn\'t accepted.').waitFor();
  assert.equal(await page.evaluate(() => localStorage.getItem('artifact_token')), null);
  await menu.getByLabel('Sign in with your token').fill(token);
  await menu.getByRole('button', { name: 'Sign in' }).click();
  await signedIn('browser-owner'); // "Signed in as" is for screen readers; the menu shows the name
  assert.equal(await menu.locator('[data-session-who]').textContent(), 'browser-owner');
  assert.equal(await menu.locator('[data-token-form]').isHidden(), true);
  assert.deepEqual(await scan(), []);
  await page.goto(base + '/stats');
  await signedIn('browser-owner');
  assert.equal(me.length, 3); // each pasted token is checked, then the name is asked once: not on every page

  // Pins live on Artifacts and in the full history, outside the account menu.
  await page.goto(base + '/pages/links.html?bar=1');
  await page.locator('#page-menu-btn').click();
  await page.getByRole('menuitem', { name: 'Pin for me' }).click();
  await page.locator('.page-bar-status', { hasText: 'Pinned for you' }).waitFor();
  await page.locator('#page-menu-btn').click();
  await page.getByRole('menuitem', { name: 'Unpin for me' }).waitFor();
  await page.keyboard.press('Escape');
  await openMenu(); // the page bar has the menu too
  assert.equal(await menu.getByRole('link', { name: 'Links' }).count(), 0);
  await menu.getByRole('link', { name: 'History and your pages' }).click();
  await page.locator('[data-recent-full="pinned"] a', { hasText: 'Links' }).waitFor();
  await page.goto(base + '/');
  await page.locator('[data-recent-full="pinned"] a', { hasText: 'Links' }).waitFor();
  await page.locator('#q').fill('alpha'); // a search hides it
  await page.locator('[data-recent-full="pinned"]').waitFor({ state: 'hidden' });

  // The full lists, and Clear.
  await page.goto(base + '/account/recent');
  await page.locator('[data-recent-full="viewed"] a', { hasText: 'Links' }).waitFor();
  await page.locator('[data-recent-full="pinned"] a', { hasText: 'Links' }).waitFor();
  await page.locator('[data-recent-full="added_by_you"] li').first().waitFor();
  const full = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21aa']).analyze();
  assert.deepEqual(full.violations.map((v) => v.id), []);
  page.once('dialog', (d) => d.accept());
  await page.getByRole('button', { name: 'Clear' }).click();
  await page.locator('[data-recent-full="viewed"] .empty').waitFor();
  assert.equal(await page.locator('[data-recent-full="viewed"] li').count(), 0);

  await page.goto(base + '/pages/alpha.md'); // sandboxed: can't read the token, so it links to the lists instead
  assert.equal(await page.locator('[data-user-menu]').count(), 0);
  await page.locator('.reading-menu summary').click();
  assert.equal(await page.getByRole('link', { name: 'History and your pages' }).getAttribute('href'), '/account/recent');
  assert.equal(await page.getByRole('link', { name: 'Stats', exact: true }).getAttribute('href'), '/stats');
  await page.keyboard.press('Escape');
  assert.equal(await page.locator('.reading-menu[open]').count(), 0);

  await page.goto(base + '/');
  await signedIn('browser-owner');
  await openMenu();
  await menu.getByRole('button', { name: 'Sign out' }).click();
  await page.waitForLoadState('load');
  assert.deepEqual(await page.evaluate(() => [localStorage.getItem('artifact_token'), localStorage.getItem('artifact_user')]), [null, null]);
  assert.equal(await page.locator('.user-menu.signed-in').count(), 0);

  // The review page has the top bar too.
  await page.evaluate((t) => localStorage.setItem('artifact_token', t), token);
  await page.goto(base + '/review/alpha.md');
  await page.locator('#who').getByText('Signed in as browser-owner').waitFor();
  await signedIn('browser-owner');
  await openMenu();
  await menu.getByRole('button', { name: 'Sign out' }).click();
  await page.locator('#who').getByText('Reading as a guest.').waitFor();
  assert.equal(await page.evaluate(() => localStorage.getItem('artifact_token')), null);

  // A token the server no longer takes still says so, so it can be signed out.
  await page.evaluate(() => localStorage.setItem('artifact_token', 'ak_revoked'));
  await page.goto(base + '/');
  await openMenu();
  await menu.locator('[data-session-who]').getByText('Token not accepted').waitFor();
  assert.equal(await menu.getByRole('button', { name: 'Sign out' }).isVisible(), true);
});

test('the top bar: the same sections on every page, and still there with the sidebar hidden', async () => {
  const sections = () => page.getByRole('navigation', { name: 'Site' }).getByRole('link').allTextContents();
  const want = ['Artifacts', 'Gallery', 'Docs', 'About'];
  for (const path of ['/', '/stats', '/docs', '/pages/alpha.md', '/pages/links.html?frame=1', '/review/alpha.md']) {
    await page.goto(base + path);
    assert.deepEqual(await sections(), want, path);
    await page.locator('.topbar .user-menu-btn').click();
    const stats = page.locator('.user-menu-links a[href="/stats"]');
    assert.ok(await stats.isVisible(), path);
    assert.equal(await stats.getAttribute('aria-current'), path === '/stats' ? 'page' : null);
  }
  await page.goto(base + '/');
  await page.getByRole('button', { name: 'Hide the sidebar' }).click();
  assert.equal(await page.locator('#left-sidebar').isHidden(), true);
  assert.deepEqual(await sections(), want);
  await page.goto(base + '/pages/alpha.md');
  assert.equal(await page.locator('#left-sidebar').isHidden(), true); // the choice is kept
  await page.getByRole('button', { name: 'Show the sidebar' }).click();
  assert.equal(await page.locator('#left-sidebar').isVisible(), true);
});

test('moving between pages shifts nothing: the bar, its links and the page start in the same place', async () => {
  const where = () => page.evaluate(() => {
    const box = (s) => { const r = document.querySelector(s)?.getBoundingClientRect(); return r && [Math.round(r.left), Math.round(r.top), Math.round(r.width), Math.round(r.height)]; };
    return { brand: box('.brand'), nav: box('.site-nav'), bar: box('.topbar'), main: box('.page > main')?.[0] };
  });
  await page.goto(base + '/');
  const home = await where();
  for (const path of ['/pages/alpha.md', '/pages/links.html?frame=1', '/gallery', '/gallery/ab-test-readout.html?frame=1', '/stats', '/docs', '/about', '/history/alpha.md']) {
    await page.goto(base + path);
    assert.deepEqual(await where(), home, path);
  }
  await page.goto(base + '/review/alpha.md'); // no sidebar, and a layout of its own; the bar is the same
  const review = await where();
  assert.deepEqual([review.brand, review.nav, review.bar], [home.brand, home.nav, home.bar]);
});

test('a sidebar longer than the window scrolls; its sections never overlap', async () => {
  await page.setViewportSize({ width: 1280, height: 200 }); // shorter than the explorer
  for (const path of ['/', '/pages/alpha.md']) {
    await page.goto(base + path);
    const boxes = await page.locator('.sidebar > *:visible').evaluateAll((els) => els.map((e) => { const r = e.getBoundingClientRect(); return [r.top, r.bottom, e.scrollHeight <= Math.ceil(r.height)]; }));
    boxes.forEach(([, bottom, fits], i) => {
      assert.ok(fits, `${path}: section ${i} is cut short`);
      if (boxes[i + 1] && boxes[i + 1][0] < boxes[i][0] + 1) return; // the right sidebar starts its own column
      if (boxes[i + 1]) assert.ok(bottom <= boxes[i + 1][0], `${path}: section ${i} runs into the next`);
    });
    assert.equal(await page.locator('.sidebar.left').evaluate((s) => s.scrollHeight > s.clientHeight), true, path);
  }
});

test('claim link: a button shows the token once; Sign in here keeps it for this browser', async () => {
  const link = store.claimLink('octo-cat');
  await page.goto(`${base}/api/claim/${link.code}`);
  assert.equal(await page.locator('#claim-token').count(), 0); // opening the link shows nothing yet
  await page.getByRole('button', { name: 'Show my token' }).click();
  const token = await page.locator('#claim-token').inputValue();
  assert.match(token, /^ak_/);
  assert.equal(store.userForToken(token).name, 'octo-cat');
  await page.getByRole('button', { name: 'Sign in here' }).click();
  await page.getByText('Signed in.').waitFor();
  assert.equal(await page.evaluate(() => localStorage.getItem('artifact_token')), token);
  for (const colorScheme of ['light', 'dark']) {
    await page.emulateMedia({ colorScheme });
    await page.waitForTimeout(400); // links fade to the new colours (0.2 s): judge them once they're there
    const result = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21aa']).analyze();
    assert.deepEqual(result.violations.map((v) => ({ id: v.id, targets: v.nodes.map((n) => n.target) })), [], colorScheme);
  }
  await page.reload(); // a reload re-sends the form: the link is used up, and says so
  await page.getByRole('heading', { name: 'This link has been used or has expired' }).waitFor();
  await page.goto(base + '/');
  await page.locator('.user-menu.signed-in .user-menu-btn[title="Signed in as octo-cat"]').waitFor();
});

test('claim link with GitHub sign-in: Continue with GitHub, and nothing shown before it', async () => {
  const { setGitHubSignIn } = await import('../src/config.js');
  setGitHubSignIn({ GITHUB_CLIENT_ID: 'app-id', GITHUB_CLIENT_SECRET: 'shh', GITHUB_URL: 'https://github.invalid' });
  try {
    const link = store.claimLink('octo-cat', { github: true });
    await page.goto(`${base}/api/claim/${link.code}`);
    await page.getByText('This link is for the GitHub account octo-cat').waitFor();
    const go = page.getByRole('button', { name: 'Continue with GitHub' });
    await go.waitFor();
    assert.equal(await page.locator('#claim-token').count(), 0);
    const result = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21aa']).analyze();
    assert.deepEqual(result.violations.map((v) => v.id), []);
    // The button sends the browser to GitHub (here an address that goes nowhere), with the sign-in's cookie.
    const [request] = await Promise.all([page.waitForRequest((r) => r.url().startsWith('https://github.invalid/login/oauth/authorize')), go.click()]);
    assert.match(request.url(), /client_id=app-id&redirect_uri=http%3A%2F%2F127\.0\.0\.1%3A\d+%2Fapi%2Fclaim%2Fcallback&scope=user%3Aemail&state=[\w-]{43}&login=octo-cat/);
    assert.equal((await page.context().cookies(`${base}/api/claim/callback`)).find((c) => c.name === 'html_server_claim')?.httpOnly, true); // scoped to /api/claim
  } finally {
    setGitHubSignIn({});
    errors.length = 0; // the page that fails to load at github.invalid isn't the site's error
  }
});

for (const colorScheme of ['light', 'dark']) {
  test(`375px ${colorScheme}: no horizontal overflow, contrast or ARIA regressions`, async () => {
    await page.setViewportSize({ width: 375, height: 812 });
    await page.emulateMedia({ colorScheme });
    for (const path of ['/', '/docs', '/about', '/stats', '/pages/alpha.md', '/review/alpha.md']) {
      await page.goto(base + path);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, path);
      const result = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21aa']).analyze();
      assert.deepEqual(result.violations.map((v) => ({ id: v.id, targets: v.nodes.map((n) => n.target) })), [], path);
    }
    // The upload dialog, with a file it can't take and an error showing.
    await page.goto(base + '/');
    await page.locator('#upload').click();
    await page.locator('.upload-dialog input[type="file"]:not([webkitdirectory])').setInputFiles([
      { name: 'A long file name for a phone screen.html', mimeType: 'text/html', buffer: Buffer.from('<p>x</p>') },
      { name: 'slides.pptx', mimeType: 'application/octet-stream', buffer: Buffer.from('x') },
    ]);
    await page.locator('.upload-dialog [type="submit"]').click(); // no token saved in this context
    await page.locator('.upload-status.err').waitFor();
    assert.equal(await page.evaluate(() => {
      const d = document.querySelector('.upload-dialog');
      return document.documentElement.scrollWidth <= innerWidth && d.scrollWidth <= d.clientWidth;
    }), true, 'upload dialog');
    const result = await new AxeBuilder({ page }).include('.upload-dialog').withTags(['wcag2a', 'wcag2aa', 'wcag21aa']).analyze();
    assert.deepEqual(result.violations.map((v) => ({ id: v.id, targets: v.nodes.map((n) => n.target) })), [], 'upload dialog');
  });
}

test('trusted pages have distinct landmarks, headings and table headers', async () => {
  await page.setViewportSize({ width: 375, height: 812 });
  for (const path of ['/', '/docs', '/pages/alpha.md', '/pages/links.html?bar=1', '/review/alpha.md']) {
    await page.goto(base + path);
    if (path.startsWith('/review/')) await page.locator('#hist').click();
    const result = await new AxeBuilder({ page }).options({ iframes: false, runOnly: {
      type: 'rule', values: ['landmark-one-main', 'landmark-no-duplicate-banner', 'landmark-unique', 'page-has-heading-one', 'heading-order', 'empty-table-header'],
    } }).analyze();
    assert.deepEqual(result.violations.map((v) => ({ id: v.id, targets: v.nodes.map((n) => n.target) })), [], path);
  }
});

test('a browser folder upload and copied embed load the selected version’s modules, styles and data', async (t) => {
  const folder = join(home, 'browser-site');
  mkdirSync(join(folder, 'assets'), { recursive: true });
  writeFileSync(join(folder, 'index.html'), '<title>Browser site</title><link rel="stylesheet" href="assets/site.css"><p>Loading</p><a href="details.html">Details</a><script type="module" src="assets/app.js"></script>');
  writeFileSync(join(folder, 'assets/site.css'), 'p { color: rgb(17, 34, 51) }');
  writeFileSync(join(folder, 'assets/app.js'), "document.querySelector('p').textContent = await (await fetch('./data.json')).json()");
  writeFileSync(join(folder, 'details.html'), '<h1>Details of this report</h1>');
  const data = join(folder, 'data.json');
  writeFileSync(data, '"First"');
  await page.goto(base);
  await page.evaluate((t) => localStorage.setItem('artifact_token', t), token);
  async function upload() {
    await page.goto(base);
    await page.getByRole('button', { name: 'Upload', exact: true }).click();
    const dialog = page.getByRole('dialog');
    await dialog.locator('[webkitdirectory]').setInputFiles(folder);
    await dialog.getByRole('button', { name: 'Upload', exact: true }).click();
    await dialog.getByRole('link', { name: 'Open browser-site.html' }).waitFor();
  }
  await upload();
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await page.goto(base + '/pages/browser-site.html?frame=1');
  const frame = page.frameLocator('.page-frame');
  await frame.getByText('First', { exact: true }).waitFor();
  assert.equal(await frame.locator('p').evaluate((p) => getComputedStyle(p).color), 'rgb(17, 34, 51)');
  await frame.getByRole('link', { name: 'Details' }).click();
  await frame.getByRole('heading', { name: 'Details of this report' }).waitFor();
  assert.equal(page.url(), base + '/pages/browser-site.html?frame=1');
  const copy = async () => {
    await page.locator('[data-embed]').click();
    return page.evaluate(() => navigator.clipboard.readText());
  };
  const live = await copy();
  await page.getByLabel('Embed version').selectOption('1');
  const pinned = await copy();
  writeFileSync(data, '"Second"');
  await upload();
  const host = createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end(pinned + live);
  });
  await new Promise((ready) => host.listen(0, '127.0.0.1', ready));
  t.after(() => { host.closeAllConnections(); host.close(); });
  await page.goto(`http://127.0.0.1:${host.address().port}/report`);
  await page.frameLocator('iframe').first().getByText('First', { exact: true }).waitFor();
  await page.frameLocator('iframe').last().getByText('Second', { exact: true }).waitFor();
  // A targeted edit has the same delivery semantics as another folder upload.
  const response = await fetch(base + '/api/bundles/browser-site.html', {
    method: 'PATCH', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: JSON.stringify({ base_version: 2, changes: [{ op: 'edit', path: 'data.json', old_text: 'Second', new_text: 'Third' }] }),
  });
  assert.equal((await response.json()).version, 3);
  await page.reload();
  await page.frameLocator('iframe').first().getByText('First', { exact: true }).waitFor();
  const updated = page.frameLocator('iframe').last().getByText('Third', { exact: true });
  await updated.waitFor();
  assert.equal(await updated.evaluate((p) => getComputedStyle(p).color), 'rgb(17, 34, 51)');
});

test('gallery types, tags and layout survive search, sorting, pagination and reload', async () => {
  const owner = store.userForToken(token).id;
  for (let i = 0; i < 26; i++) store.putVersion(owner, 'measure-' + i + '.md', Buffer.from(
    '---\ntype: ' + (i === 25 ? 'Table' : 'Metric') + '\ntags: [analytics]\n---\n# Datalog ' + i));
  await page.goto(base + '/?category=analytics');
  await page.locator('#q').fill('Datalog');
  await page.locator('[data-view=list]').click();
  const metric = page.locator('.chip[data-concept-type="Metric"]');
  const url = new URL(await metric.getAttribute('href'), base);
  assert.deepEqual(Object.fromEntries(url.searchParams), { category: 'analytics', q: 'Datalog', view: 'list', concept_type: 'Metric' });
  await page.locator('.types summary').click();
  await metric.click();
  await page.waitForURL(url.href);
  await page.locator('#sort').selectOption('title');
  await page.locator('#results[aria-busy=false]').waitFor();
  assert.equal(await page.locator('.card:visible').count(), 24);
  await page.locator('.pager [rel=next]').click();
  await page.waitForURL(/page=2/);
  await page.reload();
  assert.deepEqual(Object.fromEntries(new URL(page.url()).searchParams), { ...Object.fromEntries(url.searchParams), sort: 'title', page: '2' });
  assert.equal(await page.locator('.chip.on[data-concept-type="Metric"]').count(), 1);
  assert.equal(await page.locator('.card:visible').count(), 1);
  assert.equal(await page.locator('.card:visible .concept-type').textContent(), 'Metric');
  for (const href of await page.locator('.card:visible .tags a').evaluateAll((links) => links.map((a) => a.href))) {
    assert.deepEqual(Object.fromEntries(new URL(href).searchParams), { ...Object.fromEntries(url.searchParams), sort: 'title' });
  }
  await page.locator('#q').fill('doesnotexist');
  await page.locator('.empty').waitFor();
  assert.equal(await page.locator('#count').textContent(), '0 matches');
  await page.getByText('Clear filters', { exact: true }).click();
  await page.waitForURL(base + '/?view=list&sort=title');
});

test('card filters and folder depth track the current search and preserve the chosen layout', async () => {
  const owner = store.userForToken(token).id;
  store.putVersion(owner, 'branching/sub/topic.md', Buffer.from('---\ntype: Notebook\ntags: [research]\n---\n# My journal'));
  store.putVersion(owner, 'branching/intro.md', Buffer.from('# Intro'));
  await page.goto(base + '/branching/');
  const depth = page.getByRole('link', { name: 'Include subfolders' });
  await page.getByRole('link', { name: 'List view' }).click();
  assert.equal(await depth.getAttribute('href'), '/branching/?view=list&recursive=1');
  await page.locator('#q').fill('journal');
  await page.getByText('Search includes subfolders', { exact: true }).waitFor();
  assert.equal(await depth.count(), 0);
  await page.locator('.card:visible .concept-type').waitFor();
  await page.getByRole('link', { name: 'Grid view' }).click();
  await page.getByRole('link', { name: 'List view' }).click();
  const tag = page.locator('.card:visible .tag:not(.concept-type)');
  const link = new URL(await tag.getAttribute('href'), base);
  assert.deepEqual(Object.fromEntries(link.searchParams), { q: 'journal', category: 'research', view: 'list' });
  await tag.click();
  await page.waitForURL(link.href);
  await page.getByText('Clear filters', { exact: true }).click();
  await page.waitForURL(base + '/branching/?view=list');
  await depth.waitFor();
  assert.equal(await page.locator('.card:visible').count(), 1);
  await depth.click();
  await page.getByRole('link', { name: 'Show direct contents' }).waitFor();
  assert.equal(await page.locator('.card:visible').count(), 2);
  assert.match(await page.locator('.card:visible .concept-type').getAttribute('href'), /concept_type=Notebook&view=list&recursive=1/);
});

test('gallery releases older hidden frames and restores a selection after eviction', async () => {
  const owner = store.userForToken(token).id;
  const search = page.locator('#q');
  const words = 'brachiosaurus fernwood limestone pottery kitchen typewriter alpine evergreen cyclone knapsack observatory satellite sunset chestnut lightning feather archivebox raspberry capybara telescope'.split(' ');
  words.forEach((word, i) => store.putVersion(owner, 'eviction/evict-' + i + '.html', Buffer.from('<title>' + word + '</title>')));
  await page.goto(base + '/eviction/?q=' + words[0]);
  await page.locator('#select').click();
  await page.locator('.card:visible input').check();
  for (const i of [...Array.from({ length: words.length - 1 }, (_, i) => i + 1), 0]) {
    await search.fill(words[i]);
    await page.locator('.card:visible[data-slug="eviction/evict-' + i + '.html"]').waitFor();
    assert.ok((await page.locator('.card iframe').count()) <= 2);
  }
  assert.equal(await page.locator('.card:visible input').isChecked(), true);
  assert.equal(await page.locator('#bulk-count').textContent(), '1 selected');
});

test('Trash opens from the account menu and restores a private page after paging and a retry', async () => {
  const reader = store.createUser('trash-reader'), id = store.userForToken(reader).id;
  const name = 'archive/not-for-everyone.md';
  store.putVersion(id, name, Buffer.from('# Private first'), { visibility: 'private' });
  store.putVersion(id, name, Buffer.from('# Private second'));
  const before = store.describe(name, id);
  store.addComment(id, name, 'On version one', 1);
  store.apply(id, name, 'trash');
  for (let i = 0; i < 25; i++) {
    const slug = 'trash-' + i + '.md';
    store.putVersion(id, slug, Buffer.from('# Trash ' + i), { visibility: 'private' });
    store.apply(id, slug, 'trash');
  }
  await page.setViewportSize({ width: 375, height: 812 });
  await page.goto(base + '/account/trash');
  const inset = async (selector) => (await page.locator(selector).boundingBox()).x;
  const heading = await inset('.trash-page h1');
  assert.ok(heading > 0);
  assert.equal(await inset('.topbar .brand'), heading);
  assert.equal(await inset('.site-foot a:first-of-type'), heading);
  await page.getByText('Sign in from your menu', { exact: false }).waitFor();
  assert.equal(await page.locator('#trash-list li').count(), 0);
  await page.evaluate((t) => localStorage.setItem('artifact_token', t), reader);
  await page.goto(base + '/docs');
  await page.locator('.user-menu-btn').click();
  await page.getByRole('link', { name: 'Trash', exact: true }).click();
  await page.locator('#trash-next').click();
  await page.locator('#trash-list', { hasText: name + ' · v2 · Private' }).waitFor();
  assert.equal(await page.locator('#trash-list li').count(), 1);
  const scan = await new AxeBuilder({ page }).analyze();
  assert.deepEqual(scan.violations.map((v) => v.id), []);
  await page.route('**/restore?trashed_at=*', (route) => route.fulfill({ status: 503, body: '' }), { times: 1 });
  const restore = page.getByRole('button', { name: 'Restore ' + name });
  await restore.click();
  await page.locator('#trash-status', { hasText: 'Could not restore' }).waitFor();
  assert.equal(store.find(name).state, 'trashed');
  await page.locator('#trash-retry').click();
  await restore.click();
  await page.locator('#trash-notice a').click();
  await page.frameLocator('#frame').getByRole('heading', { name: 'Private second' }).first().waitFor();
  const after = store.describe(name, id);
  assert.deepEqual([after.visibility, after.versions, after.share_url], ['private', before.versions, before.share_url]);
  assert.equal(store.comments(name, id)[0].body, 'On version one');
});

test('upload previews follow path, folder and sharing and require review of a concurrent change', async () => {
  const owner = store.userForToken(token).id, name = 'quarterly-1.html';
  const put = (n) => store.putVersion(owner, name, Buffer.from('<title>Quarterly ' + n + '</title>'));
  put(1);
  await page.setViewportSize({ width: 375, height: 812 });
  await page.addInitScript((t) => { if (window === window.top) localStorage.setItem('artifact_token', t); }, token);
  await page.goto(base + '/');
  await drop([[name, '<title>From mobile</title>']]);
  const d = page.locator('.upload-dialog'), folder = d.getByLabel('Folder for artifacts');
  const preview = (text) => d.locator('.upload-plan', { hasText: text }).waitFor();
  const submit = d.locator('button[type=submit]');
  await preview(name + ' · Update v1 → v2 · Public');
  assert.equal(await submit.evaluate((el) => {
    const r = el.getBoundingClientRect();
    return r.bottom <= innerHeight && document.elementFromPoint(r.left + 10, r.top + 10) === el;
  }), true);
  await folder.fill('briefs');
  await preview('briefs/' + name + ' · New artifact · Public');
  await d.locator('[name=private]').check();
  await preview('briefs/' + name + ' · New artifact · Private');
  await folder.fill('');
  await d.locator('[name=private]').uncheck();
  await preview(name + ' · Update v1 → v2 · Public');
  put(2);
  await submit.click();
  await preview(name + ' · Update v2 → v3 · Public');
  await d.getByText(/Destination changed/).waitFor();
  assert.equal(store.find(name).title, 'Quarterly 2');
  store.setVisibility(owner, name, 'private');
  await submit.click();
  await preview(name + ' · Update v2 → v3 · Private');
  assert.equal(store.find(name).title, 'Quarterly 2');
  await submit.click();
  await d.getByRole('link', { name: 'Open ' + name }).waitFor();
  assert.equal(await d.getByRole('link', { name: 'Review' }).getAttribute('href'), '/review/' + name + '?v=3');
  assert.equal(store.find(name).title, 'From mobile');
  assert.equal(store.find(name).visibility, 'private');
  assert.equal(await d.evaluate((el) => el.scrollWidth <= el.clientWidth), true);
});

test('two upload rows cannot silently publish to the same name', async () => {
  await page.addInitScript((t) => { if (window === window.top) localStorage.setItem('artifact_token', t); }, token);
  await page.goto(base + '/');
  await drop([['Plan a.md', '# First'], ['Plan-a.md', '# Second']]);
  const d = page.locator('.upload-dialog');
  await d.getByText(/Two files have this destination/).first().waitFor();
  assert.equal(await d.locator('[type=submit]').isDisabled(), true);
  await d.getByLabel('Name for Plan-a.md').fill('Plan-b.md');
  await d.getByText('Plan-b.md · New artifact · Public').waitFor();
  assert.equal(await d.locator('[type=submit]').isEnabled(), true);
});

test('a change of account stops an upload batch after the current request without restoring old credentials', async () => {
  const first = 'switch-first.html', second = 'switch-next.html';
  const other = store.createUser('other-uploader');
  const signIn = await context.newPage();
  await signIn.goto(base + '/docs');
  const change = (value) => signIn.evaluate(async (v) => (await import('/_static/signin.js')).browserSignIn().save(v), value);
  await change(token);
  await page.goto(base + '/');
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  await page.route('**/api/artifacts/' + first + '?summary=1', async (route) => {
    const response = await route.fetch();
    await gate;
    await route.fulfill({ response });
  });
  await drop([[first, '<title>First</title>'], [second, '<title>Second</title>']]);
  const d = page.locator('.upload-dialog');
  const submit = d.locator('button[type=submit]');
  await Promise.all([page.waitForRequest('**/api/artifacts/' + first + '?summary=1'), submit.click()]);
  try {
    await change(other);
    await page.waitForFunction(() => document.querySelector('[data-session-who]').textContent === 'other-uploader');
  } finally { release(); }
  await d.locator('.upload-status', { hasText: 'Sign-in changed' }).waitFor();
  assert.ok(!store.find(second));
  assert.equal(await page.evaluate((t) => localStorage.getItem('artifact_token') === t, other), true);
  assert.equal(await d.locator('.upload-out a').count(), 0);
  await submit.click();
  await d.getByRole('link', { name: 'Open ' + second }).waitFor();
  assert.equal(store.find(first).owner, 'browser-owner');
  assert.equal(store.find(second).owner, 'other-uploader');
});

test('a delayed upload preview cannot replace a new name and an unavailable check can be retried', async () => {
  await deferReads(['/api/upload-plan']);
  await page.addInitScript((t) => { if (window === window.top) localStorage.setItem('artifact_token', t); }, token);
  await page.goto(base + '/');
  await drop([['earlier.html', '<h1>Retained</h1>']]);
  const d = page.locator('.upload-dialog'), submit = d.locator('[type=submit]');
  await page.waitForFunction(() => testReads.length === 1);
  assert.equal(await submit.isDisabled(), true);
  await d.getByLabel('Name for earlier.html').fill('later.html');
  await page.waitForFunction(() => testReads.length === 2);
  await page.evaluate(() => testReads[1].fail());
  await d.getByText('Check destinations again').click();
  await page.waitForFunction(() => testReads.length === 3);
  const plan = (path) => store.planUpload(store.userForToken(token).id, { path, kind: 'page' });
  await page.evaluate((r) => testReads[2].respond(JSON.stringify({ results: [r] })), plan('later.html'));
  await d.getByText('later.html · New artifact · Public').waitFor();
  await page.evaluate((r) => testReads[0].respond(JSON.stringify({ results: [r] })), plan('earlier.html'));
  assert.equal(await d.locator('.upload-plan').textContent(), 'later.html · New artifact · Public');
  await submit.click();
  await d.getByText('Uploaded 1.').waitFor();
  assert.equal(store.find('earlier.html'), undefined);
  assert.equal(store.find('later.html').latest_version, 1);
});

test('long explorers keep link order and keyboard navigation across offscreen lists', async () => {
  const owner = store.userForToken(token).id;
  for (let i = 100; i < 356; i++) store.putVersion(owner, `catalog-${i}.md`, `# Catalog ${i}`);
  await page.goto(base + '/pages/catalog-299.md');
  const links = page.locator('.tree a[href^="/pages/catalog-"]');
  assert.deepEqual(await links.allTextContents(), Array.from({ length: 256 }, (_, i) => 'Catalog ' + (i + 100)));
  assert.equal(await page.locator('.tree [aria-current="page"]').textContent(), 'Catalog 299');
  assert.equal(await links.locator('svg').count(), 0);
  const icon = await links.first().evaluate(a => {
    const style = getComputedStyle(a, '::before');
    return [style.width, style.maskImage.startsWith('url("data:image/svg+xml,')];
  });
  assert.deepEqual(icon, ['16px', true]);
  const lists = page.locator('.explorer > ul.tree');
  assert.ok(await lists.count() >= 3);
  await lists.first().locator('a').last().focus();
  await page.keyboard.press('Tab');
  assert.equal(await lists.nth(1).locator('a').first().evaluate(a => a === document.activeElement), true);
  await links.last().focus();
  assert.equal(await links.last().evaluate(a => {
    const { top, bottom } = a.getBoundingClientRect();
    return top >= 0 && bottom <= innerHeight;
  }), true);
  await page.keyboard.press('Enter');
  await page.waitForURL(base + '/pages/catalog-355.md');
});

test('gallery holds offscreen previews until scroll and keeps native previews without JavaScript', async () => {
  const owner = store.userForToken(token).id;
  for (let i = 10; i < 34; i++) {
    store.putVersion(owner, `viewport-${i}.html`, `<meta name="category" content="viewport"><title>Scene ${i}</title><p>Preview ${i}</p>`);
  }
  const url = base + '/?category=viewport&sort=title';
  const reads = [];
  page.on('request', r => { if (r.url().includes('?preview=1')) reads.push(r.url()); });
  await page.goto(url);
  const last = '.card[data-slug="viewport-33.html"]';
  await page.frameLocator('.card[data-slug="viewport-10.html"] iframe').getByText('Preview 10').waitFor();
  assert.equal(await page.locator('.card').count(), 24);
  assert.equal(await page.locator(last + ' iframe').count(), 0);
  assert.ok(reads.length < 18);
  await page.locator(last).scrollIntoViewIfNeeded();
  await page.frameLocator(last + ' iframe').getByText('Preview 33').waitFor();
  await page.locator('#q').fill('Scene 33');
  await page.locator(last + ' mark').first().waitFor();
  await page.frameLocator(last + ' iframe').getByText('Preview 33').waitFor();
  assert.equal(reads.filter(url => url.includes('/viewport-33.html?')).length, 1);

  const plain = await browser.newPage({ javaScriptEnabled: false });
  try {
    await plain.goto(url);
    assert.equal(await plain.locator('.card iframe').count(), 24);
    await plain.frameLocator(last + ' iframe').getByText('Preview 33').waitFor();
  } finally { await plain.close(); }
});
