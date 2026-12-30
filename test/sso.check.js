// Single sign-on in real Chromium (Playwright), run with `npm run test:browser`: signing in
// through a fake OIDC provider, working without a token, and the one thing that must hold
// for SSO to be safe: an uploaded page, sandboxed, can't use the viewer's session.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { chromium } from 'playwright';
import AxeBuilder from '@axe-core/playwright';
import { fakeProvider } from './fake-oidc.js';

const home = mkdtempSync(join(tmpdir(), 'html-sso-'));
process.env.HTML_SERVER_HOME = home;
const { setSso } = await import('../src/config.js');
const { Store, hashToken } = await import('../src/store.js');
const { makeServer } = await import('../src/server.js');
let store, server, browser, idp, base, author;

// Every way an uploaded page might try to act as whoever is viewing it, each recorded where the page can see it.
const HOSTILE = `<title>Hostile</title><p id="out">running</p>
<form id="f" method="post" action="ORIGIN/api/me/token"></form>
<script>(async () => {
  const out = {};
  const tryIt = async (name, url, init) => { try { const r = await fetch(url, init); out[name] = r.type === 'opaque' ? 'opaque' : r.status; } catch (e) { out[name] = 'blocked'; } };
  await tryIt('me', 'ORIGIN/api/me', { credentials: 'include' });
  await tryIt('private', 'ORIGIN/api/artifacts/secret.md', { credentials: 'include' });
  await tryIt('rotate', 'ORIGIN/api/me/token', { method: 'POST', credentials: 'include', mode: 'no-cors' });
  document.getElementById('out').textContent = JSON.stringify(out);
  setTimeout(() => document.getElementById('f').submit(), 1500); // and a plain form post, once the results are read
})();</script>`;

before(async () => {
  idp = await fakeProvider();
  setSso({ OIDC_ISSUER: idp.issuer, OIDC_CLIENT_ID: 'html-server', OIDC_CLIENT_SECRET: 'shh', OIDC_ALLOW_INSECURE_HTTP: 'true',
    OIDC_ADMIN_EMAILS: 'manager@example.com' });
  store = new Store(join(home, 'test.db'));
  author = store.createUser('author', true);
  server = makeServer(store);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
  const owner = store.userForToken(author).id;
  store.putVersion(owner, 'hostile.html', Buffer.from(HOSTILE.replaceAll('ORIGIN', base)));
  store.putVersion(owner, 'secret.md', Buffer.from('# Secret'), { visibility: 'private' });
  store.putVersion(owner, 'discuss.md', Buffer.from('# Discuss\n\nSomething to talk about.'));
  browser = await chromium.launch({ headless: true, ...(process.env.PLAYWRIGHT_EXECUTABLE_PATH ? { executablePath: process.env.PLAYWRIGHT_EXECUTABLE_PATH } : {}) });
});
after(async () => {
  setSso({});
  await browser?.close();
  if (server) await new Promise((r) => server.close(r));
  store?.close();
  await idp?.close();
  rmSync(home, { recursive: true, force: true });
});

test('an admin can sort Teams and Users with missing sign-in dates last in either direction', async (t) => {
  const context = await browser.newContext({ viewport: { width: 375, height: 812 } });
  t.after(() => context.close());
  const page = await context.newPage();
  page.setDefaultTimeout(8000);
  idp.st.next = { sub: 'manager', email: 'manager@example.com', email_verified: true };
  for (const name of ['team-10', 'team-2']) store.createTeam(store.userForToken(author), name);
  await page.goto(base + '/account');
  const teams = page.getByRole('table', { name: 'Teams' });
  await teams.getByRole('button', { name: 'Team', exact: true }).click();
  assert.deepEqual(await teams.locator('td:first-child a').allTextContents(), ['team-2', 'team-10']);
  const table = page.getByRole('table', { name: 'Users' });
  const last = table.getByRole('columnheader', { name: 'Last sign-in' });
  for (const direction of ['ascending', 'descending']) {
    await last.click();
    assert.equal(await last.getAttribute('aria-sort'), direction);
    assert.equal(await table.locator('tbody tr:last-child td:first-child').textContent(), 'author');
  }
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
});

test('SSO in Chromium: two tabs can return from the provider in reverse order', async (t) => {
  const context = await browser.newContext();
  t.after(() => context.close());
  idp.st.next = { sub: 'two-tabs', email: 'two-tabs@example.com' };
  const tabs = [];
  for (const next of ['/stats', '/account']) {
    const page = await context.newPage();
    // Pause before the provider. The request shares the browser's real cookie jar.
    const login = await page.request.get(`${base}/api/oidc/login?next=${next}`, { maxRedirects: 0 });
    assert.equal(login.status(), 302);
    tabs.push({ page, next, url: login.headers().location });
  }
  const pending = async () => (await context.cookies(`${base}/api/oidc/callback`)).filter((c) => c.name.startsWith('html_server_oidc'));
  assert.equal((await pending()).length, 2);
  assert.ok((await pending()).every((c) => c.httpOnly && c.sameSite === 'Lax' && c.path === '/api/oidc'));
  for (const [i, tab] of tabs.reverse().entries()) {
    assert.equal((await tab.page.goto(tab.url)).status(), 200);
    assert.equal(tab.page.url(), base + tab.next);
    assert.equal((await pending()).length, 1 - i);
  }
});

test('SSO in Chromium: sign in, upload without a token, and an uploaded page gets nothing of the session', async () => {
  const context = await browser.newContext();
  const page = await context.newPage();
  page.setDefaultTimeout(8000);
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));

  // Opening the site sends you to the provider and back, signed in, where you started.
  idp.st.next = { sub: 'v-1', email: 'viewer@example.com', email_verified: true };
  await page.goto(`${base}/stats`);
  await page.waitForURL(`${base}/stats`);
  await page.locator('.user-menu.signed-in .user-menu-btn[title="Signed in as viewer"]').waitFor();
  await page.locator('.user-menu-btn').click();
  assert.equal(await page.locator('#user-menu a[href="/account"]').isVisible(), true);
  assert.equal(await page.locator('#user-menu [data-token-form]').isHidden(), true); // sign-in is the provider's
  await page.keyboard.press('Escape');
  const cookie = (await context.cookies(base)).find((c) => c.name === 'html_server_session');
  assert.deepEqual([cookie.httpOnly, cookie.sameSite], [true, 'Lax']);
  assert.equal(await page.evaluate(() => document.cookie.includes('html_server_session')), false); // scripts can't read it

  // Upload with no token pasted: the session is enough.
  await page.goto(`${base}/`);
  await page.locator('#upload').click();
  await page.locator('.upload-dialog input[type="file"]:not([webkitdirectory])').setInputFiles([{ name: 'mine.html', mimeType: 'text/html', buffer: Buffer.from('<title>Mine</title><p>mine</p>') }]);
  assert.equal(await page.locator('.upload-dialog .move-signin').isHidden(), true); // no token asked for
  await page.locator('.upload-dialog [type="submit"]').click();
  await page.locator('.upload-dialog').getByText('Uploaded 1.').waitFor();
  assert.equal(store.exact('mine.html', store.userForToken(author).id).owner, 'viewer');

  // The account page makes a token.
  page.once('dialog', (d) => d.accept());
  await page.goto(`${base}/account`);
  await page.getByRole('button', { name: 'Make a new token' }).click();
  await page.locator('#account-new').waitFor(); // shown once the new token is back
  const token = await page.locator('#claim-token').inputValue();
  assert.equal(store.userForToken(token).name, 'viewer');
  const hashBefore = store.one("SELECT token_hash FROM users WHERE name = 'viewer'").token_hash;
  const axe = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21aa']).analyze();
  assert.deepEqual(axe.violations.map((v) => ({ id: v.id, targets: v.nodes.map((n) => n.target) })), [], 'the account page');

  // A hostile uploaded page, opened while signed in: its requests carry nothing of the session.
  await page.goto(`${base}/pages/hostile.html?frame=1`);
  const frame = page.frameLocator('.page-frame');
  const results = JSON.parse(await frame.locator('#out').filter({ hasNotText: 'running' }).textContent());
  assert.notEqual(results.me, 200, JSON.stringify(results));
  assert.notEqual(results.private, 200, JSON.stringify(results));
  await page.waitForTimeout(2500); // the form post, too
  assert.equal(store.one("SELECT token_hash FROM users WHERE name = 'viewer'").token_hash, hashBefore); // no token was made for it
  assert.equal(hashToken(token), hashBefore);

  // Signing out ends that session, here and at the provider. (The fake provider then signs the
  // browser straight back in on its way home, as a real one would if its own session lived on.)
  const signedIn = (await context.cookies(base)).find((c) => c.name === 'html_server_session').value;
  assert.ok(store.sessionUser(signedIn));
  await page.goto(`${base}/account`);
  const [logout] = await Promise.all([page.waitForRequest((r) => r.url().startsWith(`${idp.issuer}/logout`)), page.getByRole('button', { name: 'Sign out' }).last().click()]);
  assert.equal(new URL(logout.url()).searchParams.get('post_logout_redirect_uri'), `${base}/`);
  assert.equal(store.sessionUser(signedIn), null);
  assert.deepEqual(errors, []);
  await context.close();
});

test('SSO in Chromium: stale tokens never interfere with commenting, even without the top bar script', async () => {
  const context = await browser.newContext();
  // Credential policy belongs to the shared sign-in module, not the top bar's
  // execution order. Review must work even if the top bar never starts.
  await context.route('**/_static/session.js', (route) => route.fulfill({ contentType: 'text/javascript', body: '' }));
  const page = await context.newPage();
  page.setDefaultTimeout(8000);
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  const sentTokens = [];
  page.on('request', (r) => { if (r.url().startsWith(`${base}/api/`) && r.headers().authorization) sentTokens.push(r.headers().authorization); });
  // A token this browser kept from before (the claim page's "Sign in here"), replaced since.
  await page.goto(`${base}/healthz`);
  await page.evaluate(() => localStorage.setItem('artifact_token', 'ak_replaced-long-ago'));
  idp.st.next = { sub: 'c-1', email: 'carol@example.com', email_verified: true };
  await page.goto(`${base}/review/discuss.md`);
  // Force the fast-load ordering that used to fail in CI: the review has already
  // selected its version and updated the address before we check where sign-in landed.
  await page.waitForFunction(() => new URLSearchParams(location.search).get('v') === '1');
  await page.waitForURL((url) => url.origin === base && url.pathname === '/review/discuss.md');
  await page.locator('#who', { hasText: 'Signed in as carol' }).waitFor(); // was "Saved token was rejected."
  assert.equal(await page.evaluate(() => localStorage.getItem('artifact_token')), null); // forgotten: the session is the sign-in
  // Commenting, replying and resolving with no token at all.
  await page.locator('#body').fill('Looks good to me');
  await page.locator('#new button:not([type])').click(); // was "Sign in to comment."
  const comment = page.locator('#list .c', { hasText: 'Looks good to me' });
  await comment.waitFor();
  assert.equal(await comment.getByRole('button', { name: 'Reply' }).isVisible(), true);
  await comment.getByRole('button', { name: 'Resolve' }).click();
  await page.locator('#list .c.done', { hasText: 'Looks good to me' }).waitFor();
  assert.equal(store.one("SELECT COUNT(*) AS n FROM comments c JOIN users u ON u.id = c.author_id WHERE u.name = 'carol' AND c.resolved_at IS NOT NULL").n, 1);
  assert.deepEqual(sentTokens, []);
  assert.deepEqual(errors, []);
  await context.close();
});

test('SSO: note and notebook scripts never receive another viewer\'s private previews, navigation or assets', async (t) => {
  const context = await browser.newContext();
  t.after(() => context.close());
  const page = await context.newPage();
  page.setDefaultTimeout(8000);
  idp.st.next = { sub: 'privacy-viewer', email: 'privacy-viewer@example.com', email_verified: true };
  await page.goto(`${base}/account`);
  await page.getByRole('heading', { name: 'Your account', exact: true }).waitFor();
  const viewer = store.one("SELECT id FROM users WHERE name = 'privacy-viewer'").id;
  const owner = store.userForToken(author).id;
  store.putVersion(viewer, 'viewer-secret.md', Buffer.from('# PRIVATE_TITLE_CANARY\n\nPRIVATE_PREVIEW_CANARY\n\n[[untrusted-note]]'), { visibility: 'private' });
  const privateAsset = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><text>PRIVATE_ASSET_CANARY</text></svg>');
  const allowedAsset = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><text>PAGE_ASSET_CANARY</text></svg>');
  store.putAsset(viewer, 'viewer-secret.svg', privateAsset);
  store.putAsset(owner, 'page-allowed.svg', allowedAsset);
  store.putVersion(owner, 'public-linked.md', Buffer.from('# Public linked\n\nPUBLIC_PREVIEW_CANARY'));
  const markdown = '# Untrusted\n\n[[viewer-secret]] [[public-linked]]\n\n![[viewer-secret.svg]] ![[page-allowed.svg]]';
  const script = "<script>addEventListener('DOMContentLoaded', () => { window.authorRead = document.documentElement.outerHTML; });</script>";
  store.putVersion(owner, 'untrusted-note.md', Buffer.from(`${markdown}\n\n${script}`));
  store.putVersion(owner, 'untrusted-note.md', Buffer.from(`${markdown}\n\n${script}\n\nSecond version.`));
  store.putVersion(owner, 'untrusted-notebook.ipynb', Buffer.from(JSON.stringify({ nbformat: 4, cells: [
    { cell_type: 'markdown', source: markdown },
    { cell_type: 'code', source: '', outputs: [{ output_type: 'display_data', data: { 'text/html': script } }] },
  ] })));
  const sharedAsset = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><text>SHARED_ASSET_CANARY</text></svg>');
  store.putAsset(owner, 'shared-only.svg', sharedAsset);
  store.putVersion(owner, 'untrusted-private.md', Buffer.from(`${markdown}\n\n![[shared-only.svg]]\n\n${script}`), { visibility: 'private' });
  const shared = store.describe('untrusted-private.md', owner);
  for (const path of ['/pages/untrusted-note.md', '/pages/untrusted-note.md?v=1', '/pages/untrusted-note.md?preview=1',
    '/pages/untrusted-note.md?embed=1', '/pages/untrusted-notebook.ipynb', shared.share_url]) {
    await page.goto(base + path);
    await page.waitForFunction(() => typeof window.authorRead === 'string');
    const seen = await page.evaluate(() => window.authorRead);
    for (const secret of ['PRIVATE_TITLE_CANARY', 'PRIVATE_PREVIEW_CANARY', privateAsset.toString('base64')]) {
      assert.ok(!seen.includes(secret), `${path} exposed ${secret}`);
    }
    assert.ok(seen.includes(allowedAsset.toString('base64')), `${path} still shows its authorized asset`);
    if (path === shared.share_url) assert.ok(seen.includes(sharedAsset.toString('base64')), 'the share link still grants its private asset');
    if (!path.includes('preview=1')) assert.ok(seen.includes('PUBLIC_PREVIEW_CANARY'), `${path} keeps public hover previews`);
  }
  // The viewer's private explorer remains available in the site's trusted pages.
  await page.goto(base);
  assert.equal(await page.getByRole('link', { name: 'PRIVATE_TITLE_CANARY', exact: true }).count() > 0, true);
});

test('a signed-in reader opens the sandboxed whiteboard with its packaged libraries', async () => {
  const { renderTyped } = await import('../src/types.js');
  store.putVersion(store.userForToken(author).id, 'planning.html', renderTyped('whiteboard', { title: 'Planning' }));
  const context = await browser.newContext();
  try {
    const page = await context.newPage();
    idp.st.next = { sub: 'board_reader', email: 'board@example.com', email_verified: true };
    await page.goto(base + '/pages/planning.html');
    await page.frameLocator('.page-frame').locator('canvas').first().waitFor({ timeout: 12000 });
    assert.equal(await page.frameLocator('.page-frame').locator('#fallback').isVisible(), false);
  } finally { await context.close(); }
});

test('SSO: an owner invites an existing account, the recipient reviews the latest version and loses only named access', async (t) => {
  async function signIn(name) {
    const context = await browser.newContext();
    t.after(() => context.close());
    const page = await context.newPage();
    page.setDefaultTimeout(8000);
    idp.st.next = { sub: name, email: name + '@example.com', email_verified: true };
    await page.goto(base + '/account');
    const session = (await context.cookies(base)).find((c) => c.name === 'html_server_session');
    return { page, user: store.sessionUser(session.value) };
  }
  const { page: writer, user: owner } = await signIn('invite-author');
  const { page: reader, user: reviewer } = await signIn('invite-reader');
  const slug = 'reports/changes.md';
  store.putVersion(owner.id, slug, Buffer.from('# Project timeline'), { visibility: 'private' });
  const { share_url } = store.describe(slug, owner.id, { summary: true });
  await writer.goto(base + '/review/' + slug);
  await writer.locator('#share-page').click();
  const dialog = writer.getByRole('dialog', { name: 'Share “Project timeline”' });
  await dialog.getByLabel('Username to invite').fill(reviewer.name);
  await dialog.getByRole('combobox', { name: 'Role', exact: true }).selectOption('commenter');
  await dialog.getByRole('button', { name: 'Invite', exact: true }).click();
  await dialog.getByLabel('Role for ' + reviewer.name).waitFor();
  await reader.goto(base + '/?scope=shared');
  const card = reader.locator('.card[data-role=commenter]');
  await card.frameLocator('iframe').getByText('Project timeline').waitFor();
  await reader.getByRole('link', { name: 'Needs my review' }).click();
  await card.getByRole('link', { name: /review/i }).click();
  await reader.locator('#mark-reviewed').waitFor();
  assert.equal(await reader.locator('#share-links').isVisible(), false);
  assert.equal(await reader.locator('#signin').isVisible(), false);
  assert.equal(await reader.evaluate(() => localStorage.getItem('artifact_token')), null);
  await reader.locator('#body').fill('The dates look good.');
  await reader.locator('#new button:not([type])').click();
  await reader.getByText('The dates look good.').waitFor();
  await reader.goto(base + '/?scope=review');
  await reader.getByText('No pages need your review.').waitFor();
  store.putVersion(owner.id, slug, Buffer.from('# New timeline'));
  await reader.reload();
  await card.getByRole('link', { name: 'New timeline', exact: true }).click();
  await reader.getByRole('heading', { name: 'New timeline' }).waitFor();
  assert.equal(await reader.locator('a[href*="move=1"]').count(), 0);
  await dialog.getByRole('button', { name: 'Remove ' + reviewer.name }).click();
  await dialog.getByText('Removed ' + reviewer.name + '.').waitFor();
  assert.equal((await reader.reload()).status(), 404);
  await reader.goto(base + '/?scope=shared');
  await reader.getByText('No private pages have been shared with you yet.').waitFor();
  assert.equal((await reader.goto(base + share_url)).status(), 200);
  await reader.getByRole('heading', { name: 'New timeline' }).waitFor();
});

test('SSO visual review keeps session data outside both versions and rechecks team access on reload', async (t) => {
  const context = await browser.newContext();
  t.after(() => context.close());
  const page = await context.newPage();
  page.setDefaultTimeout(8000);
  idp.st.next = { sub: 'compare-1', email: 'compare-reader@example.com', email_verified: true };
  await page.goto(base + '/account');
  const session = (await context.cookies(base)).find((c) => c.name === 'html_server_session');
  const reader = store.sessionUser(session.value);
  const slug = 'designs/board.html', manager = store.userForToken(author), owner = manager.id;
  store.createTeam(manager, 'designers');
  store.setTeamMember(manager, 'designers', manager.name);
  store.setTeamMember(manager, 'designers', reader.name);
  const entry = Buffer.from(`<title>Private bundle</title><p></p><script type="module" src="./app.js"></script>`);
  for (const n of [1, 2]) {
    const script = Buffer.from(`let status;
      try { status = (await fetch('/api/me', {credentials: 'include'})).status; } catch { status = 'blocked'; }
      document.querySelector('p').textContent = 'Version ${n}: ' + status;`);
    store.putVersion(owner, slug, entry, { visibility: 'team', team: 'designers', bundle: new Map([['index.html', entry], ['app.js', script]]) });
  }
  store.addComment(owner, slug, 'Confidential draft', 2);
  const { share_url } = store.describe(slug, owner);
  await page.goto(base + '/review/' + slug + '?of=visual&from=1&to=2');
  for (const [side, n] of [['before', 1], ['after', 2]]) {
    const pane = page.locator('#' + side + '-pane iframe');
    await pane.contentFrame().getByText(new RegExp(`Version ${n}: (blocked|401)`)).waitFor();
    const html = await pane.getAttribute('srcdoc');
    for (const secret of [share_url.slice(3), session.value, reader.name, 'data-sso-user']) assert.ok(!html.includes(secret), secret === reader.name ? 'session name' : 'credential');
  }
  await page.locator('#compare-files summary').click();
  await page.frameLocator('#compare-files iframe').getByText('v1', { exact: true }).waitFor();
  await page.getByText('Confidential draft').waitFor();
  store.removeTeamMember(manager, 'designers', reader.name);
  await page.getByRole('button', { name: 'Reload both previews' }).click();
  await page.locator('#err').filter({ hasText: /no such artifact/i }).waitFor();
  assert.equal(await page.locator('#comparison iframe').count(), 0);
  assert.equal(await page.locator('#compare-files code').count(), 0);
  assert.equal(await page.locator('#after-label').textContent(), '');
  assert.equal(await page.locator('#list').textContent(), '');
  assert.equal(await page.locator('#title').textContent(), '');
  store.setVisibility(owner, slug, 'public');
  await page.reload();
  await page.frameLocator('#before-pane iframe').getByText(/Version 1: (blocked|401)/).waitFor();
  await page.frameLocator('#after-pane iframe').getByText(/Version 2: (blocked|401)/).waitFor();
});

test('SSO: a commenter can add a run without a token and losing access also cuts off its files', async (t) => {
  const context = await browser.newContext();
  t.after(() => context.close());
  const page = await context.newPage();
  page.setDefaultTimeout(8000);
  idp.st.next = { sub: 'run-reviewer', email: 'run-reviewer@example.com', email_verified: true };
  await page.goto(base + '/account');
  const session = (await context.cookies(base)).find((c) => c.name === 'html_server_session');
  const user = store.sessionUser(session.value);
  const slug = 'sso/SKILL.md', owner = store.userForToken(author).id;
  store.putVersion(owner, slug, Buffer.from('# Weekly summary'), { visibility: 'private' });
  store.setCollaborator(owner, slug, user.name, 'commenter');
  await page.goto(base + '/' + slug);
  await page.getByRole('button', { name: '+ Add run' }).click();
  const form = page.getByRole('dialog');
  assert.equal(await form.getByLabel('Sign-in token').isVisible(), false);
  await form.getByText('Paste output text').click();
  await form.getByLabel('Output text').fill('Results improved.');
  await form.getByText('Paste a trace').click();
  await form.getByLabel('Trace text').fill('Read the notes');
  await form.getByLabel('Share with page readers').check();
  await form.getByRole('button', { name: 'Save run' }).click();
  await page.getByText('Results improved.').waitFor();
  assert.equal(await page.evaluate(() => localStorage.getItem('artifact_token')), null);
  const [run] = store.runs.list(slug, owner);
  assert.equal(run.author, user.name);
  assert.equal(Object.hasOwn(run, 'trace'), false);
  const url = run.outputs[0].url;
  const read = () => page.evaluate(async (url) => (await fetch(url)).status, url);
  assert.equal(await read(), 200);
  store.revokeCollaborator(owner, slug, user.name);
  assert.equal(await read(), 404);
  const response = await page.reload();
  assert.equal(response.status(), 404);
  assert.doesNotMatch(await page.locator('body').innerText(), /Results improved|Read the notes/);
});

test('SSO: Activity in a page\'s menu names who opened it, and a private page tells only its owner', async (t) => {
  store.setTrackPeople('on');
  t.after(() => store.setTrackPeople('off'));
  async function signIn(name) {
    const context = await browser.newContext();
    t.after(() => context.close());
    const page = await context.newPage();
    page.setDefaultTimeout(8000);
    idp.st.next = { sub: name, email: name + '@example.com', email_verified: true };
    await page.goto(base + '/account');
    const session = (await context.cookies(base)).find((c) => c.name === 'html_server_session');
    return { page, user: store.sessionUser(session.value) };
  }
  const { page: writer, user: owner } = await signIn('activity-owner');
  const { page: reader, user: guest } = await signIn('activity-reader');
  store.putVersion(owner.id, 'plan.html', Buffer.from('<title>Plan</title><h1>The plan</h1>'));
  store.putVersion(owner.id, 'plan-note.md', Buffer.from('# Plan note'));
  store.putVersion(owner.id, 'plan-doc.md', Buffer.from('# Plan document'), { kind: 'document' });
  const dialog = (page) => page.getByRole('dialog', { name: 'Activity' });
  const rows = (page) => dialog(page).locator('.link-list li');
  const fromMenu = async (page) => {
    await page.locator('#page-menu-btn').click();
    await page.getByRole('menuitem', { name: 'Activity' }).click();
  };

  await reader.goto(base + '/pages/plan.html');
  await reader.frameLocator('.page-frame').getByText('The plan').waitFor();
  await writer.goto(base + '/pages/plan.html');
  await writer.frameLocator('.page-frame').getByText('The plan').waitFor();
  await fromMenu(writer);
  await rows(writer).nth(1).waitFor();
  assert.equal(await writer.locator('#page-menu').isVisible(), false);
  assert.match(await dialog(writer).locator('.activity-facts').innerText(), /Total viewers\s+2\s+Total views\s+2[\s\S]+Created[\s\S]+by activity-owner/);
  assert.match(await rows(writer).filter({ hasText: guest.name }).innerText(), /Last viewed [\s\S]+1 view$/);
  assert.match(await rows(writer).filter({ hasText: owner.name }).innerText(), /owner, you/);
  const { violations } = await new AxeBuilder({ page: writer }).include('.activity-dialog').analyze();
  assert.deepEqual(violations.map((v) => v.id), []);
  await writer.setViewportSize({ width: 375, height: 700 });
  assert.equal(await dialog(writer).evaluate((d) => d.scrollWidth <= d.clientWidth), true);
  await writer.keyboard.press('Escape');
  await dialog(writer).waitFor({ state: 'detached' });

  // The site's frame, a note (through Review) and a document have it too.
  await reader.goto(base + '/pages/plan.html?frame=1');
  await reader.getByRole('button', { name: 'Activity' }).click();
  await rows(reader).first().waitFor();
  await reader.goto(base + '/pages/plan-note.md');
  await reader.getByRole('link', { name: 'activity', exact: true }).click();
  await rows(reader).filter({ hasText: guest.name }).waitFor();
  await reader.goto(base + '/pages/plan-doc.md');
  await fromMenu(reader);
  await rows(reader).filter({ hasText: guest.name }).waitFor();

  store.setVisibility(owner.id, 'plan.html', 'private');
  store.setCollaborator(owner.id, 'plan.html', guest.name, 'viewer');
  await reader.goto(base + '/pages/plan.html');
  await fromMenu(reader);
  await dialog(reader).getByText('Only the owner of a private page can see who opened it.').waitFor();
  assert.equal(await rows(reader).count(), 0);
  assert.doesNotMatch(await dialog(reader).innerText(), new RegExp(guest.name));
});
