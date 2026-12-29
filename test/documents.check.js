// A document in real browsers: writing, suggesting and commenting together.
//   npm run test:browser
import assert from 'node:assert/strict';
import { test } from 'node:test';
import AxeBuilder from '@axe-core/playwright';
import { renderTyped } from '../src/types.js';
import { base, browser, context, errors, page, store, token } from './browser-fixture.js';

const START = '# Launch plan\n\nThe app ships in three stages.\n\nSupport answers within a day.\n\n## Goals\n\n- Fast\n- Kind\n';
let n = 0;
const owner = () => store.userForToken(token).id;
function make(body = START, options = {}) {
  const slug = `doc-${++n}.md`;
  store.putVersion(owner(), slug, Buffer.from(body), { kind: 'document', visibility: 'private', ...options });
  return slug;
}
const people = {};
function invite(slug, name, role) {
  people[name] ??= store.createUser(name);
  store.setCollaborator(owner(), slug, name, role);
  return people[name];
}
/** The document as someone sees it: each person has a browser of their own. */
async function open(t, slug, as = token, view = page) {
  if (as !== token) {
    const other = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    t.after(() => other.close());
    view = await other.newPage(); view.setDefaultTimeout(8000);
    view.on('pageerror', (e) => errors.push(e.message));
  }
  await view.addInitScript((x) => { try { localStorage.setItem('artifact_token', x); } catch { /* a sandboxed preview */ } }, as);
  await view.goto(`${base}/review/${slug}?doc=1`);
  await view.locator('.doc-text:not([hidden]) p').first().waitFor();
  await view.locator('#doc-tools:not([hidden]), body[data-mode=viewing]').first().waitFor();
  return view;
}
const settled = (view) => view.waitForFunction(() => document.getElementById('doc-status').textContent === 'Saved');
const shown = (view) => view.locator('.doc-text:not([hidden])');
const endOf = async (view, words) => { await shown(view).getByText(words).first().click(); await view.keyboard.press('End'); };
const count = (view, selector, n) => view.waitForFunction(([q, m]) => document.querySelectorAll(q).length === m, [selector, n]);
const mode = async (view, name) => { await view.locator('#doc-mode > button').click(); await view.locator('#doc-mode').getByRole('menuitemradio', { name }).click(); };

test('an editor writes, a commenter suggests, and each sees the other as it happens', async (t) => {
  const slug = make(), jo = await open(t, slug, invite(slug, 'jo', 'commenter')), me = await open(t, slug);
  assert.equal(await me.locator('#doc-mode > button').getAttribute('aria-label'), 'Mode: Editing');
  assert.equal(await jo.locator('#doc-mode > button').getAttribute('aria-label'), 'Mode: Suggesting');
  await me.locator('#who [aria-label="jo"]').waitFor();
  await endOf(jo, 'within a day'); await jo.keyboard.type(' at most');
  await jo.locator('.doc-text').getByText('three', { exact: false }).first().waitFor();
  await endOf(me, 'three stages'); await me.keyboard.type(' Really.');
  await me.locator('.card.suggestion').waitFor();
  assert.match(await me.locator('.card.suggestion').innerText(), /jo[\s\S]*Add “at most”/);
  await jo.getByText('stages. Really.').waitFor();
  assert.equal(await jo.getByRole('button', { name: 'Accept' }).count(), 0);
  await me.locator('.peer-caret', { hasText: 'jo' }).waitFor({ state: 'attached' });
  await me.locator('.card').getByRole('button', { name: 'Accept' }).click();
  await jo.locator('.card').waitFor({ state: 'detached' });
  assert.equal(await shown(jo).locator('ins').count(), 0);
  await jo.getByText('Support answers within a day. at most').waitFor();
  await settled(me);
  await me.keyboard.press('ControlOrMeta+s');
  await me.getByText('Saved as v2').waitFor();
  assert.match(store.readVersion(store.find(slug)).source.toString(), /three stages\. Really\.\n\nSupport answers within a day\. at most/);
});

test('Editing, Suggesting and Viewing: the same typing changes the text, proposes a change, or does nothing', async (t) => {
  const slug = make(), me = await open(t, slug);
  await mode(me, 'Suggesting');
  await shown(me).getByText('Fast').dblclick(); await me.keyboard.type('Quick');
  await shown(me).getByText('three stages').click(); await me.keyboard.press('Home'); await me.keyboard.press('Enter');
  assert.deepEqual([await shown(me).locator('del').innerText(), await shown(me).locator('li ins').innerText()], ['Fast', 'Quick']);
  await count(me, '.card.suggestion', 2);
  await mode(me, 'Viewing');
  await count(me, '.card.suggestion', 0);
  assert.equal(await shown(me).locator('ins, del').count(), 0);
  await shown(me).getByText('Kind').click(); await me.keyboard.type('zzz');
  assert.doesNotMatch(await shown(me).innerText(), /zzz|Quick/);
  await mode(me, 'Editing');
  await me.locator('#doc-pending > button').click(); await me.getByRole('menuitem', { name: 'Reject all' }).click();
  await me.locator('dialog').getByRole('button', { name: 'Reject all' }).click();
  await me.locator('.card').first().waitFor({ state: 'detached' });
  assert.match(await shown(me).innerText(), /Fast/);
  // Undo gives them back; a suggestion joined to the text stays when accepted.
  await me.keyboard.press('ControlOrMeta+z');
  await count(me, '.card.suggestion', 2);
  await settled(me);
  const live = store.liveDraft(store.find(slug).id).state.toString();
  assert.match(live, /Quick/);
});

test('comments sit beside their words, take replies, and go when resolved', async (t) => {
  const slug = make(), jo = await open(t, slug, invite(slug, 'jo', 'commenter')), me = await open(t, slug);
  await endOf(me, 'three stages'); await me.keyboard.press('ArrowLeft'); await me.keyboard.press('ControlOrMeta+Shift+ArrowLeft');
  await me.locator('#doc-add').click();
  await me.locator('.card.draft textarea').fill('Is <b>this</b> settled?');
  await me.locator('.card.draft').getByRole('button', { name: 'Comment' }).click();
  await jo.locator('.card.comment').getByText('Is <b>this</b> settled?').waitFor();
  assert.equal(await shown(jo).locator('.cmt').count(), 1);
  await shown(jo).locator('.cmt').click();
  await jo.locator('.card textarea').fill('Yes');
  await jo.locator('.card').getByRole('button', { name: 'Reply' }).click();
  await me.locator('.card').getByText('Yes', { exact: true }).waitFor();
  // The highlight follows the words as the text before them changes.
  await shown(me).getByText('The app').click(); await me.keyboard.press('Home'); await me.keyboard.type('Now: ');
  await jo.getByText('Now:').waitFor();
  const marked = await shown(me).locator('.cmt').innerText();
  assert.deepEqual([marked, await shown(jo).locator('.cmt').innerText()], ['stages', 'stages']);
  await shown(me).locator('.cmt').click();
  await me.locator('.card').getByRole('button', { name: 'Resolve' }).click();
  await jo.locator('.card').waitFor({ state: 'detached' });
  assert.equal(await shown(jo).locator('.cmt').count(), 0);
  await me.getByRole('button', { name: 'Show 1 resolved comment' }).click();
  await me.locator('.card.resolved').waitFor();
});

test('a reader sees the text change and no suggestions; a stranger sees nothing', async (t) => {
  const slug = make(), sam = await open(t, slug, invite(slug, 'sam', 'viewer')), me = await open(t, slug);
  assert.ok(await sam.locator('#doc-tools').isHidden());
  await mode(me, 'Suggesting');
  await endOf(me, 'within a day'); await me.keyboard.type(' HIDDEN');
  await mode(me, 'Editing');
  await endOf(me, 'three stages'); await me.keyboard.type(' Shown.');
  await sam.getByText('stages. Shown.').waitFor();
  assert.doesNotMatch(await sam.content(), /HIDDEN/);
  const out = await browser.newContext(); t.after(() => out.close());
  const stranger = await out.newPage();
  await stranger.goto(`${base}/review/${slug}?doc=1`);
  await stranger.getByText('you need to sign in to open it').waitFor();
  assert.doesNotMatch(await stranger.content(), /Launch plan/);
});

test('typing carries on while offline and arrives when the connection is back', async (t) => {
  const slug = make(), jo = await open(t, slug, invite(slug, 'jo', 'editor')), me = await open(t, slug);
  // The server ends the socket; the page may not get another until it is let back.
  await context.route('**/room-ticket', (r) => r.abort());
  await me.evaluate(() => { window.gone = true; });
  const { roomHub } = await import('../src/rooms.js');
  const hub = roomHub(store), mine = hub.connections(store.find(slug).id).find((c) => c.viewerId === owner());
  mine.socket.close(1011, 'test');
  await me.getByText(/^Offline/).waitFor();
  await endOf(me, 'three stages'); await me.keyboard.type(' Offline words.');
  await endOf(jo, 'within a day'); await jo.keyboard.type(' Meanwhile.');
  await settled(jo);
  await context.unroute('**/room-ticket');
  await me.getByText('day. Meanwhile.').waitFor({ timeout: 15000 });
  await jo.getByText('stages. Offline words.').waitFor();
  await settled(me);
});

test('the toolbar: headings, lists, links, tables, checklists and images, as Markdown', async (t) => {
  const slug = make('# Tools\n\nPlain words here.\n'), me = await open(t, slug);
  await shown(me).getByText('Plain').click(); await me.keyboard.press('Home');
  for (let i = 0; i < 5; i++) await me.keyboard.press('Shift+ArrowRight');
  await me.locator('[data-run=strong]').click();
  await me.locator('[data-run=strong][aria-pressed=true]').waitFor();
  await me.locator('[data-run=link]').click();
  await me.getByLabel('Address').fill('javascript:alert(1)'); await me.keyboard.press('Enter');
  await me.getByText('That address can’t be used').waitFor();
  assert.equal(await shown(me).locator('a').count(), 0);
  await me.locator('[data-run=link]').click();
  await me.getByLabel('Address').fill('example.com/a'); await me.keyboard.press('Enter');
  await shown(me).locator('a[href="https://example.com/a"]').waitFor();
  await endOf(me, 'words here'); await me.keyboard.press('Enter');
  await me.keyboard.type('## Next'); await me.keyboard.press('Enter');
  assert.equal(await shown(me).locator('h2').innerText(), 'Next');
  await me.locator('[data-run=checklist]').click(); await me.keyboard.type('First'); await me.keyboard.press('Enter'); await me.keyboard.type('Second');
  await me.keyboard.press('Enter'); await me.keyboard.press('Enter');
  await me.locator('[data-run=table]').click(); await me.keyboard.type('Cell'); await me.keyboard.press('Tab'); await me.keyboard.type('Two');
  const box = await shown(me).locator('li.task').first().boundingBox();
  await me.mouse.click(box.x - 16, box.y + 12);
  assert.equal(await shown(me).locator('li.task').first().getAttribute('data-checked'), 'true');
  await shown(me).getByText('Next').click(); await me.keyboard.press('End');
  await me.locator('[data-run=image]').click();
  await me.locator('dialog input[type=file]').setInputFiles({ name: 'my chart.png', mimeType: 'image/png', buffer: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64') });
  await me.getByLabel('Describe it').fill('A chart'); await me.keyboard.press('Enter');
  await me.waitForFunction(() => document.querySelector('.doc-text:not([hidden]) img[alt="A chart"]')?.naturalWidth === 1);
  await settled(me); await me.keyboard.press('ControlOrMeta+s'); await me.getByText('Saved as v2').waitFor();
  const md = store.readVersion(store.find(slug)).source.toString();
  assert.match(md, /^# Tools\n\n\[?\*\*\[?Plain/);
  for (const part of ['https://example.com/a', '## Next![A chart](/assets/my-chart-', '- [x] First\n- [ ] Second', '| Cell | Two |  |']) assert.ok(md.includes(part), `${part}\n\n${md}`);
});

test('a new document from the library', async () => {
  await page.addInitScript((x) => { try { localStorage.setItem('artifact_token', x); } catch { /* a sandboxed preview */ } }, token);
  await page.goto(`${base}/?kind=document`);
  assert.equal(await page.getByRole('heading', { level: 1 }).innerText(), 'Documents');
  await page.getByRole('button', { name: 'New document' }).click();
  await page.getByRole('textbox', { name: 'Title' }).fill('Q3: plan & *notes*'); await page.keyboard.press('Enter');
  await page.waitForURL(/\/review\/q3-plan-notes\.md\?doc=1/);
  await shown(page).getByRole('heading', { name: 'Q3: plan & *notes*' }).waitFor();
  assert.equal(await page.title(), 'Q3: plan & *notes*');
  assert.equal(store.find('q3-plan-notes.md').visibility, 'private');
  await page.goto(`${base}/`);
  await page.getByRole('button', { name: 'New', exact: true }).click();
  await page.getByRole('textbox', { name: 'Title' }).fill('Q3 plan notes'); await page.keyboard.press('Enter');
  await page.waitForURL(/q3-plan-notes-2\.md/);
});

test('on a phone the toolbar scrolls and the cards open over the text; dark mode keeps its contrast', async (t) => {
  const slug = make(), jo = invite(slug, 'jo', 'commenter');
  store.addComment(store.userForToken(jo).id, slug, 'Short enough?', null, null, { quote: 'three stages' });
  await page.setViewportSize({ width: 390, height: 800 });
  const me = await open(t, slug);
  assert.equal(await me.evaluate(() => document.documentElement.scrollWidth), 390);
  await me.getByRole('button', { name: 'Comments and suggestions: 1' }).click();
  assert.ok(await me.getByText('Short enough?').isVisible());
  await me.keyboard.press('Escape');
  assert.ok(await me.getByText('Short enough?').isHidden());
  await me.setViewportSize({ width: 1280, height: 900 });
  await mode(me, 'Suggesting'); await endOf(me, 'within a day'); await me.keyboard.type(' or two'); await me.locator('.card.suggestion').waitFor();
  for (const colorScheme of ['light', 'dark']) {
    await me.emulateMedia({ colorScheme, reducedMotion: 'reduce' });
    const { violations } = await new AxeBuilder({ page: me }).analyze();
    assert.deepEqual(violations.map((v) => [colorScheme, v.id, v.nodes.map((x) => `${x.target} ${x.failureSummary}`)]), []);
  }
});

test('Review shows the version you choose of a document or sheet that only its team or invited people read', async () => {
  const admin = store.userForToken(token);
  store.createTeam(admin, 'versions-team');
  store.setTeamMember(admin, 'versions-team', store.userName(admin.id));
  const sheet = (word) => renderTyped('sheet', { title: 'Numbers', sheets: [{ name: 'Sheet1', cells: { A1: word } }] });
  for (const audience of [{ visibility: 'team', team: 'versions-team' }, { visibility: 'private' }]) {
    const doc = make('# Plan\n\nFirst words.\n', audience), book = `book-${audience.visibility}.html`;
    store.putVersion(owner(), doc, Buffer.from('# Plan\n\nLatest words.\n'));
    store.putVersion(owner(), book, sheet('First words.'), audience); store.putVersion(owner(), book, sheet('Latest words.'));
    assert.equal(store.find(book).kind, 'sheet');
    for (const slug of [doc, book]) {
      await page.addInitScript((x) => { try { localStorage.setItem('artifact_token', x); } catch { /* a sandboxed preview */ } }, token);
      await page.goto(`${base}/review/${slug}?v=1`);
      await page.frameLocator('#frame').getByText('First words.').first().waitFor();
      await page.goto(await page.locator('#open').evaluate((a) => a.href));
      await page.getByText('First words.').first().waitFor();
      assert.equal(await page.getByText('Latest words.').count(), 0);
    }
  }
});
