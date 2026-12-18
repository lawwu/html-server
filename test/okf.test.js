// Open Knowledge Format (https://okf.md, v0.3): a bundle synced from test/okf-bundle, read
// the way a browser of it would: its links, backlinks and graph, what a concept's
// frontmatter says, its folders' index.md and log.md. The bundle is published under a
// folder (`sync --folder catalog`), where a link from the bundle's root is the hard case.
import assert from 'node:assert/strict';
import { cpSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { noteLinks, noteTags, noteTitle, pageHref, parseFrontmatter, publishedRoot, renderMarkdown } from '../src/markdown.js';
import { bundleRole, concept, conceptTags, frontmatter, indexSections, instant, pathFields } from '../src/okf.js';
import { makeServer } from '../src/server.js';
import { FolderSync } from '../src/sync.js';
import { syncRemote } from '../src/sync-remote.js';
import { testDatabase } from './fixture.js';

const BUNDLE = new URL('./okf-bundle', import.meta.url).pathname;
let dir, db, store, server, url, token;

before(async () => {
  dir = mkdtempSync(join(tmpdir(), 'html-server-okf-'));
  db = await testDatabase(dir);
  server = makeServer(store = db.open());
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  url = `http://127.0.0.1:${server.address().port}`;
  token = store.createUser('cataloguer');
});
after(async () => {
  await new Promise((r) => server.close(r));
  await store.close();
  await db.drop();
  rmSync(dir, { recursive: true, force: true });
});

/** The CLI's way to the API, for FolderSync. */
async function api(method, path, { body } = {}) {
  const r = await fetch(url + path, { method, body, headers: { Authorization: `Bearer ${token}` } });
  const json = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(json.error || `HTTP ${r.status}`);
  return json;
}
async function sync(folder, opts = {}) {
  const events = [];
  const result = await new FolderSync(folder, { remote: syncRemote(api), onEvent: (e) => events.push(e) }).run(opts);
  return { ...result, events };
}
const page = async (path) => (await fetch(url + path, { headers: { 'User-Agent': 'Mozilla/5.0 test' } })).text();
const json = async (path) => (await fetch(url + path)).json();
const backlinks = (slug) => store.backlinks(store.find(slug), null).map((b) => b.slug).sort();

// --- reading frontmatter ------------------------------------------------------------

test('a concept: type, resource, status and the trust tier from current verifications only', () => {
  const now = Date.parse('2026-12-01T00:00:00Z');
  const read = (yaml, path = 'tables/orders.md') => concept(frontmatter(`---\n${yaml}\n---\nbody`), { path, now });
  assert.equal(read('title: No type'), null); // not a concept
  assert.equal(read('type: Metric', 'metrics/index.md'), null); // a reserved name never is one, whatever it says
  assert.equal(read('type: Metric', 'log.md'), null);
  assert.equal(read('type: ""'), null);

  const bare = read('type: Metric');
  assert.deepEqual([bare.type, bare.resource, bare.status, bare.tier, bare.stale, bare.sources], ['Metric', '', '', 'unverified', null, []]);

  // A person verified it, then it changed: their check is history, the later process's is current.
  const c = read(['type: BigQuery Table', 'resource: bigquery://acme.sales.orders', 'status: stable',
    'generated: { by: odcl/0.6.0, at: "2026-11-02T08:00:00Z" }',
    'verified:', '  - { by: "human:ahormati", at: "2026-11-01T09:00:00Z" }', '  - { by: "process:nightly", at: "2026-11-06T02:00:00Z" }', '  - { by: "human:nobody" }',
    'stale_after: "2027-01-01"'].join('\n'));
  assert.equal(c.resource, 'bigquery://acme.sales.orders');
  assert.equal(c.status, ''); // stable is the default
  assert.equal(c.tier, 'machine-confirmed');
  assert.deepEqual(c.verified.map((v) => [v.by, v.current]), [['process:nightly', true], ['human:ahormati', false]]); // newest first; no `at`: ignored
  assert.equal(c.stale, 'fresh');

  // One verifier written as a mapping is a list of one; a team is not a person.
  assert.equal(read('type: T\nverified: { by: "human:lwu", at: "2026-11-05T09:00:00Z" }').tier, 'human-reviewed'); // nothing generated to be older than
  assert.equal(read('type: T\ngenerated: { by: a/1, at: "2026-11-01T00:00:00Z" }\nverified: { by: "team:finance", at: "2026-11-05" }').tier, 'machine-confirmed');
  assert.equal(read('type: T\ngenerated: { by: a/1, at: "2026-11-09T00:00:00Z" }\nverified: { by: "human:lwu", at: "2026-11-05T09:00:00Z" }').tier, 'unverified');

  // Stale on or after the instant; a date alone is the start of that day in UTC; unreadable is never fresh.
  assert.equal(read('type: T\nstale_after: "2026-12-01T00:00:00Z"').stale, 'stale');
  assert.equal(read('type: T\nstale_after: 2026-12-02').stale, 'fresh'); // a YAML-native date
  assert.equal(read('type: T\nstale_after: next quarter').stale, 'malformed');
  assert.equal(read('type: T\nstale_after: "2026-06-30T14:00:00"').stale, 'malformed'); // no offset
  assert.equal(read('type: T\nstale_after:').stale, null); // null is absent
  assert.equal(instant('2026-06-30'), Date.parse('2026-06-30T00:00:00Z'));

  // Unknown status is kept and isn't stable; v0.1's `timestamp` stands in when nothing says who generated it.
  assert.equal(read('type: T\nstatus: archived').status, 'archived');
  assert.equal(read('type: T\ntimestamp: "2026-05-28T14:30:00Z"').generated.at, '2026-05-28T14:30:00Z');
  // A source without a resource is ignored; unknown keys anywhere are fine.
  assert.deepEqual(read('type: T\nx-acme-owner: team:x\nsources:\n  - id: a\n    resource: https://a.example\n    x-note: hi\n  - title: no resource').sources.map((s) => s.id), ['a']);
  // An Attested Computation is only attestable with a runtime and an attester.
  assert.equal(read('type: Attested Computation\nruntime: bigquery').attestable, false);
  assert.equal(read('type: Attested Computation\nruntime: bigquery\nattester: { resource: /references/eq.py }').attestable, true);
});

test('tags, path fields and the role of a file in its bundle', () => {
  assert.deepEqual(conceptTags({ tags: 'sales, marketing' }), ['sales, marketing']); // one scalar is one tag
  assert.deepEqual(noteTags({ type: 'Metric', tags: 'sales, marketing' }), ['sales, marketing']);
  assert.deepEqual(noteTags({ tags: 'sales, marketing' }), ['sales', 'marketing']); // a plain note's, as before
  assert.deepEqual(conceptTags({ tags: null }), []);
  const data = frontmatter('---\ntype: T\nresource: https://x.example\nsuperseded_by: /metrics/net.md\ncomputation: lib/rev.sql\n'
    + 'sources:\n  - resource: ../datasets/sales.md\n  - resource: all queries in project X\n  - resource: https://y.example\n---\n');
  assert.deepEqual(pathFields(data), ['/metrics/net.md', 'lib/rev.sql', '../datasets/sales.md']);
  assert.equal(bundleRole('tables/index.md', { type: 'T' }), 'index');
  assert.equal(bundleRole('log.md', {}), 'log');
  assert.equal(bundleRole('tables/orders.md', { type: 'T' }), 'concept');
  assert.equal(bundleRole('README.md', {}), 'file');
  assert.equal(frontmatter('---\n- a list\n---\n'), null);
  assert.equal(frontmatter('---\ntitle: a: b: c\n---\n'), null); // not YAML: read as a plain note
  assert.equal(parseFrontmatter('---\ntitle: a: b: c\n---\n').data.title, 'a: b: c');
});

test('links from the top of a bundle, and from a concept\'s path fields', () => {
  assert.equal(publishedRoot('catalog/tables/orders.md', 'tables/orders.md'), 'catalog');
  assert.equal(publishedRoot('a/b/My-Note.md', 'My Note.md'), 'a/b');
  assert.equal(publishedRoot('tables/orders.md', 'tables/orders.md'), ''); // published at the top
  assert.equal(publishedRoot('orders.md', ''), ''); // not from a folder
  assert.deepEqual(pageHref('/tables/orders.md#schema', 'catalog/datasets/sales.md', 'catalog'), { name: 'catalog/tables/orders.md', alt: 'tables/orders.md', hash: '#schema' });
  assert.deepEqual(pageHref('/tables/orders.md', 'datasets/sales.md'), { name: 'tables/orders.md', hash: '' });
  assert.deepEqual(pageHref('../tables/my%20table.md', 'catalog/datasets/sales.md', 'catalog'), { name: 'catalog/tables/my-table.md', hash: '' });
  const md = '---\ntype: Metric\nsuperseded_by: /metrics/net.md\nsources:\n  - resource: ../tables/orders.md\n---\n[o](/tables/orders.md) [c](customers.md) [x](https://x.example)';
  assert.deepEqual(noteLinks(md, { path: 'catalog/metrics/revenue.md', root: 'catalog' }).sort(),
    ['["catalog/metrics/net.md","metrics/net.md"]', '["catalog/tables/orders.md","tables/orders.md"]', 'catalog/metrics/customers.md', 'catalog/tables/orders.md'].sort());
  // Without a type the path fields are just frontmatter.
  assert.deepEqual(noteLinks('---\nsuperseded_by: /metrics/net.md\n---\ntext', { path: 'a/b.md' }), []);
  assert.equal(noteTitle({}, 'no heading', 'catalog/metrics/net-revenue.md'), 'net revenue'); // the file's name, not its folders
});

test('footnotes: numbered where cited, listed at the end, a source\'s by its id', () => {
  const md = '---\ntype: T\nsources:\n  - id: ga4\n    resource: https://ga.example/schema\n---\n'
    + 'Sharded daily.[^ga4] Twice.[^ga4] And [^note], but not [^undefined] or `[^ga4]`.\n\n[^ga4]: GA4 *export* schema\n[^note]: A second note\n    on two lines\n';
  const html = renderMarkdown(md);
  assert.match(html, /Sharded daily\.<sup class="footnote-ref"><a href="#fn-ga4" id="fnref-ga4" aria-label="Footnote 1">1<\/a><\/sup>/);
  assert.equal(html.match(/id="fnref-ga4"/g).length, 1); // the second citation has the number, not the id
  assert.match(html, /\[\^undefined\]/);
  assert.match(html, /<code>\[\^ga4\]<\/code>/);
  assert.match(html, /<section class="footnotes"[^>]*><ol><li id="fn-ga4">GA4 <em>export<\/em> schema <a class="footnote-source" href="https:\/\/ga\.example\/schema"[^>]*>source<\/a> <a class="footnote-back" href="#fnref-ga4"/);
  assert.match(html, /<li id="fn-note">A second note on two lines <a class="footnote-back"/);
  assert.doesNotMatch(renderMarkdown('No notes here, [^one] undefined.'), /footnotes/);
});

test('an index.md is read as sections of entries', () => {
  assert.deepEqual(indexSections('---\nokf_version: "0.3"\n---\n# Tables\n\n* [Orders](orders.md) - One row per order\n- [Sub](sub/)\n\nSome prose.\n\n```\n* [code](x.md)\n```\n# Empty\n'), [
    { heading: 'Tables', items: [{ title: 'Orders', href: 'orders.md', description: 'One row per order' }, { title: 'Sub', href: 'sub/', description: '' }, { text: 'Some prose.' }] },
    { heading: 'Empty', items: [] },
  ]);
});

// --- a bundle on the server -----------------------------------------------------------

test('sync reads a bundle as one: concepts, their types, and index.md and log.md apart', async () => {
  const r = await sync(BUNDLE, { folder: 'catalog' });
  assert.deepEqual(r.events.find((e) => e.type === 'okf'), { type: 'okf', version: '0.3' });
  assert.equal(r.counts.failed, 0);
  assert.equal(r.counts.new, 10); // references/export.sql is no page; every .md is, concept or not
  const roles = Object.fromEntries(store.list(null, { folder: 'catalog', limit: 50 }).map((p) => [p.slug.slice(8), [p.okf, p.concept_type]]));
  assert.deepEqual(roles, {
    'index.md': ['index', ''], 'log.md': ['log', ''], 'README.md': ['file', ''],
    'datasets/sales.md': ['concept', 'BigQuery Dataset'], 'tables/index.md': ['index', ''], 'tables/log.md': ['log', ''],
    'tables/orders.md': ['concept', 'BigQuery Table'], 'tables/customers.md': ['concept', 'BigQuery Table'],
    'metrics/revenue.md': ['concept', 'Metric'], 'metrics/net-revenue.md': ['concept', 'Metric'],
  });
  assert.equal(store.find('catalog/metrics/net-revenue.md').title, 'net revenue'); // no title: from the file name
  assert.deepEqual(store.describe('catalog/tables/customers.md', null).tags, ['sales']);
  assert.equal((await sync(BUNDLE, { folder: 'catalog' })).counts.unchanged, 10); // and again: nothing to do
});

test('links from the bundle root resolve under the folder it was published in; only concepts make backlinks and edges', async () => {
  // /tables/orders.md from datasets/, metrics/ and tables/; ../tables/orders.md; not README, index.md or log.md, which link to it too.
  assert.deepEqual(backlinks('catalog/tables/orders.md'), ['catalog/datasets/sales.md', 'catalog/metrics/net-revenue.md', 'catalog/metrics/revenue.md', 'catalog/tables/customers.md']);
  // Path fields are edges: revenue is superseded by net revenue; orders names the sales dataset as a source.
  assert.deepEqual(backlinks('catalog/metrics/net-revenue.md'), ['catalog/metrics/revenue.md']);
  assert.deepEqual(backlinks('catalog/datasets/sales.md'), ['catalog/tables/orders.md']);
  assert.deepEqual(backlinks('catalog/index.md'), []);

  const graph = await json('/api/graph');
  const names = new Map(graph.nodes.map((n) => [n.id, n.slug.slice(8)]));
  assert.deepEqual([...names.values()].sort(), ['datasets/sales.md', 'metrics/net-revenue.md', 'metrics/revenue.md', 'tables/customers.md', 'tables/orders.md']);
  assert.equal(graph.nodes.find((n) => n.slug === 'catalog/tables/orders.md').type, 'BigQuery Table');
  assert.equal(graph.edges.length, 8);
  assert.ok(graph.edges.some((e) => names.get(e.source) === 'datasets/sales.md' && names.get(e.target) === 'tables/customers.md'));

  const sales = await page('/catalog/datasets/sales.md?raw=1');
  assert.match(sales, /holds the <a href="\/catalog\/tables\/orders.md">orders<\/a> and\s+<a href="\/catalog\/tables\/customers.md">customers<\/a>/);
  const customers = await page('/catalog/tables/customers.md?raw=1');
  assert.match(customers, /<a href="\/catalog\/tables\/orders.md#schema">orders<\/a>/); // the fragment stays
  // A link to a concept nobody has written is no error: it goes where the page would be.
  assert.match(await page('/catalog/tables/orders.md?raw=1'), /<a href="\/catalog\/tables\/refunds.md">refunds table<\/a>/);
  // An index page still shows on its own, with nothing in its graph but itself.
  assert.equal((await json('/api/graph?page=catalog/index.md')).nodes.length, 1);
});

test('a concept page shows its type, description, resource, trust, staleness and sources', async () => {
  const orders = await page('/catalog/tables/orders.md?raw=1');
  assert.match(orders, /<a class="okf-badge okf-type" href="\/catalog\/\?recursive=1&amp;concept_type=BigQuery\+Table"[^>]*>BigQuery Table<\/a>/);
  assert.match(orders, /<p class="okf-description">One row per completed customer order across all channels\.<\/p>/);
  assert.match(orders, /<dt>Resource<\/dt><dd><a href="https:\/\/console\.cloud\.google\.com\/bigquery\?p=acme&amp;d=sales&amp;t=orders" rel="noopener noreferrer"/);
  assert.match(orders, /okf-human-reviewed[^>]*>Human-reviewed</);
  assert.match(orders, /<dt>Generated<\/dt><dd>by odcl\/0\.6\.0, Nov 2, 2026<\/dd>/);
  assert.match(orders, /<dt>Verified<\/dt><dd>by process:nightly, Nov 6, 2026<br>by human:ahormati, Nov 5, 2026<\/dd>/);
  assert.match(orders, /<dt>Review by<\/dt><dd>Jan 1, 2099<\/dd>/);
  assert.match(orders, /<dt>Sources<\/dt><dd><ul><li><a href="https:\/\/docs\.acme\.example\/storefront\/orders"[^>]*>Storefront order events<\/a><\/li><li><a href="\/catalog\/datasets\/sales\.md"[^>]*>Sales<\/a><\/li>/);
  assert.match(orders, /within a minute\.<sup class="footnote-ref">/); // the footnote that cites the first source
  assert.match(orders, /<a class="footnote-source" href="https:\/\/docs\.acme\.example\/storefront\/orders"/);
  assert.doesNotMatch(orders.slice(orders.indexOf('<section class="okf"'), orders.indexOf('<article')), /sales-eng/); // an extension key is carried, not shown

  // A resource that isn't a web address is shown, never made a link; a check older than the content doesn't count.
  const customers = await page('/catalog/tables/customers.md?raw=1');
  assert.match(customers, /<dt>Resource<\/dt><dd><code>bigquery:\/\/acme\.sales\.customers<\/code><\/dd>/);
  assert.match(customers, /okf-unverified[^>]*>Unverified</);
  assert.match(customers, /by process:nightly, Nov 1, 2026 <span class="okf-old">\(before the last change\)<\/span>/);

  const revenue = await page('/catalog/metrics/revenue.md?raw=1');
  assert.match(revenue, /okf-deprecated">Deprecated</);
  assert.match(revenue, /<dt>Superseded by<\/dt><dd><a href="\/catalog\/metrics\/net-revenue\.md"[^>]*>net revenue<\/a>/);
  assert.match(revenue, /okf-stale"[^>]*>Stale since Jun 15, 2026</);

  // A concept with only a type is whole: no facts, no error.
  const net = await page('/catalog/metrics/net-revenue.md?raw=1');
  assert.match(net, /okf-type[^>]*>Metric</);
  assert.doesNotMatch(net, /class="okf-facts"/);
  // A file of the bundle that isn't a concept reads as the note it is.
  assert.doesNotMatch(await page('/catalog/README.md?raw=1'), /<section class="okf"/);
  assert.match(await page('/catalog/log.md?raw=1'), /okf-badge">Update log</);
  const index = await page('/catalog/index.md?raw=1');
  assert.match(index, /okf-badge">Index</);
  assert.match(index, /Open Knowledge Format<\/a> 0\.3/);
  assert.match(index, /<dt>License<\/dt><dd>CC-BY-4\.0<\/dd>/);
});

test('a folder page shows its index.md as the listing, links its log.md, and lists only the rest', async () => {
  const root = await page('/catalog/');
  assert.match(root, /<section class="folder-index"[^>]*><p class="okf-description">Tables and metrics for Acme retail\./);
  assert.match(root, /<h2>Datasets<\/h2><ul><li><a href="\/catalog\/datasets\/sales\.md">Sales<\/a> <span class="desc">Everything the storefront writes/);
  assert.match(root, /<li><a href="\/catalog\/tables\/">Tables<\/a>/); // an entry for a subdirectory goes to its folder
  assert.match(root, /Open Knowledge Format 0\.3 · License: CC-BY-4\.0 · <a href="\/catalog\/index\.md">index\.md<\/a> · <a href="\/catalog\/log\.md">Update log<\/a>/);
  assert.match(root, /data-slug="catalog\/README\.md"/);
  assert.doesNotMatch(root, /data-slug="catalog\/(index|log)\.md"/);
  assert.match(root, /<p id="count" class="meta">1 artifact<\/p>/);

  const tables = await page('/catalog/tables/');
  assert.match(tables, /<h2>Sales tables<\/h2><ul><li><a href="\/catalog\/tables\/orders\.md">Customer Orders<\/a> <span class="desc">One row per completed/);
  assert.match(tables, /<span class="missing" title="Not written yet">Refunds<\/span>/); // listed, not written
  assert.match(tables, /<a href="\/catalog\/tables\/log\.md">Update log<\/a>/);
  assert.match(tables, /class="tag concept-type" data-concept-type="BigQuery Table" href="\/catalog\/tables\/\?concept_type=BigQuery\+Table">BigQuery Table<\/a>/); // on each card
  assert.match(tables, /<p id="count" class="meta">2 artifacts<\/p>/);
  // A folder without an index.md lists itself, as every folder does.
  assert.doesNotMatch(await page('/catalog/metrics/'), /folder-index/);
  // The explorer names a folder by its index and doesn't list the index again.
  assert.match(tables, /<a href="\/catalog\/" target="_top"><svg[^]*?<\/svg>Acme retail analytics<\/a>/);
  assert.doesNotMatch(tables, /<li><a href="\/catalog\/tables\/index\.md"/);
});

test('type is a filter: on folder pages, the home page, the API and search', async () => {
  const all = await page('/catalog/?recursive=1');
  assert.match(all, /<nav class="chips type-chips" aria-label="Types">/);
  assert.match(all, /concept_type=BigQuery\+Table&amp;recursive=1">BigQuery Table <span>2<\/span><\/a>/);
  assert.match(all, /concept_type=Metric&amp;recursive=1">Metric <span>2<\/span>/);
  for (const fragment of ['', '&fragment=1']) {
    const html = await page('/catalog/?q=orders&view=list&sort=title&recursive=1' + fragment);
    assert.match(html, /class="tag concept-type"[^>]*href="\/catalog\/\?q=orders&amp;concept_type=BigQuery\+Table&amp;view=list&amp;sort=title&amp;recursive=1"/);
  }
  const tables = await page('/catalog/?recursive=1&concept_type=BigQuery+Table');
  assert.match(tables, /<p id="count" class="meta">2 artifacts<\/p>/);
  assert.match(tables, /data-slug="catalog\/tables\/orders\.md"/);
  assert.doesNotMatch(tables, /data-slug="catalog\/metrics/);
  assert.match(await page('/?concept_type=metric'), /data-slug="catalog\/metrics\/revenue\.md"/); // whatever its case

  const listed = await json('/api/artifacts?concept_type=Metric');
  assert.deepEqual(listed.map((p) => p.slug).sort(), ['catalog/metrics/net-revenue.md', 'catalog/metrics/revenue.md']);
  assert.equal(listed[0].concept_type, 'Metric');
  assert.equal(listed[0].okf, 'concept');

  // Search: the description is what a result says when the words aren't in the text shown; type narrows it.
  const found = await json('/api/search?q=orders');
  const hit = found.results.find((r) => r.slug === 'catalog/tables/orders.md');
  assert.equal(hit.description, 'One row per completed customer order across all channels.');
  assert.equal(hit.concept_type, 'BigQuery Table');
  assert.ok(found.results.some((r) => r.concept_type === 'Metric'));
  const narrowed = await json('/api/search?q=orders&concept_type=BigQuery%20Table');
  assert.ok(narrowed.total >= 1 && narrowed.results.every((r) => r.concept_type === 'BigQuery Table'));
  assert.equal((await json('/api/search?q=storefront')).results[0].slug, 'catalog/datasets/sales.md'); // found by its description alone
});

test('hover previews carry a concept\'s type and description', async () => {
  const previews = JSON.parse((await page('/catalog/datasets/sales.md?raw=1')).match(/<script id="page-previews" type="application\/json">(.*?)<\/script>/s)[1]);
  const orders = previews['catalog/tables/orders.md'];
  assert.equal(orders.type, 'BigQuery Table');
  assert.equal(orders.description, 'One row per completed customer order across all channels.');
});

test('at the top of the server a bundle\'s root links are the server\'s own; a folder that says nothing is no bundle', async (t) => {
  const copy = join(dir, 'plain');
  cpSync(BUNDLE, copy, { recursive: true });
  writeFileSync(join(copy, 'index.md'), '# Plain notes\n\nSee [orders](tables/orders.md).\n'); // no okf_version
  t.after(() => sync(copy, { prune: true }).catch(() => {}));
  let r = await sync(copy);
  assert.equal(r.events.some((e) => e.type === 'okf'), false);
  assert.equal(store.find('tables/orders.md').okf, '');
  assert.equal(store.find('tables/orders.md').concept_type, 'BigQuery Table'); // a type is a type anywhere
  assert.ok(backlinks('tables/orders.md').includes('index.md')); // an ordinary folder's index note links like any note
  assert.ok(backlinks('tables/orders.md').includes('datasets/sales.md')); // "/tables/orders.md" from the top
  assert.match(await page('/tables/'), /data-slug="tables\/index\.md"/); // and is a card in its folder
  assert.doesNotMatch(await page('/tables/'), /folder-index/);

  // --okf says it is one: unchanged files are uploaded once more to become part of it.
  r = await sync(copy, { okf: true });
  assert.equal(r.counts.updated, 10);
  assert.equal(store.find('tables/index.md').okf, 'index');
  assert.ok(!backlinks('tables/orders.md').includes('index.md'));
  assert.equal((await sync(copy, { okf: true })).counts.unchanged, 10);
  assert.equal((await sync(copy, { dryRun: true })).counts.updated, 10);
  assert.equal(store.find('tables/index.md').okf, 'index');
  writeFileSync(join(copy, 'index.md'), '# Updated plain notes\n');
  assert.equal((await sync(copy)).counts.updated, 10);
  assert.equal(store.find('tables/index.md').okf, '');
  assert.equal(store.find('index.md').okf, '');
  assert.match(await page('/tables/'), /data-slug="tables\/index\.md"/);
  assert.doesNotMatch(await page('/tables/'), /folder-index/);
  assert.equal((await sync(copy)).counts.unchanged, 10);
});

test('sync moves change bundle roles without rewriting the version', async () => {
  const root = join(dir, 'renames');
  const chapter = join(root, 'chapter');
  mkdirSync(chapter, { recursive: true });
  writeFileSync(join(chapter, 'index.md'), '---\ntype: Table\n---\n# Inventory');
  const run = () => sync(root, { folder: 'renames', okf: true, prune: true });
  assert.equal((await run()).counts.new, 1);
  const original = store.find('renames/chapter/index.md');
  for (const [from, to, role, type] of [['index', 'inventory', 'concept', 'Table'], ['inventory', 'log', 'log', '']]) {
    renameSync(join(chapter, from + '.md'), join(chapter, to + '.md'));
    assert.equal((await run()).counts.renamed, 1);
    const page = store.find('renames/chapter/' + to + '.md');
    assert.deepEqual([page.id, page.latest_version, page.okf, page.concept_type], [original.id, 1, role, type]);
  }
  assert.equal((await run()).counts.unchanged, 1);
});
