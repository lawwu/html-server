// The guide on a running server, and the search over the docs (src/guide.js).
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';

const home = mkdtempSync(join(tmpdir(), 'html-guide-'));
process.env.HTML_SERVER_HOME = home;
const { Store } = await import('../src/store.js');
const { makeServer } = await import('../src/server.js');
const { DocsSearch, guideSections } = await import('../src/guide.js');

const store = new Store(':memory:');
const server = makeServer(store, { accessLog: () => {} });
let base;
before(async () => {
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => {
  await new Promise((r) => server.close(r));
  store.close();
  rmSync(home, { recursive: true, force: true });
});
const get = async (path) => { const r = await fetch(base + path); return [r.status, await r.text(), r.headers]; };
const pages = () => guideSections().flatMap((s) => s.pages);

test('every guide file has a page, a place in the sidebar and its Markdown', async () => {
  const files = readdirSync(new URL('../guide/', import.meta.url)).filter((f) => f.endsWith('.md'));
  assert.deepEqual(pages().map((p) => `${p.name}.md`).sort(), files.sort());
  assert.ok(!guideSections().some((s) => s.title === 'More'), 'give a new guide page its section in src/guide.js');
  const [, docs] = await get('/docs');
  for (const { url, title } of pages()) {
    const [status, html] = await get(url);
    assert.equal(status, 200, url);
    const sidebar = html.match(/<aside class="sidebar left"[\s\S]*?<\/aside>/)[0];
    assert.equal(sidebar.match(/aria-current="page"/g).length, 1, url);
    assert.match(sidebar, new RegExp(`<a href="${url}" target="_top" class="on" aria-current="page">`));
    assert.ok(docs.match(/<article[\s\S]*<\/article>/)[0].includes(`href="${url}"`), `${title} on /docs`);
    const [, md, headers] = await get(`${url}.md`);
    assert.match(headers.get('content-type'), /text\/markdown/);
    assert.ok(md.startsWith(`# ${title}\n`), url);
  }
  assert.equal((await get('/docs/guide/nothing'))[0], 404);
  assert.equal((await get('/docs/guide/nothing.md'))[0], 404);
});

test('links in the docs open: other guide pages, their headings and the server\'s own pages', async () => {
  const seen = new Map();
  const load = async (path) => { if (!seen.has(path)) seen.set(path, await get(path)); return seen.get(path); };
  for (const from of ['/docs', '/docs/mcp', '/docs/api', ...pages().map((p) => p.url)]) {
    const article = (await load(from))[1].match(/<article[\s\S]*<\/article>/)[0];
    for (const [, href] of article.matchAll(/<a [^>]*href="([^"]+)"/g)) {
      if (/^https?:/.test(href)) continue;
      const [path, id] = href.split('#');
      const [status, html] = await load(path || from);
      assert.equal(status, 200, `${from} → ${href}`);
      if (id) assert.ok(html.includes(` id="${id}"`), `${from} → ${href}`);
    }
  }
});

test('docs search answers with sections that open at their heading', async () => {
  const search = async (q, more = '') => JSON.parse((await get(`/api/docs/search?q=${encodeURIComponent(q)}${more}`))[1]);
  const first = async (q) => (await search(q)).results[0].url;
  assert.equal(await first('webhook'), '/docs/guide/operations#webhooks');
  assert.equal(await first('webhok'), '/docs/guide/operations#webhooks'); // a typo
  assert.equal(await first('single sign-on'), '/docs/guide/sso');
  assert.equal(await first('how do I back up'), '/docs/guide/operations#backups-and-updating');
  const found = await search('webhook', '&limit=2');
  assert.deepEqual([found.count, found.match], [2, 'all']);
  assert.match(found.results[0].markdown, /^## Webhooks\n/);
  assert.match(found.results[0].title_highlight, /^\[Webhooks\]$/);
  assert.equal((await search('zzzqqq webhook')).match, 'any');
  assert.equal((await search('zzzqqq')).count, 0);
  for (const bad of ['', '?q=', '?q=x&limit=0', '?q=x&limit=no']) assert.equal((await get(`/api/docs/search${bad}`))[0], 400, bad);
});

test('page search adds the docs only when asked, and counts pages alone', async () => {
  const [, plain] = await get('/api/search?q=webhook');
  assert.equal(JSON.parse(plain).docs, undefined);
  const answer = JSON.parse((await get('/api/search?q=webhook&docs=2'))[1]);
  assert.deepEqual([answer.total, answer.results.length, answer.docs.length], [0, 0, 2]);
  assert.deepEqual(Object.keys(answer.docs[0]).sort(), ['page', 'snippet', 'title', 'title_highlight', 'url']);
});

test('sections: code is not cut at its comments, -words leave out, a long one is given in passages', () => {
  const docs = new DocsSearch([{ title: 'Tools', url: '/t', md: `# Tools\n\nOpening words.\n\n## Saws\n\n\`\`\`sh\n# sharpen\nsaw\n\`\`\`\n\n## Drills\n\nA drill, not blunt. ${'filler '.repeat(1200)} sharpen` }]);
  assert.deepEqual(docs.sections.map((s) => s.url), ['/t', '/t#saws', '/t#drills']);
  assert.deepEqual(docs.search('sharpen').results.map((r) => [r.url, !!r.partial]), [['/t#saws', false], ['/t#drills', true]]);
  assert.ok(docs.search('sharpen').results[1].md.length < 6000);
  assert.deepEqual(docs.search('sharpen -drill').results.map((r) => r.url), ['/t#saws']);
});

test('a Cloudflare Worker is packed with the guide', () => {
  assert.match(readFileSync(new URL('../cloudflare/bundle-files.js', import.meta.url), 'utf8'), /INCLUDE = \[[^\]]*'guide'/);
});
