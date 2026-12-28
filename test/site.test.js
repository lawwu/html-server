// The docs site (scripts/build-site.js), built for real into a temp folder as `npm run
// site` and the Pages workflow build it, then read back: what the server drew, with
// what needs a server left out and every link relative.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { marked } from 'marked';
import { buildSite, checkLinks, linker } from '../scripts/build-site.js';
import { exampleHtml, examples } from '../src/examples.js';
import { TOOLS } from '../src/mcp.js';
import { docsMarkdown, topBar } from '../src/pages.js';
import { ROUTES } from '../src/server.js';

const SCRIPT = new URL('../scripts/build-site.js', import.meta.url).pathname;
const ROOT = new URL('..', import.meta.url).pathname;
let dir, site;
/** The guide's topics: guide/NAME.md in the repo, guide/NAME.html on the site. */
const GUIDE = readdirSync(join(ROOT, 'guide')).filter((f) => f.endsWith('.md')).map((f) => f.slice(0, -3)).sort();

/** Run the build; resolves { code, out, err }. */
function build(out) {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [SCRIPT, out]);
    let stdout = '', err = '';
    p.stdout.on('data', (d) => { stdout += d; });
    p.stderr.on('data', (d) => { err += d; });
    p.on('close', (code) => resolve({ code, out: stdout, err }));
  });
}
const read = (f) => readFileSync(join(site, f), 'utf8');
const data = (html, id) => JSON.parse(html.match(new RegExp(`<script id="${id}" type="application/json">(.*?)</script>`, 's'))[1]);

before(async () => {
  dir = mkdtempSync(join(tmpdir(), 'html-server-site-'));
  site = join(dir, 'site');
  const r = await build(site);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /^built the docs site: \d+ files/);
});
after(() => rmSync(dir, { recursive: true, force: true }));

test('the README is the home page, as a note: explorer, graph, previews, backlinks', () => {
  const home = read('index.html');
  assert.match(home, /<h1 class="article-title">HTML Server<\/h1>/);
  assert.doesNotMatch(home, /data-user-menu/); // nobody signs in to the docs site
  // The explorer: the guide's folder (its link goes home, where the README lists it), then the loose notes.
  const folder = home.match(/<ul class="tree"><li class="folder"><a href="index\.html" target="_top"><svg.*?<\/svg>guide<\/a><details><summary aria-label="Contents of guide">.*?<\/summary><ul>(.*?)<\/ul><\/details>/s);
  assert.ok(folder, 'the explorer links the guide folder to the index');
  assert.deepEqual([...folder[1].matchAll(/href="guide\/([^"]+)\.html"/g)].map((m) => m[1]).sort(), GUIDE);
  assert.match(home, /<li><a href="changelog\.html" target="_top"><svg.*?<\/svg>Changelog<\/a><\/li><li><a href="index\.html" target="_top" class="on"/);
  assert.match(home, /<a href="changelog\.html">Changelog<\/a>/); // the README's own link to the file
  assert.match(home, /<a href="https:\/\/github\.com\/lawwu\/html-server\/blob\/main\/LICENSE">/); // a repo file: GitHub shows it
  assert.equal(data(home, 'page-source'), readFileSync(join(ROOT, 'README.md'), 'utf8')); // Copy markdown copies the file
  // Hover previews are keyed by the link's address, which public/popover.js looks up.
  const previews = data(home, 'page-previews');
  assert.deepEqual(Object.keys(previews).sort(), ['changelog.html', ...GUIDE.map((f) => `guide/${f}.html`)].sort());
  assert.match(previews['changelog.html'].html, /<h2 id="unreleased">/);
  assert.deepEqual(data(home, 'site-graph').nodes.map((n) => n[2]).sort(), ['changelog.html', ...GUIDE.map((f) => `guide/${f}.html`), 'index.html'].sort());
  assert.match(read('changelog.html'), /<section class="backlinks"><h2>Backlinks<\/h2><ul>.*?<li><a href="index\.html" target="_top">HTML Server<\/a>/s);
});

test('the guide: a page per topic, each listed in the README and linked to its neighbours', () => {
  assert.ok(GUIDE.length >= 15);
  const readme = readFileSync(join(ROOT, 'README.md'), 'utf8');
  assert.ok(readme.split('\n').length < 150, 'the README is the short way in: topics go in guide/');
  for (const f of GUIDE) {
    assert.ok(readme.includes(`](guide/${f}.md)`), `the README's Documentation section doesn't list guide/${f}.md`);
    const page = read(`guide/${f}.html`);
    assert.match(page, /<h1 class="article-title">[^<]+<\/h1>/, f);
    assert.match(page, /<nav class="breadcrumbs"[^>]*>.*?<a href="\.\.\/index\.html"/s, f); // Home, and the guide's folder
    assert.ok(page.includes(`<a href="${f}.html" target="_top" class="on" aria-current="page">`), `${f}: the explorer marks where you are`);
    assert.match(page, /<details class="toc" open>.*?<a href="#[^"]+">/s, f);
    assert.equal(data(page, 'page-source'), readFileSync(join(ROOT, 'guide', `${f}.md`), 'utf8'));
  }
  // Links between topics are relative, to the page and the heading in it.
  assert.match(read('guide/teams.html'), /<a href="versions\.html#open-editing">open editing<\/a>/);
  assert.match(read('guide/teams.html'), /<section class="backlinks"><h2>Backlinks<\/h2><ul>.*?<a href="\.\.\/index\.html" target="_top">HTML Server<\/a>/s);
  assert.match(read('guide/development.html'), /<h3 id="stability">/); // what the changelog's first lines link to
  assert.match(read('changelog.html'), /<a href="guide\/development\.html#stability">Stability<\/a>/);
});

test('what needs a server is left out: search, history, comments, the graph and stats pages', () => {
  for (const f of ['index.html', 'changelog.html', 'docs.html', 'gallery/index.html']) {
    const html = read(f);
    const nav = html.match(/<nav class="site-nav"[^>]*>(.*?)<\/nav>/)[1];
    assert.deepEqual([...nav.matchAll(/>([^<]+)<\/a>/g)].map((m) => m[1]), ['Gallery', 'Docs', 'All', 'API', 'MCP', 'About'], f);
    for (const gone of ['class="side-search"', 'Titles only here', 'target="_top">history</a>', 'target="_top">comments</a>',
      'class="graph-expand"', '_static/gallery.js', 'id="search"']) {
      assert.ok(!html.includes(gone), `${f} has ${gone}`);
    }
  }
  assert.match(read('index.html'), /<p class="content-meta">[^<]*min read<\/p>/); // no version: the site has no history
});

test('a static export in progress keeps search available on live pages', async () => {
  const out = join(dir, 'in-process');
  const exporting = buildSite(out);
  const liveHeader = topBar('pages');
  await exporting;
  assert.ok(liveHeader.includes('class="side-search"'), 'the live page lost its search box during export');
  assert.ok(!readFileSync(join(out, 'index.html'), 'utf8').includes('class="side-search"'));
});

test('the Docs page is the server\'s, from the code: CLI usage, MCP tools, every route', () => {
  const serverMarkdown = docsMarkdown('http://127.0.0.1:8765', ROUTES, { tools: TOOLS });
  assert.equal(read('docs.md'), serverMarkdown.replace('](/docs/mcp)', '](docs/mcp.md)')
    .replace('](/docs/api)', '](docs/api.md)').replace('](/docs.md)', '](docs.md)').replace('](/)', '](index.html)')
    .replace(/\]\(\/docs\/guide\/([\w-]+)\)/g, '](guide/$1.html)'));
  const docs = read('docs.html');
  assert.match(docs, /<link rel="stylesheet" href="_static\/style\.css"><link rel="stylesheet" href="_static\/note\.css">/);
  assert.match(docs, /HTML Server v[\d.]+ · <a href="docs\.md">Markdown<\/a>/);
  assert.match(docs, /The reference on one page, as Markdown: <a href="docs\.md">/);
  assert.match(docs, /<a href="docs\/mcp\.html">Connect your agent<\/a>/);
  assert.match(docs, /<a data-id="endpoints" href="docs\/api\.html#endpoints">/); // old links still arrive
  assert.match(read('docs/mcp.html'), /<code>publish_page<\/code>/);
  assert.match(read('docs/api.html'), /<a href="mcp\.html">connect your agent<\/a>/);
  assert.match(read('docs/mcp.md'), /^# Connect your agent\n/);
  assert.match(read('_static/style.css'), /url\(fonts\/funnel-display\.woff2\)/); // fonts beside the stylesheet
  for (const f of ['funnel-display.woff2', 'funnel-sans.woff2', 'funnel-sans-italic.woff2', 'dm-mono.woff2', 'OFL-funnel.txt', 'OFL-dm-mono.txt']) {
    assert.ok(existsSync(join(site, '_static/fonts', f)), f);
  }
  for (const f of ['favicon.svg', 'library.css', 'NOTICE.txt']) assert.ok(existsSync(join(site, '_static', f)), f);
});

test('exported Markdown links stay under the Pages project path and point to files', () => {
  const root = new URL('https://lawwu.github.io/html-server/');
  for (const file of ['docs.md', 'docs/api.md', 'docs/mcp.md', 'about.md']) {
    const current = new URL(file, root);
    const targets = [];
    marked.walkTokens(marked.lexer(read(file)), (token) => {
      if (token.type !== 'link' || /^(?:[a-z][a-z0-9+.-]*:|\/\/|#)/i.test(token.href)) return;
      const target = new URL(token.href, current);
      assert.ok(target.href.startsWith(root.href), `${file}: ${token.href} leaves the site`);
      const path = decodeURIComponent(target.pathname.slice(root.pathname.length));
      assert.ok(existsSync(join(site, path)), `${file}: ${token.href} → ${path} is missing`);
      targets.push(path);
    });
    if (file === 'docs/api.md') {
      for (const path of ['docs/api.md', 'docs.md', 'docs/mcp.md', 'index.html']) assert.ok(targets.includes(path), path);
    }
  }
});

test('Markdown export rewrites link destinations without touching examples or anchors', () => {
  const md = linker('docs/api.md', new Map([['/docs.md', 'docs.md']]), new Set()).markdown;
  const literal = '`[example](/docs.md)`\n\n```sh\n[example](/docs.md)\n```\n';
  const unchanged = '[anchor](#local) [external](https://example.com/docs.md)\n';
  assert.equal(md('[reference](/docs.md)\n\n' + literal + '\n' + unchanged),
    '[reference](../docs.md)\n\n' + literal + '\n' + unchanged);
});

test('the gallery: every example, its card, and the copy the card previews', () => {
  const gallery = read('gallery/index.html');
  const all = examples();
  assert.ok(all.length > 0);
  assert.equal(gallery.match(/<article class="card/g).length, all.length);
  assert.match(gallery, /<span class="tag">Featured<\/span>/); // a label: there's no filtered page to link to
  for (const e of all) {
    assert.ok(gallery.includes(`<a class="thumb" href="${e.slug}" tabindex="-1" aria-hidden="true"><iframe src="preview/${e.slug}"`), e.slug);
    // A file in gallery/, or a page type's example drawn by its template; the libraries it
    // loads from the server (the whiteboard's Excalidraw) are files of the site beside it.
    const raw = exampleHtml(e.slug).toString('utf8').replace(/(<script src=")\/_static\//g, '$1../../_static/');
    assert.equal(read(`gallery/preview/${e.slug}`), raw); // as ?preview=1 serves it
    assert.ok(read(`gallery/${e.slug}`).startsWith(raw.slice(0, 200)), e.slug); // the page, with its contents sidebar when it has headings
  }
  assert.match(read('gallery/anscombes-quartet-notebook.html'), /data-artifact-toc-script/);
  // The whiteboard's Excalidraw, with the fonts and chunk it loads, and no translations.
  for (const f of ['react/umd/react.production.min.js', '@excalidraw/excalidraw/dist/excalidraw.production.min.js', '@excalidraw/excalidraw/dist/excalidraw-assets/Virgil.woff2']) {
    assert.ok(existsSync(join(site, '_static/vendor', f)), f);
  }
  assert.ok(!existsSync(join(site, '_static/vendor/@excalidraw/excalidraw/dist/excalidraw-assets/locales')));
});

test('a rebuild empties the last build; a folder with other files in it is left alone', async () => {
  writeFileSync(join(site, 'stale.html'), 'from an older build');
  assert.equal((await build(site)).code, 0);
  assert.ok(!existsSync(join(site, 'stale.html')));
  assert.ok(existsSync(join(site, 'index.html')));

  const mine = join(dir, 'mine');
  mkdirSync(mine);
  writeFileSync(join(mine, 'notes.txt'), 'keep me');
  const r = await build(mine);
  assert.equal(r.code, 1);
  assert.match(r.err, /^error: .*mine has files this script didn't write/);
  assert.equal(readFileSync(join(mine, 'notes.txt'), 'utf8'), 'keep me');
});

test('the link check names every link the static site can\'t follow', () => {
  const d = join(dir, 'links');
  mkdirSync(join(d, 'sub'), { recursive: true });
  const graph = JSON.stringify({ current: 1, nodes: [[1, 'A', 'index.html'], [2, 'B', '/pages/b.md']], edges: [] });
  writeFileSync(join(d, 'index.html'), `<a href="/graph">graph</a> <a href="missing.html">x</a> <a href="#top">top</a>
<a href="https://example.com/">out</a> <img src="data:image/png;base64,AA"> <a href="sub/ok.html?v=1#a">ok</a>
<link rel="stylesheet" href="site.css"><script>const s = '<a href="/review/x">';</script>
<script id="site-graph" type="application/json">${graph}</script>`);
  writeFileSync(join(d, 'sub/ok.html'), '<a id="a" href="../index.html">home</a>');
  writeFileSync(join(d, 'site.css'), '@font-face { src: url(fonts/gone.woff2) } a { background: url("data:image/gif;base64,AA") }');
  assert.throws(() => checkLinks(d), (e) => {
    for (const missing of ['index.html: /graph', 'index.html: missing.html', 'index.html: /pages/b.md', 'site.css: fonts/gone.woff2']) assert.ok(e.message.includes(missing), e.message);
    assert.ok(!e.message.includes('sub/ok.html'), e.message);
    return true;
  });
});

test('static links use browser attribute syntax and verify target fragments', () => {
  const d = join(dir, 'parsed-links'); mkdirSync(d);
  writeFileSync(join(d, 'index.html'), `<a HREF='missing.html'>Missing</a><img src=missing.png><a href="#absent">Bad fragment</a><a href="other.html#absent">Other fragment</a>`);
  writeFileSync(join(d, 'other.html'), '<h2 id="present">Present</h2>');
  assert.throws(() => checkLinks(d), (e) => {
    for (const missing of ['missing.html', 'missing.png', '#absent', 'other.html#absent']) assert.ok(e.message.includes(missing));
    return true;
  });
  const html = linker('index.html', new Map([['/other', 'other.html']]), new Set()).markup(`<a HREF='/other#present'>Quoted</a><a href=/other#present>Unquoted</a><i id="local"></i><a href=#local>Local</a>`);
  writeFileSync(join(d, 'index.html'), html);
  assert.doesNotThrow(() => checkLinks(d));
});
