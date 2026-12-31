// A link to one tab of an HTML page: the address follows the page's tab, and opens it.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { base, context, page, store, token } from './browser-fixture.js';

const panels = '<section id="one">First panel</section><section id="two">Second panel</section>';
const show = `const show = (t) => { for (const s of document.querySelectorAll('section')) s.hidden = s.id !== (t || 'one'); };`;
const buttons = '<button id="b1">One</button><button id="b2">Two</button>';
const hashPage = (write) => `<!doctype html><title>Tabs</title>${buttons}${panels}<script>${show}
  const read = () => show(location.hash.slice(1)); read(); addEventListener('hashchange', read);
  b1.onclick = () => { show('one'); ${write('one')} }; b2.onclick = () => { show('two'); ${write('two')} };</script>`;

// How pages make tabs: [what a reader clicks for the second one, the address it gets, the page].
const PAGES = {
  'location.hash': ['#b2', '#two', hashPage((t) => `location.hash = '${t}'`)],
  replaceState: ['#b2', '#two', hashPage((t) => `history.replaceState(null, '', '#${t}')`)],
  pushState: ['#b2', '#two', hashPage((t) => `history.pushState(null, '', '#${t}')`)],
  links: ['a[href="#two"]', '#two', `<!doctype html><title>Tabs</title><a href="#one">One</a> <a href="#two">Two</a>${panels}<script>${show}
    const read = () => show(location.hash.slice(1)); read(); addEventListener('hashchange', read);</script>`],
  'links the page handles': ['a[href="#two"]', '#two', `<!doctype html><title>Tabs</title><a class="tab" href="#one">One</a> <a class="tab" href="#two">Two</a>${panels}<script>${show}
    show(); for (const a of document.links) a.onclick = (e) => { e.preventDefault(); show(a.hash.slice(1)); };</script>`],
  ':target': ['a[href="#two"]', '#two', `<!doctype html><title>Tabs</title><style>section{display:none}section:target{display:block}</style><a href="#one">One</a> <a href="#two">Two</a>${panels}`],
  'named hash': ['#b2', '#tab=two', `<!doctype html><title>Tabs</title>${buttons}${panels}<script>${show}
    const read = () => show(new URLSearchParams(location.hash.slice(1)).get('tab')); read(); addEventListener('hashchange', read);
    b2.onclick = () => { location.hash = 'tab=two'; };</script>`],
  query: ['#b2', '?tab=two', `<!doctype html><title>Tabs</title>${buttons}${panels}<script>${show}
    const read = () => show(new URLSearchParams(location.search).get('tab')); read(); addEventListener('popstate', read);
    b2.onclick = () => { history.pushState(null, '', '?tab=two'); read(); };</script>`],
  // Pages whose script never touches the address.
  'ARIA tabs': ['#b2', '#two', `<!doctype html><title>Tabs</title><div role="tablist"><button id="b1" role="tab" aria-controls="one">One</button><button id="b2" role="tab" aria-controls="two">Two</button></div>${panels}<script>${show}
    show(); for (const b of [b1, b2]) b.onclick = () => { show(b.getAttribute('aria-controls')); for (const x of [b1, b2]) x.setAttribute('aria-selected', x === b); };</script>`],
  'data-tab': ['#b2', '#two', `<!doctype html><title>Tabs</title><button id="b1" data-tab="one">One</button><button id="b2" data-tab="two">Two</button>${panels}<script>${show}
    addEventListener('DOMContentLoaded', () => { show(); for (const b of [b1, b2]) b.addEventListener('click', (e) => { e.stopPropagation(); show(b.dataset.tab); }); });</script>`],
  onclick: ['#b2', '#two', `<!doctype html><title>Tabs</title><button class="tablinks active" id="b1" onclick="openTab(event, 'one')">One</button><button class="tablinks" id="b2" onclick="openTab(event, 'two')">Two</button>${panels}<script>${show}
    show(); function openTab(e, t) { show(t); }</script>`],
  'class and text': ['.tab-btn:nth-of-type(2)', '#second-tab', `<!doctype html><title>Tabs</title><nav><button class="tab-btn active">First tab</button><button class="tab-btn">Second tab</button></nav>${panels}<script>${show}
    show(); document.querySelectorAll('.tab-btn').forEach((b, i) => { b.onclick = () => show(['one', 'two'][i]); });</script>`],
  'CSS radio buttons': ['label[for="t2"]', '#t2', `<!doctype html><title>Tabs</title><style>section{display:none}#t1:checked~#one,#t2:checked~#two{display:block}</style>
    <input type="radio" name="tabs" id="t1" checked><label for="t1">One</label><input type="radio" name="tabs" id="t2"><label for="t2">Two</label>${panels}`],
};
const put = (slug, body, opts) => store.putVersion(store.userForToken(token).id, slug, Buffer.from(body), opts);
const slugOf = (kind) => `tabs/${kind.replace(/\W+/g, '-').replace(/^-/, '')}.html`;
const at = (address) => page.waitForURL((url) => url.href === base + address);
const second = (scope) => scope.locator('#two').waitFor({ state: 'visible' });

for (const [kind, [tab, place, body]] of Object.entries(PAGES)) {
  test(`${kind}: the address follows the tab, opens it, and is what Copy link copies`, async () => {
    await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    const path = `/pages/${slugOf(kind)}`, frame = page.frameLocator('.page-frame');
    put(slugOf(kind), body);
    await page.goto(base + path);
    await frame.locator(tab).click();
    await second(frame);
    await at(path + place);
    await page.locator('#page-menu-btn').click();
    await page.getByRole('menuitem', { name: 'Copy link' }).click();
    await page.getByText('Link copied').waitFor();
    assert.equal(await page.evaluate(() => navigator.clipboard.readText()), base + path.replace('/pages', '') + place);
    await page.reload();
    await second(frame);
    assert.equal(page.url(), base + path + place);
    const query = place.startsWith('?');
    await page.goto(`${base}${path}${query ? place + '&' : '?'}frame=1${query ? '' : place}`);
    await second(frame);
    if (query) return;
    // An address changed in a page already open, and Back.
    await page.goto(base + path);
    await frame.locator('body').waitFor();
    await page.waitForLoadState();
    await page.evaluate((hash) => { location.hash = hash; }, place);
    await second(frame);
    // Review, and a private page's share link.
    await page.goto(`${base}/review/${slugOf(kind)}${place}`);
    await second(page.frameLocator('#frame'));
    await at(`/review/${slugOf(kind)}?v=1${place}`);
    const slug = 'private-' + slugOf(kind);
    put(slug, body, { visibility: 'private' });
    const share = new URL(store.describe(slug, store.userForToken(token).id).share_url, base).pathname;
    await page.goto(base + share);
    await page.locator(tab).click();
    await at(share + place);
    await page.reload();
    await second(page);
    await page.goto(base + '/');
    await page.evaluate((t) => localStorage.setItem('artifact_token', t), token);
    await page.goto(`${base}/pages/${slug}${place}`);
    await second(page.frameLocator('#frame'));
    await page.goto(`${base}/review/${slug}`);
    await page.frameLocator('#frame').locator(tab).click();
    await at(`/review/${slug}?v=1${place}`);
  });
}

test('Back returns to the tab before, in the page and in the address', async () => {
  for (const kind of ['location.hash', 'query']) {
    const path = `/pages/${slugOf(kind)}`, frame = page.frameLocator('.page-frame');
    put(slugOf(kind), PAGES[kind][2]);
    await page.goto(base + path);
    await frame.locator('#b2').click();
    await at(path + PAGES[kind][1]);
    await page.goBack();
    await frame.locator('#one').waitFor({ state: 'visible' });
    await at(path);
  }
});

test('a page moves only its own part of the address', async () => {
  put('mover.html', `<!doctype html><title>Mover</title><button>Go</button><script>
    document.querySelector('button').onclick = () => { history.replaceState(null, '', '?tab=x&raw=1&v=9&embed=0#comments'); parent.postMessage({ htmlServer: 'place', hash: 'https://example.com/', search: '?frame=1' }, '*'); };</script>`);
  await page.goto(base + '/pages/mover.html?bar=1');
  await page.frameLocator('.page-frame').getByRole('button').click();
  await at('/pages/mover.html?tab=x&bar=1');
  await page.goto(base + '/pages/mover.html#comments'); // the site's own
  await page.locator('#page-comments').waitFor({ state: 'visible' });
  assert.equal(new URL(page.url()).hash, '#comments');
});

test('a tab inside another tab opens both, and Review keeps the tab across versions and comparisons', async () => {
  const html = `<!doctype html><title>Nested</title><button data-tab="a">A</button><button data-tab="b">B</button>
    <div id="a">A panel</div><div id="b" hidden><button data-tab="b1">B1</button><button data-tab="b2">B2</button><p id="b1">B1 panel</p><p id="b2" hidden>B2 panel</p></div>
    <script>for (const b of document.querySelectorAll('button')) b.onclick = () => { for (const x of b.parentElement.querySelectorAll(':scope > button')) document.getElementById(x.dataset.tab).hidden = x !== b; };</script>`;
  put('nested.html', html); put('nested.html', html.replace('B2 panel', 'B2 panel, again'));
  await page.goto(base + '/pages/nested.html#b2');
  await page.frameLocator('.page-frame').getByText('B2 panel').waitFor({ state: 'visible' });
  await page.goto(base + '/review/nested.html#b2');
  const frame = page.frameLocator('#frame');
  await frame.getByText('B2 panel, again').waitFor({ state: 'visible' });
  await page.locator('#ver').selectOption('1');
  await at('/review/nested.html?v=1#b2');
  await frame.getByText('B2 panel', { exact: true }).waitFor({ state: 'visible' });
  await page.locator('#ver').selectOption('2');
  await at('/review/nested.html?v=2#b2');
  await page.locator('#changes').click();
  await at('/review/nested.html?v=2');
  await page.locator('#changes').click();
  await at('/review/nested.html?v=2#b2');
  await frame.getByText('B2 panel, again').waitFor({ state: 'visible' });
});
