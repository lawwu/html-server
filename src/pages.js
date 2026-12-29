// Server-rendered pages: your pages at /, the example gallery at /gallery, history,
// the API docs, the review shell, and the side-by-side diff. Browser behaviour lives in public/*.js; shared styles in public/style.css.
import { AsyncLocalStorage } from 'node:async_hooks';
import { CLI_FROM_GITHUB, CLAIM_LINK_MINUTES, DEFAULT_TEAM_CREATION, MAX_BODY_BYTES, isInstruction, POPULAR_CHOICES, POPULAR_WEEKS, RECENT_KEPT, RECENT_PAGES, RELEASE_URL, REPO_URL, RESERVED_SLUGS, SEARCH_SORT, SORTS, VERSION } from './config.js';
import { fileMessage } from './comparison.js';
import { MAX_BUNDLE_FILES } from './bundle.js';
import { fileBytes, fileText } from './files.js';
import { barList, cohortChart, columnChart, heroTile, sparkline, stackedColumnChart } from './charts.js';
import { HIT, escapeHtml as esc, groupedOpcodes, markHits } from './text.js';
import { headingId, renderMarkdown } from './markdown.js';
import { graphIndex } from './graph.js';
import { isNote } from './notebook.js';
import { builtins } from './skills.js';
import { SKILLS, SKILLS_REPO, findExamples } from './examples.js';
import { guideSections } from './guide.js';
import { encodePath, pageUrl, visualPath } from './paths.js';
import { usage } from './usage.js';
import { galleryHref, galleryParams } from '../public/gallery-links.js';
import { freshnessStrip } from '../public/freshness.js';

const CATEGORY_LABELS = {
  featured: 'Featured',
  'explain-diff': 'Explain a diff',
  architecture: 'Architecture',
  'data-science': 'Data science',
  'machine-learning': 'Machine learning',
  'data-viz': 'Data visualization',
  'code-review': 'Code review',
  editor: 'Editors',
  prototype: 'Prototypes',
  'effective-html': 'Effective HTML',
  moc: 'Maps of content',
};
export const categoryLabel = (c) => CATEGORY_LABELS[c] || c.replace(/-/g, ' ').replace(/^./, (x) => x.toUpperCase());

// The docs site on GitHub Pages (scripts/build-site.js) is drawn by these same templates,
// with no server behind it. withStaticSite leaves out what needs one: search, page
// versions, history and comments, the Artifacts and Stats sections, and the gallery's
// search, filters and layouts. The build makes the remaining links relative.
const staticRendering = new AsyncLocalStorage();
export const withStaticSite = (render) => staticRendering.run(true, render);
export const isStaticSite = () => staticRendering.getStore() === true;

/** On every page the server draws itself (never on uploaded pages): which version is running (its release notes), and the docs. */
export const footer = () => `<footer class="site-foot"><a href="${RELEASE_URL}">HTML Server v${esc(VERSION)}</a>
  · <a href="/docs">Docs</a></footer>`;

// The viewer's choices: light or dark (else the system's), and whether the sidebar is hidden.
// Each switch saves its choice in this site's storage and in a cookie; notes are sandboxed and
// can't read storage, so the server stamps the cookie's choice onto them (notePage's `theme`
// and `sidebar`). Runs in <head> so the page never flashes the other way.
export const PREFS_HEAD = `<script>try{const r=document.documentElement,t=localStorage.getItem('theme');if(t)r.dataset.theme=t;
if(localStorage.getItem('sidebar')==='hidden')r.dataset.sidebar='hidden'}catch{}</script>`;
// Sandboxed notes share the navigation links without loading sign-in or account data.
const USER_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="8.5" r="3.5"/><path d="M5 19.5c.9-3.1 3.6-4.8 7-4.8s6.1 1.7 7 4.8"/></svg>';
const readingLinks = (active) => `<li><a href="/account/recent" target="_top">History and your pages</a></li>
<li><a href="/stats" target="_top"${active === 'stats' ? ' aria-current="page"' : ''}>Stats</a></li>`;
const userMenu = ({ theme = true, active } = {}) => {
  return `<div class="user-menu" data-user-menu>
<button type="button" class="icon-btn user-menu-btn" aria-haspopup="true" aria-expanded="false" aria-controls="user-menu" aria-label="Your menu" title="Your menu">${USER_ICON}</button>
<div id="user-menu" class="user-menu-panel" hidden>
<p class="user-menu-who"><span class="sr-only" data-session-as></span><span data-session-who>Not signed in</span></p>
<ul class="user-menu-links">
${readingLinks(active)}
<li data-session hidden><a href="/?scope=shared" target="_top">Shared with me</a></li>
<li data-session hidden><a href="/?scope=review" target="_top">Needs my review</a></li>
<li data-session hidden><a href="/account/trash" target="_top">Trash</a></li>
<li data-session-account hidden><a href="/account" target="_top">Account</a></li>
${theme ? '<li><button type="button" data-theme-toggle>Switch light or dark</button></li>' : ''}
<li data-signed-out><a data-sign-in hidden>Sign in</a>
<form data-token-form hidden><label>Sign in with your token<input type="password" name="token" autocomplete="off"></label><button>Sign in</button><span class="err" role="status"></span></form></li>
<li data-session hidden><button type="button" data-sign-out>Sign out</button></li>
</ul></div></div>`;
};
// Shown once someone is signed in, and filled in the browser (public/notifications.js).
const BELL_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 9.5a6 6 0 0 1 12 0c0 5 2 6.5 2 6.5H4s2-1.5 2-6.5M10 19.5a2.2 2.2 0 0 0 4 0"/></svg>';
const notificationMenu = () => `<div class="notice-menu" data-notices hidden>
<button type="button" class="icon-btn notice-btn" aria-expanded="false" aria-controls="notice-panel" aria-label="Notifications" title="Notifications">${BELL_ICON}<span class="notice-count" aria-hidden="true" hidden></span></button>
<section id="notice-panel" class="notice-panel" aria-labelledby="notifications-title" hidden>
<div class="notice-head"><h2 id="notifications-title">Notifications</h2><button type="button" class="link-btn" data-read-all hidden>Mark all as read</button></div>
<div class="notice-filter" role="group" aria-label="Show"><button type="button" data-show="all" aria-pressed="true">All</button><button type="button" data-show="unread" aria-pressed="false">Unread</button></div>
<ul></ul>
<p class="notice-status" role="status"></p>
<button type="button" class="notice-more" hidden>Show older</button>
</section></div>`;
// The switches, and on a phone the explorer starts closed. The sidebar's button says which way it goes.
const SIDEBAR_SCRIPT = `<script>(()=>{document.querySelectorAll('[data-theme-toggle]').forEach((b)=>b.addEventListener('click',()=>{
const r=document.documentElement,dark=(r.dataset.theme||(matchMedia('(prefers-color-scheme: dark)').matches?'dark':'light'))==='dark';
r.dataset.theme=dark?'light':'dark';try{localStorage.setItem('theme',r.dataset.theme)}catch{}
try{document.cookie='theme='+r.dataset.theme+'; path=/; max-age=31536000; samesite=lax'}catch{}}));
document.querySelectorAll('[data-sidebar-toggle]').forEach((b)=>{const r=document.documentElement;
const label=()=>{const hidden=r.dataset.sidebar==='hidden';b.setAttribute('aria-expanded',String(!hidden));b.title=hidden?'Show the sidebar':'Hide the sidebar';b.setAttribute('aria-label',b.title)};
label();b.addEventListener('click',()=>{const hide=r.dataset.sidebar!=='hidden';if(hide)r.dataset.sidebar='hidden';else delete r.dataset.sidebar;label();
try{localStorage.setItem('sidebar',hide?'hidden':'shown')}catch{}
try{document.cookie='sidebar='+(hide?'hidden':'shown')+'; path=/; max-age=31536000; samesite=lax'}catch{}})});
const small=matchMedia('(max-width: 800px)');
document.querySelectorAll('details.explorer').forEach((d)=>{
  d.open=!small.matches;
  small.addEventListener('change',()=>{d.open=!small.matches});
});
const reading=document.querySelector('.reading-menu');
if(reading){
  const outside=(e)=>{if(!reading.contains(e.target))reading.open=false};
  document.addEventListener('click',outside);
  document.addEventListener('focusin',outside);
  document.addEventListener('keydown',(e)=>{if(e.key==='Escape'&&reading.open){reading.open=false;reading.querySelector('summary').focus()}});
}
// Escape puts away the Docs menu, which hover and focus open, until the pointer or focus leaves it.
const sub=document.querySelector('.site-nav .has-sub');
if(sub&&matchMedia('(min-width: 740px)').matches){
  const inside=()=>sub.contains(document.activeElement);
  document.addEventListener('keydown',(e)=>{if(e.key==='Escape'&&(sub.matches(':hover')||inside())){if(inside())sub.querySelector('a').focus();sub.dataset.closed=''}});
  sub.addEventListener('pointerleave',()=>{delete sub.dataset.closed});
  sub.addEventListener('focusout',(e)=>{if(!sub.contains(e.relatedTarget))delete sub.dataset.closed});
}
const menu=document.querySelector('[data-menu-toggle]');
if(menu){
  const nav=document.querySelector('.site-nav');
  const toggle=(open)=>{menu.setAttribute('aria-expanded',String(open));menu.setAttribute('aria-label',open?'Close menu':'Open menu')};
  menu.hidden=false;
  for(const width of [740,1061])matchMedia('(min-width: '+width+'px)').addEventListener('change',()=>toggle(false));
  menu.addEventListener('click',()=>toggle(menu.getAttribute('aria-expanded')!=='true'));
  const outside=(e)=>{if(!menu.contains(e.target)&&!nav.contains(e.target))toggle(false)};
  document.addEventListener('click',outside);
  document.addEventListener('focusin',outside);
  document.addEventListener('keydown',(e)=>{if(e.key==='Escape'&&menu.getAttribute('aria-expanded')==='true'){toggle(false);menu.focus()}});
}
})();</script>`;

// Search (⌘K) and hover previews: inlined, since a sandboxed note may not load scripts.
// Modules, so each keeps its own scope.
const inlineScript = (f) => {
  let code = fileText(`public/${f}`);
  // In a note the author can see the results. Search there stays anonymous.
  code = code.replace("import { browserSignIn } from './signin.js';", 'const browserSignIn = () => null;');
  // Only inline these trusted, dependency-free helpers in the sandbox.
  for (const [file, names] of [
    ['modal', 'trapModal'], ['repulsion', 'repel'], ['graph-paths', 'edgePath, graphBounds'], ['async-state', 'latestRequest'],
    ['graph-simulation', 'simulate, layoutData, applyPositions'],
  ]) {
    const statement = `import { ${names} } from './${file}.js';`;
    if (code.includes(statement)) {
      code = fileText(`public/${file}.js`).replace(/^export /gm, '') + '\n' + code.replace(statement, '');
    }
  }
  return `<script type="module">${code.replace(/<\/script/gi, '<\\/script')}</script>`;
};
let SCRIPTS = null;
const inlined = () => (SCRIPTS ??= { search: inlineScript('search.js'), popover: inlineScript('popover.js'), graph: inlineScript('minigraph.js'),
  copy: inlineScript('copy.js'), tables: inlineScript('tables.js') });
const tableScript = (html) => /<table\b/i.test(html) ? inlined().tables : '';

/** A page's source, carried in the page for its "copy source" button (public/copy.js). JSON, so any text survives. */
const sourceData = (text) => `<script id="page-source" type="application/json">${JSON.stringify(text).replace(/</g, '\\u003c')}</script>`;
const COPY_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15V5a2 2 0 0 1 2-2h10"/></svg>';
const copyButton = (label = 'Copy markdown') => `<button type="button" class="copy-source" data-copy-source="page-source">${COPY_ICON}<span>${label}</span></button>`;

/**
 * What "Make it my own" copies, to paste into an agent: where the page is, how its
 * publisher says it was made, and room for what to change.
 */
export function remixPrompt({ url, title, made, version, bundled }) {
  const page = new URL(url);
  page.searchParams.set('v', version);
  const raw = new URL(page);
  raw.searchParams.set('raw', '1');
  const how = [made?.model, made?.tool && `in ${made.tool}`].filter(Boolean).join(' ');
  return [
    `Make me my own version of this page: "${title}"`,
    page.href,
    '',
    bundled
      ? `This page has supporting files. Use the html-server list_bundle_files tool at version ${version} and read_bundle_file for the files you need. `
        + `Make a private copy of version ${version} with all its files (duplicate_page copies the latest version only). Use apply_bundle_changes on the copy. Leave the original as it is.`
      : `Read it first (with the html-server get_page tool and version ${version} if you have it, otherwise fetch ${raw.href}), then publish a new page of my own made from it. Leave the original as it is.`,
    ...(made?.prompt ? ['', 'It was made from this prompt:', '', made.prompt] : []),
    ...(how ? ['', `It was made with ${how}.`] : []),
    ...(made?.skills?.length ? [`Skills used: ${made.skills.join(', ')}.`] : []),
    '',
    'What I want different: ',
  ].join('\n');
}
const REMIX_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3l1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9z"/><path d="M19 15v4M17 17h4"/></svg>';
/** The "Make it my own" button with the prompt it copies (public/copy.js); nothing where there is no prompt to give. */
const HEART_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 20.5s-7.5-4.6-7.5-10.4A4.3 4.3 0 0 1 12 7.4a4.3 4.3 0 0 1 7.5 2.7c0 5.8-7.5 10.4-7.5 10.4z"/></svg>';
/**
 * The heart on a page: how many it has, and a button that gives or takes back the reader's
 * own (public/heart.js, which also fills in whether they gave one). Not on a site built as files.
 */
const heartButton = (slug, title, count) => (isStaticSite() ? '' : `<button type="button" class="heart" data-slug="${esc(slug)}" aria-pressed="false" title="Give this page a heart">${HEART_ICON}<span class="sr-only">Heart ${esc(title)}</span><span class="heart-count">${count || ''}</span></button>`);
function frameActions({ view, path, source, name, origin, bundled }, menu = false) {
  if (isStaticSite()) return '';
  const action = (attrs, label) => {
    const button = `<button type="button" ${menu ? 'role="menuitem" ' : ''}${attrs}><span>${label}</span></button>`;
    return menu ? `<li role="none">${button}</li>` : button;
  };
  const copy = view ? action(`id="copy-view" data-path="${esc(path)}" data-view="${esc(view)}"`, 'Copy this view') : '';
  const remix = bundled ? '' : action(`id="remix" data-source="${esc(source)}" data-name="${esc(name)}" data-origin="${esc(origin)}" aria-haspopup="dialog"`, 'Remix');
  return copy + remix;
}

function pageActions(page, n, view, bundled, menu) {
  const path = encodePath(page.slug);
  return frameActions({ view, bundled, name: page.slug, origin: `${page.slug} v${n}`,
    path: `/pages/${path}?v=${n}`, source: `/api/artifacts/${path}/versions/${n}` }, menu);
}

const remixButton = (text, attrs = '', held = true) => (text ? `<button type="button" class="copy-source remix" data-copy-source="remix-prompt" ${attrs}title="Copy a prompt that makes your own version of this page">${REMIX_ICON}<span>Make it my own</span></button>${held ? `<script id="remix-prompt" type="application/json">${JSON.stringify(text).replace(/</g, '\\u003c')}</script>` : ''}` : '');

/** What a publisher said of how a version was made: the facts, then the prompt. '' when they said nothing. */
function madeFacts(made) {
  if (!made) return '';
  const row = (label, value) => (value ? `<dt>${label}</dt><dd>${value}</dd>` : '');
  return `${made.prompt ? `<h3>Prompt</h3><pre class="made-prompt">${esc(made.prompt)}</pre>` : ''}
<dl class="made-facts">${row('Model', esc(made.model ?? ''))}${row('Made in', esc(made.tool ?? ''))}
${row('Skills', (made.skills ?? []).map((s) => `<span class="tag">${esc(s)}</span>`).join(' '))}
${row('Whole session', made.trace ? `<a href="${esc(pageUrl(made.trace))}">${esc(made.trace)}</a>` : '')}</dl>`;
}

/** How a version was made, as its publisher said: the model, the tool, skills, the whole session's trace, and the prompt. */
function madePanel(a, remix) {
  const made = a.made;
  const facts = madeFacts(made);
  const reviewed = a.versions?.find((v) => v.n === a.latest_version)?.verified_at != null;
  const origin = reviewed
    ? `The owner approved a maintenance proposal for v${a.latest_version}. Verification reflects the checks reported with that proposal.`
    : 'Nobody has said how this page was made.';
  return `<section class="made" id="made" aria-labelledby="made-h"><h2 id="made-h">How it was made</h2>
<p class="meta">${made ? `v${a.latest_version}, as whoever published it said. Nothing checks it.` : origin}</p>
${facts}${remix ? `<p class="page-actions">${remixButton(remix)}</p>` : ''}</section>`;
}

// From an older page, compare it with today's version. From the current
// page, compare with the previous one. Pin both ends before leaving the page.
function compareHref(page, n) {
  if (isStaticSite() || page.latest_version < 2) return '';
  const from = n < page.latest_version ? n : n - 1;
  return `href="${esc(visualPath(page.slug, from, page.latest_version))}"`;
}

const embedControl = (slug, n, title, pinned) => isStaticSite() ? '' : `<span class="embed-control"><select aria-label="Embed version"><option value="">Latest version</option><option value="${n}"${pinned ? ' selected' : ''}>Fixed at v${n}</option></select>
<button type="button" class="copy-source" data-embed="/pages/${encodePath(slug)}" data-title="${esc(title)}"><span>Copy embed</span></button></span>`;

/**
 * Every page the server draws itself, in a shared frame under a bar across the top: the
 * top bar and the sidebar on the left (from siteNav), the page in the middle, an optional
 * sidebar on the right, the footer.
 * Full-width views such as Review omit the sidebars. The welcome page has its own footer.
 */
const ICON_LINK = '<link rel="icon" href="/_static/favicon.svg" type="image/svg+xml">';
// The heading and body faces style.css uses on every page. Preloaded so they are fetched
// alongside the stylesheet, not after it, and are usually ready before the first paint: no
// swap from the fallback face that shifts the text once they arrive.
const FONT_PRELOAD = ['funnel-sans', 'funnel-display']
  .map((f) => `<link rel="preload" href="/_static/fonts/${f}.woff2" as="font" type="font/woff2" crossorigin>`).join('');
const SITE_DESCRIPTION = 'Publish, version and search HTML pages, Markdown notes and Jupyter notebooks on your own server.';
const shell = (title, body, { scripts = [], styles = [], bodyAttrs = '', frame = true, head = '', ownFooter = false } = {}) => `<!doctype html>
<html lang="en" data-type="software" data-radius="sharp" data-buttons="solid"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)}</title>${head.includes('name="description"') ? '' : `<meta name="description" content="${SITE_DESCRIPTION}">`}${ICON_LINK}${FONT_PRELOAD}${PREFS_HEAD}${['style.css', 'note.css', ...styles].map((s) => `<link rel="stylesheet" href="/_static/${s}">`).join('')}${head}</head>
<body ${bodyAttrs}>${frame ? `<div class="page">${body}${footer()}</div>` : body + (ownFooter ? '' : footer())}${SIDEBAR_SCRIPT}${(isStaticSite() ? scripts : ['session.js', 'notifications.js', 'search.js', ...scripts]).map((s) => `<script src="/_static/${s}" type="module"></script>`).join('')}</body></html>`;

const day = (t) => new Date(t * 1000).toLocaleDateString('en-CA');
const plural = (n, w) => `${n} ${w}${n === 1 ? '' : w.endsWith('ch') ? 'es' : 's'}`;

// Interface glyphs, including Lucide paths (public/NOTICE.txt).
const glyph = (paths) => `<svg class="glyph" viewBox="0 0 24 24" aria-hidden="true">${paths}</svg>`;
const ICONS = {
  file: glyph('<path d="M6 22a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h8l6 6v12a2 2 0 0 1-2 2zM14 2v6h6M8 13h8M8 17h6"/>'),
  code: glyph('<path d="m7 7-5 5 5 5M17 7l5 5-5 5M14 4l-4 16"/>'),
  book: glyph('<path d="M2 6h4m-4 4h4m-4 4h4m-4 4h4M16 2v20"/><rect x="4" y="2" width="16" height="20" rx="2"/>'),
  select: glyph('<path d="M21 10.656V19a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h12.344M9 11l3 3L22 4"/>'),
  upload: glyph('<path d="M12 3v12m5-7l-5-5l-5 5m14 7v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/>'),
  analyze: glyph('<path d="M5 20v-7m7 7V4m7 16V9" stroke-width="3"/>'),
  search: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/></svg>',
  sun: '<svg class="sun" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="4.5"/><path d="M12 2v2.5M12 19.5V22M2 12h2.5M19.5 12H22M4.9 4.9l1.8 1.8M17.3 17.3l1.8 1.8M4.9 19.1l1.8-1.8M17.3 6.7l1.8-1.8"/></svg>',
  moon: '<svg class="moon" viewBox="0 0 24 24" aria-hidden="true"><path d="M20.5 14.5A8.5 8.5 0 0 1 9.5 3.5a8.5 8.5 0 1 0 11 11z"/></svg>',
  chevron: '<svg class="chev" viewBox="0 0 24 24" aria-hidden="true"><path d="m9 6 6 6-6 6"/></svg>',
  expand: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M14 4h6v6M10 20H4v-6M20 4l-7 7M4 20l7-7"/></svg>',
  sidebar: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3.5" y="4.5" width="17" height="15" rx="2"/><path d="M9.5 4.5v15"/></svg>',
  menu: glyph('<path d="M4 6h16M4 12h16M4 18h16"/>'),
  close: glyph('<path d="m6 6 12 12M18 6 6 18"/>'),
  arrow: glyph('<path d="M5 12h14m-7-7 7 7-7 7"/>'),
  history: glyph('<path d="M3 12a9 9 0 1 0 9-9a9.75 9.75 0 0 0-6.74 2.74L3 8"/><path d="M3 3v5h5m4-1v5l4 2"/>'),
  review: glyph('<path d="M22 17a2 2 0 0 1-2 2H6.828a2 2 0 0 0-1.414.586l-2.202 2.202A.71.71 0 0 1 2 21.286V5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2z"/>'),
  sort: glyph('<path d="m3 16 4 4 4-4m-4 4V4m4 0h10M11 8h7m-7 4h4"/>'),
  tag: glyph('<path d="M12.586 2.586A2 2 0 0 0 11.172 2H4a2 2 0 0 0-2 2v7.172a2 2 0 0 0 .586 1.414l8.704 8.704a2.426 2.426 0 0 0 3.42 0l6.58-6.58a2.426 2.426 0 0 0 0-3.42z"/><circle cx="7.5" cy="7.5" r=".5" fill="currentColor"/>'),
  grid: glyph('<rect width="7" height="7" x="3" y="3" rx="1"/><rect width="7" height="7" x="14" y="3" rx="1"/><rect width="7" height="7" x="3" y="14" rx="1"/><rect width="7" height="7" x="14" y="14" rx="1"/>'),
  list: glyph('<path d="M3 5h.01M3 12h.01M3 19h.01M8 5h13M8 12h13M8 19h13"/>'),
  folder: glyph('<path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z"/>'),
};

function siteMenu(active) {
  const item = (href, label, key) => `<li><a href="${href}" target="_top"${key === active ? ' class="on" aria-current="page"' : ''}>${label}</a></li>`;
  const live = isStaticSite() ? '' : item('/', 'Artifacts', 'pages');
  // Docs opens a short menu of its pages (style.css .subnav). On one of them, Docs is marked as its section.
  const section = active?.startsWith('docs/');
  const docs = `<li class="has-sub"><a href="/docs" target="_top"${section ? ' class="on" aria-current="true"' : active === 'docs' ? ' class="on" aria-current="page"' : ''}>Docs</a>`
    + `<ul class="subnav" aria-label="Docs">${item('/docs', 'All', 'docs')}${item('/docs/api', 'API', 'docs/api')}${item('/docs/mcp', 'MCP', 'docs/mcp')}</ul></li>`;
  return `<nav class="site-nav" aria-label="Site" id="site-menu"><ul>${live}${item('/gallery', 'Gallery', 'gallery')}${docs}${item('/about', 'About', 'about')}</ul></nav>`;
}

/**
 * The bar across the top of every page the server draws: the button that hides the sidebar
 * (where there is one), the site's name, its sections, then search, the
 * light/dark switch and who's signed in. Links use target="_top" so they work from a framed
 * note too. A page without a sidebar (the review page) keeps the button's room, so the bar's
 * contents sit in the same place on every page.
 */
export function topBar(active, { sidebar = true, menu = true, listing = false, start = false } = {}) {
  const search = !isStaticSite();
  // The menu holds the theme switch. The exported site has nobody signed in, and a note is
  // sandboxed (its scripts can't sign in), so they keep the switch in the bar, and a note
  // has a links-only menu.
  const theme = isStaticSite() || !menu ? `<button type="button" class="icon-btn" data-theme-toggle aria-label="Switch light or dark">${ICONS.sun}${ICONS.moon}</button>` : '';
  const hide = sidebar ? `<button type="button" class="icon-btn sidebar-toggle" data-sidebar-toggle aria-controls="left-sidebar" aria-expanded="true"
  aria-label="Hide the sidebar" title="Hide the sidebar">${ICONS.sidebar}</button>` : '<span class="icon-btn sidebar-toggle toggle-slot" aria-hidden="true"></span>'; // its room, so the name stays put
  const find = !search ? '' : (listing
    ? `<button type="button" class="icon-btn" data-quick-search aria-label="Search all artifacts" aria-haspopup="dialog" title="Search all artifacts">${ICONS.search}</button>`
    : `<button type="button" class="side-search" data-quick-search aria-label="Search all artifacts ⌘K" aria-keyshortcuts="Meta+K Control+K" aria-haspopup="dialog">${ICONS.search}<span>Search all artifacts</span><kbd aria-hidden="true">⌘K</kbd></button>`)
    + '<noscript><form action="/" method="get" target="_top" role="search"><input type="search" name="q" placeholder="Search all artifacts" aria-label="Search all artifacts"></form></noscript>';
  const skip = '<a class="skip-link" href="#main-content">Skip to content</a>';
  return `${start ? '<header class="topbar nav"><div class="wrap nav__bar">' : '<header class="topbar">'}${skip}${hide}<a class="brand" href="${isStaticSite() ? '/' : '/?home=1'}" target="_top">HTML Server</a>
<button type="button" class="icon-btn menu-toggle" data-menu-toggle aria-expanded="false" aria-label="Open menu" aria-controls="site-menu" hidden>${ICONS.menu}${ICONS.close}</button>
${siteMenu(active)}
<div class="top-tools">${find}${theme}${isStaticSite() ? '' : menu ? notificationMenu() + userMenu({ active })
    : `<details class="user-menu reading-menu"><summary class="icon-btn user-menu-btn" aria-label="Your menu" title="Your menu">${USER_ICON}</summary>
<div class="user-menu-panel"><ul class="user-menu-links">${readingLinks(active)}</ul></div></details>`}</div>${start ? '</div>' : ''}</header>`;
}

/**
 * The top bar, then the left sidebar with your pages' explorer: the same frame on every
 * page, so moving between them shifts nothing.
 */
export function siteNav(active, { explorer = [], current = null, menu = true, listing = false } = {}) {
  const docs = active === 'docs' || active?.startsWith('docs/');
  return `${topBar(active, { menu, listing })}<aside class="sidebar left" id="left-sidebar">
${docs ? docsNav(active) : explorerNav(explorer, current)}
</aside>`;
}

/** The sidebar of the docs, in the explorer's place: their own pages, then the guide by section. */
function docsNav(active) {
  const link = (url, title) => `<li><a href="${esc(url)}" target="_top"${url === `/${active}` ? ' class="on" aria-current="page"' : ''}>${ICONS.file}${esc(title)}</a></li>`;
  return `<details class="explorer" open><summary><span>Docs</span>${ICONS.chevron}</summary><ul class="tree">
${link('/docs', 'Overview')}${link('/docs/mcp', 'Connect your agent')}${link('/docs/api', 'Use the API')}
${guideSections().map((s) => `<li class="folder"><details open><summary>${esc(s.title)}${ICONS.chevron}</summary><ul>${s.pages.map((p) => link(p.url, p.title)).join('')}</ul></details></li>`).join('')}
</ul></details><script>(()=>{const s=document.currentScript.parentElement,a=s.querySelector('[aria-current]'),d=a.getBoundingClientRect().bottom-s.getBoundingClientRect().bottom;if(d>0)s.scrollTop+=d+s.clientHeight/2})()</script>`;
}

/**
 * The explorer: folders (from where synced notes live, see `path`) above loose
 * pages, each sorted by title; the folder holding the current page starts open. A
 * folder's index note is the folder's own link.
 */
export function explorerNav(items, current) {
  const { html, slots } = explorerLayout(items);
  const here = slots.get(current);
  if (!here) return html;
  // Only these attributes differ between pages. Offsets refer to our own
  // markup, never to a search for a title or URL in user-supplied text.
  const edits = here.open.map(at => [at, ' open']);
  if (here.link != null) edits.push([here.link, ' class="on" aria-current="page"']);
  let out = '', last = 0;
  for (const [at, text] of edits.sort(([a], [b]) => a - b)) {
    out += html.slice(last, at) + text;
    last = at;
  }
  return out + html.slice(last);
}

// In long explorers, let CSS paint each decorative icon from one shared
// mask. Keep the same paths as the inline icons in short explorers.
const treeMasks = ['file', 'code', 'book'].map(name => {
  const svg = ICONS[name].replace('class="glyph"',
    'xmlns="http://www.w3.org/2000/svg" fill="none" stroke="black" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"');
  return `--tree-${name}:url(data:image/svg+xml,${encodeURIComponent(svg)})`;
}).join(';');

// Store.explorer gives each viewer a new list whenever visibility or content
// changes. Key by that exact snapshot so the derived markup has the same lifetime.
const layouts = new WeakMap();
function explorerLayout(items) {
  if (layouts.has(items)) return layouts.get(items);
  const byPath = new Map(), directories = new Set(), slots = new Map();
  const tree = () => ({ folders: new Map(), files: [], index: null });
  const root = tree();
  for (const it of items) {
    const parts = it.path ? it.path.split('/') : [it.slug];
    // Breadcrumbs only look up a legacy folder's index note.
    if (it.path && /\/index\.md$/i.test(it.path)) byPath.set(it.path.toLowerCase(), it);
    for (let i = it.slug.indexOf('/'); i >= 0; i = it.slug.indexOf('/', i + 1)) directories.add(it.slug.slice(0, i + 1));
    let node = root;
    for (const dir of parts.slice(0, -1)) {
      if (!node.folders.has(dir)) node.folders.set(dir, tree());
      node = node.folders.get(dir);
    }
    if ((!it.slug.includes('/') || it.okf === 'index') && parts.length > 1 && /^index\.(md|markdown)$/i.test(parts.at(-1))) node.index = it;
    else node.files.push(it);
  }

  // Join the markup once. Otherwise cached layouts can retain a tree
  // of many thousands of intermediate strings until a link is selected.
  const parts = [];
  let length = 0;
  function append(text) { parts.push(text); length += text.length; }
  const compact = items.length > 128;
  const masks = compact ? ` data-compact style="${treeMasks}"` : '';
  append(`<details class="explorer" open${masks}><summary><span>Explorer</span>${ICONS.chevron}</summary><ul class="tree">`);
  const fileIcon = (slug) => /\.html?$/i.test(slug) ? 'code' : /\.ipynb$/i.test(slug) ? 'book' : 'file';
  function link(it, label, icon) {
    append(`<a href="${esc(it.url)}" target="_top"`);
    const at = length;
    append(`>${icon}${esc(label)}</a>`);
    return at;
  }
  function render(node, prefix, open) {
    for (const [name, f] of [...node.folders].sort(([a], [b]) => a.localeCompare(b))) {
      const child = prefix + name + '/', title = f.index?.title || name;
      const folder = directories.has(child);
      // Folder navigation and expansion are separate keyboard targets.
      append('<li class="folder">');
      let at;
      if (folder) link({ url: `/${encodePath(prefix + name)}/` }, title, ICONS.folder);
      else if (f.index) at = link(f.index, title, ICONS.folder);
      append('<details');
      const path = [...open, length];
      if (f.index) slots.set(f.index.slug, { link: at, open: path });
      const summary = folder || f.index ? `<summary aria-label="Contents of ${esc(title)}">${ICONS.chevron}</summary>`
        : `<summary>${ICONS.folder}${esc(title)}${ICONS.chevron}</summary>`;
      append(`>${summary}<ul>`);
      render(f, child, path);
      append('</ul></details></li>');
    }
    // Let the browser skip offscreen groups of loose pages. Keep all links
    // in source order for keyboard navigation, find-in-page and local search.
    const grouped = node === root && node.files.length > 128;
    const files = node.files.sort((a, b) => a.title.localeCompare(b.title));
    for (let i = 0; i < files.length; i++) {
      const f = files[i], icon = fileIcon(f.slug);
      if (grouped && i && i % 64 === 0) append('</ul><ul class="tree">');
      append(compact && icon !== 'file' ? `<li data-icon="${icon}">` : '<li>');
      slots.set(f.slug, { link: link(f, f.title, compact ? '' : ICONS[icon]), open });
      append('</li>');
    }
  }
  render(root, '', []);
  append('</ul></details>');
  const layout = { html: parts.join(''), slots, byPath, directories };
  layouts.set(items, layout);
  return layout;
}

const PIN = '<svg class="pin" viewBox="0 0 16 16" aria-hidden="true"><path d="M9.8 1.5 14.5 6.2l-1.4.4-2.5 2.5.3 3.3-1.4 1.4-2.7-2.7-3.5 3.5-.7-.7 3.5-3.5L3.4 7.7l1.4-1.4 3.3.3 2.5-2.5z"/></svg>';

/**
 * The cards for a result set. Each card leads with a live, scaled-down preview of the
 * page (?preview=1: not counted as a view, no sidebar), loaded only when it scrolls
 * into view; the frame needs no sandbox attribute, the page itself is served with a
 * sandbox CSP header (for a preview, scripts only: PREVIEW_CSP). Tags sit as small chips
 * beside the title; a checkbox (shown in select mode) is how pages are picked for bulk
 * tagging and pinning.
 */
function galleryCards(items, link, tokenFrames, eager) {
  return items.map((i, index) => {
    const hits = i[HIT];
    const title = hits?.title ? markHits(esc(hits.title)) : esc(i.title);
    const snippet = hits?.snippet ? markHits(esc(hits.snippet)) : esc(i.description);
    const S = encodePath(i.slug);
    // A card opens an HTML page on its own, as a link from outside the site would; a note has only the site's view.
    const instruction = isInstruction(i.kind);
    const privatePage = i.visibility === 'private', local = (privatePage || i.visibility === 'team') && tokenFrames;
    const label = { skill: 'Skill', prompt: 'Prompt', document: 'Document' }[i.kind];
    const open = local ? `/review/${S}${instruction ? '/runs' : i.kind === 'document' ? '?doc=1' : i.kind === 'sheet' ? '?sheet=1' : ''}` : isStaticSite() || isNote(i.slug) ? i.url : `${i.url}?${i.example ? 'raw' : 'bar'}=1`;
    // A purged name may be published again as v1, so distinguish the page as well as its version.
    const preview = `${i.url}?preview=1${i.example ? '' : `&v=${i.latest_version}&created=${i.created_at}`}`;
    const frame = `<iframe ${local ? 'data-private-src' : 'src'}="${esc(preview)}" loading="lazy"
    ${i.example ? '' : `data-created="${esc(i.created_at)}" `}scrolling="no" title="" tabindex="-1"></iframe>`;
    const defer = index >= eager && !i.example && i.visibility === 'public';
    const tags = i.tags ?? (i.category ? [i.category] : []);
    const type = i.concept_type ? (isStaticSite() ? `<span class="tag concept-type">${esc(i.concept_type)}</span>`
      : `<a class="tag concept-type" data-concept-type="${esc(i.concept_type)}" href="${esc(link({ concept_type: i.concept_type }))}">${esc(i.concept_type)}</a>`) : '';
    const chip = (t) => (isStaticSite() ? `<span class="tag">${esc(categoryLabel(t))}</span>`
      : `<a class="tag" data-category="${esc(t)}" href="${esc(link({ category: t }))}">${esc(categoryLabel(t))}</a>`);
    const meta = i.example ? (isStaticSite() ? '' : `<a href="${esc(i.url)}?frame=1" aria-label="Remix ${esc(i.title)}">Remix</a>`) : `<div class="card-details">
    <span>${esc(i.owner)} · v${i.latest_version}${instruction && !isStaticSite() ? ` · <a href="${esc(open)}?v=${i.latest_version}">${plural(i.run_count ?? 0, 'run')}</a>` : ''} · <time>${day(i.updated_at)}</time> · <span class="view-count">${plural(i.views, 'view')}</span>${privatePage ? ` · private · <span class="card-access">${esc(i.role)}${i.needs_review ? ' · Needs review' : ''}</span>` : ''}${i.team ? ` · ${i.visibility === 'team' ? 'only ' : ''}team ${esc(i.team)}` : ''}</span>
    ${heartButton(i.slug, i.title, i.hearts)}
    <a href="/review/${S}" title="Review" aria-label="Review ${esc(i.title)}">${ICONS.review}</a>
    <a href="${local ? `/review/${S}?history=1` : `/history/${S}`}" title="History" aria-label="History of ${esc(i.title)}">${ICONS.history}</a></div>`;
    return `<article class="card${i.pinned ? ' pinned' : ''}" data-slug="${esc(i.slug)}"${instruction ? ` data-kind="${i.kind}"` : ''}${privatePage ? ` data-role="${esc(i.role)}"` : ''}>
  ${i.example || (privatePage && !i.can_edit) ? '' : `<label class="pick"><input type="checkbox" value="${esc(i.slug)}" aria-label="Select ${esc(i.title)}"></label>`}
  <a class="thumb" href="${esc(open)}" tabindex="-1" aria-hidden="true">${defer ? `<template>${frame}</template><noscript>${frame}</noscript>` : frame}</a>
  <div class="head"><h2>${i.pinned ? PIN : ''}${label ? `<span class="page-kind">${label}</span> ` : ''}<a href="${esc(open)}">${title}</a></h2>
  ${tags.length || type ? `<span class="tags">${type}${tags.slice(0, 3).map(chip).join('')}${tags.length > 3 ? `<span class="more">+${tags.length - 3}</span>` : ''}</span>` : ''}</div>
  ${snippet ? `<p class="desc">${snippet}</p>` : ''}
  <div class="meta"><span class="filename" title="${esc(i.slug)}">${esc(i.slug)}</span>${meta}</div>
</article>`;
  }).join('\n');
}

/**
 * The results area: on your pages with no search, a "Featured" section of pinned
 * pages above "All artifacts"; otherwise one list. Also what live search swaps in. One
 * grid either way, its section titles spanning it, so live search can show, hide and
 * reorder the cards without moving them (a preview moved in the document reloads).
 * `count`, the line above the cards (countLabel), travels with them for live search.
 */
export function resultsBody(items, q, { base = '/', count, pager = '', page = 1, category, kind, conceptType, team, scope, view, sort, recursive, tokenFrames } = {}) {
  const link = (over) => galleryHref(base, galleryParams({ q, category, kind, conceptType, team, scope, view, sort, recursive }, over));
  const c = count ? ` data-count="${esc(count)}"` : '';
  if (!items.length) {
    const filtered = q || category || conceptType || team;
    if (scope && !filtered && page === 1) return `<p class="empty"${c}>${scope === 'review'
      ? 'No pages need your review.' : 'No private pages have been shared with you yet.'}</p>`;
    if (base === '/' && !filtered && page === 1 && !isStaticSite()) {
      return `<div class="empty first-publish"${c}><h2>Start your page library</h2>
<p>Drop an HTML file, a Markdown note or a Jupyter notebook here. You can also publish a folder with its images and styles.</p>
<p data-publish-signin>Sign in from your menu or enter your token when you upload.</p>
<div><button type="button" data-first-upload>Upload your first page</button> <a href="/gallery">Browse gallery</a></div></div>`;
    }
    return `<p class="empty"${c}>${page > 1 ? 'Nothing on this page.' : filtered ? 'No matches.' : 'Nothing here yet.'}</p>${pager}`;
  }
  const pinned = !scope && !q && base === '/' ? items.filter((i) => i.pinned) : [];
  const eager = items.length > 12 && !isStaticSite() ? 3 : items.length;
  if (!pinned.length) return `<div class="cards"${c}>${galleryCards(items, link, tokenFrames, eager)}</div>${pager}`;
  return `<div class="cards"${c}><h2 class="section-title" data-section="featured">${PIN}Featured</h2>${galleryCards(pinned, link, tokenFrames, eager)}
<h2 class="section-title" data-section="all">All artifacts</h2>${galleryCards(items.filter((i) => !i.pinned), link, tokenFrames, eager - pinned.length)}</div>${pager}`;
}

/**
 * Previous and Next under the cards, and which page this is ("Page 2 of 7"), when there's
 * more than one. `href(n)`: the address of page n, with the search, tag and order kept.
 */
export function pagerNav(page, pages, href) {
  if (pages <= 1) return '';
  const step = (n, label, rel) => (n >= 1 && n <= pages
    ? `<a href="${esc(href(n))}" rel="${rel}">${label}</a>` : `<span class="off" aria-hidden="true">${label}</span>`);
  return `<nav class="pager" aria-label="Pagination">${step(page - 1, '← Previous', 'prev')}`
    + `<span class="where" aria-current="page">Page ${page} of ${pages}</span>${step(page + 1, 'Next →', 'next')}</nav>`;
}

export const VIEWS = ['grid', 'list'];

/** "18 artifacts · 2 featured", or "13 example pages": the line above the cards. */
function totalLabel(total, items, section) {
  if (section === 'gallery') return plural(total, 'example page');
  const featured = items.filter((i) => i.pinned).length;
  return `${plural(total, 'artifact')}${featured ? ` · ${featured} featured` : ''}`;
}

/**
 * The line above the cards: "18 artifacts · 2 featured", or searching, "3 matches". `total` and
 * `found` are counted (all the pages, all the matches); past one page of cards (PAGE_SIZE),
 * it says which page this is.
 */
export function countLabel(items, { q = '', total = items.length, found = items.length, section = 'pages', page = 1, pages = 1 } = {}) {
  const label = q ? plural(found, 'match') : totalLabel(total, items, section);
  return pages > 1 ? `${label} · page ${page} of ${pages}` : label;
}

/**
 * The Sort menu on the home page: recently updated (the default), newest, most viewed,
 * title; while searching, best match comes first and is the default. Featured pages stay
 * on top whatever the order. A plain GET form, so it works without JS (public/gallery.js
 * re-sorts in place).
 */
function sortControl({ q, category, kind, conceptType = '', view, sort, base = '/', recursive = false, team = '', scope }) {
  const current = sort || (q ? SEARCH_SORT : 'updated');
  const options = [[SEARCH_SORT, 'Best match'], ...Object.entries(SORTS)].map(([v, label]) => {
    const off = v === SEARCH_SORT && !q; // only while searching
    return `<option value="${v}"${v === current ? ' selected' : ''}${off ? ' hidden disabled' : ''}>${esc(label)}</option>`;
  }).join('');
  const keep = Object.entries({ q, category, kind, concept_type: conceptType, team, scope, recursive: recursive ? '1' : '', view: view === 'grid' ? '' : view }).filter(([, v]) => v)
    .map(([k, v]) => `<input type="hidden" name="${k}" value="${esc(v)}">`).join('');
  return `<form class="sort" method="get" action="${esc(base)}">${keep}<label>${ICONS.sort}<span class="sr-only">Sort</span><select id="sort" name="sort">${options}</select>${ICONS.chevron}</label>`
    + '<noscript><button>Go</button></noscript></form>';
}

/**
 * A folder's index.md from a knowledge bundle, as the listing it is (Store.folderFiles): its
 * description, then each section's entries with their descriptions, and where the folder's
 * history (log.md) is. Drawn from the file's text, escaped: no HTML of the note's own.
 */
function folderIndex({ index, log }) {
  if (!index && !log) return '';
  const entry = (it) => (it.text != null ? `<li class="plain">${esc(it.text)}</li>`
    : `<li>${it.href ? `<a href="${esc(it.href)}"${/^https?:/i.test(it.href) ? ' rel="noopener noreferrer"' : ''}>${esc(it.title)}</a>` : `<span class="missing" title="Not written yet">${esc(it.title)}</span>`}${it.description ? ` <span class="desc">${esc(it.description)}</span>` : ''}</li>`);
  const sections = (index?.sections ?? []).map((s) => `${s.heading ? `<h2>${esc(s.heading)}</h2>` : ''}${s.items.length ? `<ul>${s.items.map(entry).join('')}</ul>` : ''}`).join('');
  const about = index ? [index.bundle.okfVersion && `Open Knowledge Format ${esc(index.bundle.okfVersion)}`, index.bundle.license && `License: ${esc(index.bundle.license)}`,
    `<a href="${esc(index.url)}">index.md</a>`] : [];
  if (log) about.push(`<a href="${esc(log.url)}">Update log</a>`);
  return `<section class="folder-index" aria-label="Index">${index?.description ? `<p class="okf-description">${esc(index.description)}</p>` : ''}${sections}
<p class="meta">${about.filter(Boolean).join(' · ')}</p></section>`;
}

const analyzeButton = `<button type="button" id="analyze" class="select-btn" title="Explore CSV, JSON or Parquet locally">${ICONS.analyze}Analyze data</button>`;

/** What the New button offers: each kind has its start in public/new-page.js. */
const NEW_PAGES = [
  { kind: 'document', label: 'Document', about: 'Write together, with comments and suggested edits' },
  { kind: 'sheet', label: 'Sheet', about: 'A spreadsheet with formulas, edited together' },
  { kind: 'slides', label: 'Slides', about: 'A deck to edit here, present and download as PowerPoint' },
];
/** `kind`: just that one, where the library shows only its pages. */
function newButton(folder = '', kind = '') {
  if (isStaticSite()) return '';
  const kinds = NEW_PAGES.filter((n) => !kind || n.kind === kind);
  return `<button type="button" id="new-page" class="select-btn" aria-haspopup="dialog" data-folder="${esc(folder)}" data-kinds="${esc(JSON.stringify(kinds))}">${glyph('<path d="M12 5v14M5 12h14"/>')}<span>${kinds.length === 1 ? `New ${kinds[0].label.toLowerCase()}` : 'New'}</span></button>`;
}

function uploadButton(folder = '', first = false) {
  return `<button type="button" id="upload" class="select-btn"${first ? ' data-first-upload aria-label="Upload your first page"' : ''}
    data-max-bytes="${MAX_BODY_BYTES}" data-max-files="${MAX_BUNDLE_FILES}" data-reserved="${esc([...RESERVED_SLUGS].join(' '))}"${folder ? ` data-folder="${esc(folder)}"` : ''}>${ICONS.upload}Upload</button>`;
}

// Use the same isolated, uncounted previews as the library. Only the visible
// windows get a frame. A new frame on each turn keeps Back out of the rotation.
function previewStrip(kind, label, items, columns = 1) {
  if (!items.length) return '';
  const slides = items.map((item, index) => {
    const href = isNote(item.slug) ? item.url : `${item.url}?${item.example ? 'raw' : 'bar'}=1`;
    const meta = item.example ? categoryLabel(item.category) : kind === 'popular'
      ? `${plural(item.visits, 'visit')} in ${POPULAR_WEEKS} weeks` : day(item.created_at);
    return `<article class="window" data-url="${esc(item.url)}"${index >= columns ? ' hidden' : ''}>
      <div class="window-bar"><a href="${esc(href)}">${esc(item.title || item.slug)}${ICONS.arrow}</a><span>${esc(meta)}</span></div>
      <div class="window-view" aria-hidden="true" inert>${index < columns ? `<iframe src="${esc(item.url)}?preview=1" title="" loading="lazy" scrolling="no" tabindex="-1"></iframe>` : ''}</div>
    </article>`;
  });
  return `<section class="preview-strip" data-strip="${kind}" aria-labelledby="${kind}-heading">
    <div class="strip-head"><h2 id="${kind}-heading">${label}</h2>
      <div class="strip-actions" hidden>
        <span class="strip-count" aria-hidden="true"></span>
        <button type="button" data-prev aria-label="Previous preview" title="Previous preview">${ICONS.arrow}</button>
        <button type="button" data-play aria-label="Pause rotation" title="Pause rotation">
          ${glyph('<path class="pause" d="M8 5v14M16 5v14"/><path class="play" d="M7 4v16l12-8Z"/>')}
        </button>
        <button type="button" data-next aria-label="Next preview" title="Next preview">${ICONS.arrow}</button>
      </div>
    </div>
    <div class="windows" data-columns="${columns}">${slides.join('')}</div>
    <span class="sr-only" role="status"></span>
  </section>`;
}

function landingPreviews(recent, popular) {
  const latest = previewStrip('recent', 'Recently uploaded', recent);
  if (popular.length && recent.length > 1) return latest + previewStrip('popular', 'Popular pages', popular);
  // No visits yet, or just one page to show. Never put an example in a ranking.
  const examples = findExamples();
  const picks = ['kmeans-step-through', 'ab-test-readout', 'birthday-paradox-explainer', 'precision-recall-threshold',
    'gradient-descent-loss-surface', 'churn-model-v3-recap'].map((name) => examples.find((e) => e.slug === name + '.html')).filter(Boolean);
  return latest + previewStrip('gallery', 'From the gallery', picks, recent.length ? 1 : 2);
}

/** Shown on the first visit to an empty library and when the visitor chooses the logo. */
export function landingPage(recent = [], popular = []) {
  const command = 'html-server put index.html';
  const description = SITE_DESCRIPTION;
  const first = recent.length === 0;
  return shell('HTML Server', `${topBar('home', { sidebar: false, start: true })}
<main id="main-content">
  <section class="hero hero--split" data-enter aria-labelledby="first-page">
    <div class="wrap"><div class="hero-text hero__grid">
      <div class="hero__text">
        <h1 id="first-page">${first ? 'Publish your first page' : 'Publish your next page'}</h1>
        <p class="hero__lead">Drop an HTML file, Markdown note or Jupyter notebook here. Upload it again to save a new version at the same link.</p>
        <div class="btn-row">${uploadButton('', first)}${newButton()}${analyzeButton}<a href="/gallery">Browse gallery ${ICONS.arrow}</a></div>
        ${first && !isStaticSite() ? '<div class="btn-row"><a href="/?kind=prompt">Prompts</a><a href="/?kind=skill">Skills</a></div>' : ''}
        <p class="publish-hint" data-publish-signin>Sign in from your menu or enter a token when you upload.</p>
        <button type="button" class="command copy-source" title="Copy command" aria-label="Copy command" data-copy-source="page-source"><samp aria-hidden="true">$</samp><code>${command}</code>${COPY_ICON}<span aria-live="polite"></span></button>
        <noscript><p>Publish from the command line with <code>${command}</code>.</p></noscript>
        <p class="ways-in"><a href="/docs/mcp">Connect an agent</a><a href="/docs/api">Use the API</a></p>
        ${sourceData(command)}
      </div>
      <div class="hero__media"><img src="/_static/pages.svg" width="620" height="540" alt="" fetchpriority="high"></div>
    </div></div>
  </section>
  <div class="wrap landing-previews">${landingPreviews(recent, popular)}</div>
</main>${footer()}`, { frame: false, ownFooter: true, bodyAttrs: 'class="start"', styles: ['library.css'], scripts: ['start.js', 'copy.js', 'new-page.js'],
    head: `<meta name="page-type" content="software"><meta name="site-kind" content="software">
<meta name="description" content="${description}">
<meta name="theme-color" content="#ffffff" media="(prefers-color-scheme: light)">
<meta name="theme-color" content="#0f0f0f" media="(prefers-color-scheme: dark)">
<meta property="og:title" content="HTML Server"><meta property="og:description" content="${description}">
<meta property="og:image" content="/_static/pages.svg"><meta name="twitter:card" content="summary">
<script>document.documentElement.classList.add('m-enter');setTimeout(()=>document.documentElement.classList.add('m-enter-done'),700)</script>` });
}

// Also sent in the first authenticated fragment when a saved token opens a personal view.
export function galleryMenus({ categories = [], conceptTypes = [], base, ...settings }) {
  const { category, conceptType } = settings;
  const link = (over) => galleryHref(base, galleryParams(settings, over));
  const chip = (value, label, count, about = '') => `<a class="chip${value === category ? ' on' : ''}" data-category="${esc(value)}"${about ? ` title="${esc(about)}"` : ''}
    href="${esc(link({ category: value }))}"${value === category ? ' aria-current="true"' : ''}>${esc(label)}${count != null ? ` <span>${count}</span>` : ''}</a>`;
  const typeChip = (value, label, count) => `<a class="chip${value.toLowerCase() === conceptType.toLowerCase() ? ' on' : ''}" data-concept-type="${esc(value)}"
    href="${esc(link({ concept_type: value }))}"${value.toLowerCase() === conceptType.toLowerCase() ? ' aria-current="true"' : ''}>${esc(label)}${count != null ? ` <span>${count}</span>` : ''}</a>`;
  // What a note's frontmatter calls itself (`type`, as in the Open Knowledge Format), when any page here does.
  const types = conceptTypes.length || conceptType
    ? `<details class="filters types">
    <summary>${ICONS.file}<span>${esc(conceptType) || 'All types'}</span>${ICONS.chevron}</summary>
    <nav class="chips type-chips" aria-label="Types">${typeChip('', 'All')}${conceptTypes.map((t) => typeChip(t.type, t.type, t.count)).join('')}${conceptType && !conceptTypes.some((t) => t.type.toLowerCase() === conceptType.toLowerCase()) ? typeChip(conceptType, conceptType) : ''}</nav>
  </details>` : '';
  const tags = categories.length || category ? `<details class="filters">
    <summary>${ICONS.tag}<span>${category ? esc(categoryLabel(category)) : 'All tags'}</span>${ICONS.chevron}</summary>
    <nav class="chips" aria-label="Categories">${chip('', 'All')}${categories.filter((c) => c.count).map((c) => chip(c.category, categoryLabel(c.category), c.count, c.description)).join('')}</nav>
  </details>` : '';
  return tags + types;
}

function builtInSkills() {
  const skills = builtins().map(({ entry, text }) => `<details>
    <summary><code>/html-server:${esc(entry.frontmatter.name)}</code></summary>
    <pre class="run-source compact" tabindex="0">${esc(text)}</pre>
  </details>`);
  return `<section class="builtin-skills" aria-label="Built-in Claude skills">
    <strong>Built-in skills for Claude Code</strong>${skills.join('')}<a href="/docs/mcp#skills-over-mcp">MCP setup</a>
  </section>`;
}

/**
 * A browsable set of pages: your pages at / ("pages"), or the bundled examples at
 * /gallery ("gallery"). Category chips, search, sorting (your pages), grid/list and previews.
 */
export function galleryPage(items, { q = '', kind = '', category = '', categories = [], conceptType = '', conceptTypes = [], folderFiles = null, view = 'grid', section = 'pages', total = items.length,
  found = items.length, explorer = null, sort = '', base: customBase, folder = '', folders = [], recursive = false, page = 1, pages = 1, pager = '', team = '', folderTeam = null, scope, tokenFrames, signIn = false }) {
  const base = customBase || (section === 'gallery' ? '/gallery' : '/');
  if (base === '/' && !scope && !total && !explorer?.length && !q && !kind && !category && !conceptType && !team && page === 1 && !isStaticSite()) return landingPage();
  // Links keep the other settings, so the page works fully without JS.
  const settings = { q, category, kind, conceptType, team, scope, view, sort, recursive };
  const link = (over) => galleryHref(base, galleryParams(settings, over));
  const toggle = (v, label, icon) => `<a class="vt${v === view ? ' on' : ''}" data-view="${v}" href="${esc(link({ view: v, page: page > 1 ? page : '' }))}"
    aria-label="${label}" aria-current="${v === view}" title="${label}">${icon}</a>`;
  const isGallery = section === 'gallery';
  const heading = folder ? esc(folder.split('/').at(-1)) : isGallery ? 'Gallery' : kind === 'skill' ? 'Skills' : kind === 'prompt' ? 'Prompts' : kind === 'document' ? 'Documents' : kind === 'sheet' ? 'Sheets' : 'Artifacts';
  const intro = isGallery
    ? `<p class="intro">Single-file HTML examples, many made with the <a href="${SKILLS_REPO}" target="_blank" rel="noopener">effective-html</a> skills. <a href="/about">Why HTML?</a></p>`
    : '';
  const count = countLabel(items, { q, total, found, section, page, pages });
  const actions = isGallery || isStaticSite() ? '' : `<div class="library-actions">
    ${isInstruction(kind) ? `<button type="button" id="new-instruction" class="select-btn" aria-haspopup="dialog">New ${kind}</button>` : newButton(folder, NEW_PAGES.some((n) => n.kind === kind) ? kind : '')}
    <button type="button" id="select" class="select-btn" aria-pressed="false">${ICONS.select}<span>Select</span></button>${analyzeButton}${uploadButton(folder)}</div>`;
  // The pages you pinned for yourself (public/recent.js fills it): the plain home page only.
  const recent = !scope && !isStaticSite() && section === 'pages' && base === '/' && !q && !kind && !category && !conceptType && !team && page === 1;
  // Search, filters, sorting and layouts ask the server for the cards again.
  const filterLabel = folder ? 'Filter this folder' : section === 'gallery' ? 'Filter examples' : 'Filter this view';
  const filters = [team && `Team ${team}`, category && `Tag ${categoryLabel(category)}`, conceptType && `Type ${conceptType}`].filter(Boolean).join(' · ');
  const tabs = isStaticSite() || base !== '/' ? '' : `<nav class="scopes" aria-label="Artifact views">${[
    ['', 'Public artifacts', '/'], ['document', 'Documents', '/?kind=document'], ['sheet', 'Sheets', '/?kind=sheet'], ['prompt', 'Prompts', '/?kind=prompt'], ['skill', 'Skills', '/?kind=skill'],
    ['shared', 'Shared with me', '/?scope=shared'], ['review', 'Needs my review', '/?scope=review'],
  ].map(([value, label, href]) => `<a href="${href}"${value === (scope || kind) ? ' aria-current="page"' : ''}>${label}</a>`).join('')}</nav>`;
  const controls = isStaticSite() ? '' : `${tabs}
${signIn ? '<p id="scope-signin"><button type="button">Sign in</button> to see these pages.</p>' : ''}
<div class="library-tools">
  <form id="search" role="search" aria-label="${filterLabel}" data-base="${esc(base)}">${ICONS.search}<input id="q" type="search" name="q" value="${esc(q)}" placeholder="${filterLabel}" aria-label="${filterLabel}" autocomplete="off"><kbd>/</kbd>
${recursive ? '<input type="hidden" name="recursive" value="1">' : ''}
${category ? `<input type="hidden" name="category" value="${esc(category)}">` : ''}
${kind ? `<input type="hidden" name="kind" value="${esc(kind)}">` : ''}
${conceptType ? `<input type="hidden" name="concept_type" value="${esc(conceptType)}">` : ''}
${scope ? `<input type="hidden" name="scope" value="${esc(scope)}">` : ''}
${team ? `<input type="hidden" name="team" value="${esc(team)}">` : ''}
${view !== 'grid' ? `<input type="hidden" name="view" value="${esc(view)}">` : ''}
${sort ? `<input type="hidden" name="sort" value="${esc(sort)}">` : ''}</form>
  ${galleryMenus({ ...settings, categories, conceptTypes, base })}${isGallery ? '' : sortControl({ ...settings, base })}
  <div class="views" role="group" aria-label="Layout">${toggle('grid', 'Grid view', ICONS.grid)}${toggle('list', 'List view', ICONS.list)}</div>
</div>
<p id="filters" class="meta"${filters || q ? '' : ' hidden'}><span>${esc(filters)}</span> <a href="${esc(link({ q: '', team: '', category: '', concept_type: '', sort: sort === 'relevance' ? '' : sort }))}">Clear filters</a></p>`;
  return shell(`${folder || heading} · HTML Server`, `${siteNav(section, { explorer, listing: true })}<main id="main-content" class="wrap library">
${folder ? `<nav class="breadcrumbs" aria-label="Breadcrumbs">${crumbs(folder + '/_', folder.split('/').at(-1), explorer || [], true)}</nav>` : ''}
<header class="library-head"><div><h1>${heading}</h1><div role="status"><p id="count" class="meta"${signIn ? ' hidden' : ''}>${esc(count)}</p></div></div>${actions}</header>
${folder ? `${folderTeam ? `<p class="meta folder-team">The <a href="/?team=${encodeURIComponent(folderTeam.team)}">${esc(folderTeam.team)}</a> team's folder${folderTeam.folder.split('/').length < folder.split('/').length ? ` (with <a href="/${encodePath(folderTeam.folder)}/">${esc(folderTeam.folder)}</a>)` : ''}: its members add pages here${folderTeam.team_only ? ', and a new page is theirs alone to read unless set otherwise' : ''}.</p>` : ''}
${folders.length ? `<nav class="folder-list" aria-label="Subfolders">${folders.map((f) => `<a href="/${encodePath(f.path)}/">${ICONS.folder}${esc(f.name)}</a>`).join('')}</nav>` : ''}
${folderFiles ? folderIndex(folderFiles) : ''}
<p class="folder-scope"><a data-folder-depth href="${esc(link({ recursive: recursive ? '' : '1' }))}"${q ? ' hidden' : ''}>${recursive ? 'Show direct contents' : 'Include subfolders'}</a><span data-folder-search${q ? '' : ' hidden'}>Search includes subfolders</span></p>` : ''}
${intro}${controls}
${kind === 'skill' && base === '/' && !isStaticSite() ? builtInSkills() : ''}
${recent ? '<section class="recent-lists" data-recent-full="pinned" data-hide-empty data-hide-searching hidden><h2 class="section-title">Pinned by you</h2><ul></ul></section>' : ''}
<section id="results" class="${view}">${signIn ? '' : resultsBody(items, q, { base, page, pager, ...settings, count, tokenFrames })}</section>
${section === 'pages' ? `<div id="bulk" class="bulk" hidden role="region" aria-label="Selected artifacts">
  <span id="bulk-count" aria-live="polite">0 selected</span>
  <input id="bulk-tag" placeholder="tag, e.g. trips" autocomplete="off" aria-label="Tag">
  <button type="button" data-act="add">Add tag</button><button type="button" data-act="remove">Remove tag</button>
  <button type="button" data-act="pin" hidden>Feature</button><button type="button" data-act="unpin" hidden>Unfeature</button>
  <button type="button" data-act="move">Move…</button>
  <button type="button" data-act="done" class="ghost">Done</button>
  <form id="bulk-signin" class="bulk-msg" hidden><label for="bulk-token">Sign in to change artifacts<span class="sr-only"> with your token</span></label>
    <input id="bulk-token" type="password" autocomplete="off" placeholder="Paste your token" required> <button>Save</button></form>
  <p id="bulk-msg" class="bulk-msg" role="status"></p>
</div>` : ''}</main>`, { styles: isInstruction(kind) ? ['library.css', 'runs.css'] : ['library.css'], scripts: isStaticSite() ? [] : ['gallery.js', 'heart.js', 'new-page.js', ...(recent ? ['recent.js'] : [])] });
}

/**
 * /stats, in four tabs (public/stats.js shows one at a time; without scripts they follow each
 * other): what happened to the reader's own pages and their teams' (page-outcomes.js, loaded with their sign-in);
 * views and uploads over time, top pages, tags and recent changes; and API usage, for admins.
 */
export function statsPage(s, { explorer } = {}) {
  const t = s.totals;
  const kb = (n) => (n < 1024 * 1024 ? `${Math.round(n / 1024)} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`);
  const md = (d) => new Date(`${d}T12:00`).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
  const ago = (ts) => {
    const m = Math.round((Date.now() / 1000 - ts) / 60);
    return m < 1 ? 'just now' : m < 60 ? `${m} min ago` : m < 1440 ? `${Math.round(m / 60)} h ago`
      : new Date(ts * 1000).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
  };
  const change = (now, before) => (before ? Math.round(((now - before) / before) * 100) : null);
  const viewsTotal = s.views_by_day.reduce((n, d) => n + d.views, 0);
  const uploadsTotal = s.uploads_by_week.reduce((n, w) => n + w.versions, 0);
  const recent = s.recent.length ? `<ol class="timeline">${s.recent.map((r) => `<li><span class="when">${esc(ago(r.created_at))}</span>
  <a href="${esc(r.url)}">${esc(r.title)}</a><span class="meta">v${r.n} · ${esc(r.author)}${r.note ? ` · ${esc(r.note)}` : ''}</span></li>`).join('')}</ol>`
    : '<p class="empty">Nothing yet.</p>';
  const minor = [[t.tags, 'tags'], [t.comments, 'comments'], [t.authors, t.authors === 1 ? 'author' : 'authors'], [kb(t.bytes), 'of pages']];
  return shell('Stats · HTML Server', `${siteNav('stats', { explorer })}<main id="main-content" class="wrap stats">
<header class="stats-head"><h1>Stats</h1></header>
<nav class="scopes stats-tabs" aria-label="Statistics"><a href="#your-pages">Your pages</a><a href="#your-teams">Your teams</a><a href="#site">Whole site</a><a href="#usage">Usage &amp; retention <span class="badge">Admins</span></a></nav>

<section id="your-pages" data-tab aria-labelledby="your-pages-title">
<h2 class="section-label" id="your-pages-title">Your pages</h2>
<div id="outcomes-body"><p class="meta" data-msg role="status">Sign in to see whether people open your pages, come back and comment.</p>
<p data-signin hidden><button type="button">Sign in</button></p></div>
</section>

<section id="your-teams" data-tab aria-labelledby="your-teams-title">
<h2 class="section-label" id="your-teams-title">Your teams</h2>
<div id="teams-body"><p class="meta" data-msg role="status">Sign in to see what happened to your teams’ pages.</p>
<p data-signin hidden><button type="button">Sign in</button></p></div>
</section>

<section id="site" data-tab aria-labelledby="site-title">
<h2 class="section-label" id="site-title">Whole site</h2>
<p class="lede">Across the ${plural(t.pages, 'page')} you can see${t.featured ? `, ${t.featured} featured` : ''}. Views leave out previews, bots and command-line tools.</p>
<section class="hero" aria-label="Headline numbers">
${heroTile(t.views_recent, 'Views, last 30 days', { delta: change(t.views_recent, t.views_previous),
    spark: sparkline(s.views_by_day.map((d) => d.views), { label: 'Views per day, last 30 days' }) })}
${heroTile(t.pages, 'Pages', { sub: t.featured ? `${t.featured} featured` : 'none featured yet' })}
${heroTile(t.versions, 'Versions', { sub: `${(t.versions / Math.max(t.pages, 1)).toFixed(1)} per page` })}
${heroTile(t.visitor_days_recent, 'Visitor-days, 30 days', { sub: `${fmtNum(t.views)} ${t.views === 1 ? 'view' : 'views'} all time` })}
</section>
<ul class="minor" aria-label="More counts">${minor.map(([v, l]) => `<li><b>${typeof v === 'number' ? fmtNum(v) : esc(v)}</b> ${esc(l)}</li>`).join('')}</ul>

<h3 class="section-label">Activity</h3>
<div class="charts two-one">
${columnChart(s.views_by_day.map((d) => ({ label: d.day, short: md(d.day), value: d.views, tip: `${md(d.day)}: ${d.views} view${d.views === 1 ? '' : 's'}` })),
    { title: 'Views per day', unit: 'views', headline: `${fmtNum(viewsTotal)} in 30 days`, caption: 'Views per day, last 30 days' })}
${columnChart(s.uploads_by_week.map((w) => ({ label: `Week of ${w.week}`, short: md(w.week), value: w.versions,
    tip: `Week of ${md(w.week)}: ${w.versions} version${w.versions === 1 ? '' : 's'} uploaded` })),
    { title: 'Uploads per week', unit: 'versions', headline: `${fmtNum(uploadsTotal)} in 12 weeks`, caption: 'Versions uploaded per week, last 12 weeks', width: 300, height: 196 })}
</div>

<h3 class="section-label">Pages</h3>
<div class="charts three">
${popularList(s.popular)}
${barList(s.most_edited.map((p) => ({ label: p.title, value: p.versions, href: p.url })), { title: 'Most edited', unit: 'versions', empty: 'No page has a second version yet.' })}
${barList(s.tags.slice(0, 10).map((x) => ({ label: categoryLabel(x.tag), value: x.count, href: `/?category=${encodeURIComponent(x.tag)}` })), { title: 'Pages per tag', unit: 'pages', empty: 'No tags yet.' })}
</div>
<figure class="chart recent"><figcaption><span>Recent uploads</span></figcaption>${recent}</figure>
</section>

<section id="usage" class="usage-slot" data-tab aria-labelledby="usage-title">
<h2 class="section-label" id="usage-title">Usage &amp; retention <span class="badge">Admins</span></h2>
<div id="usage-body"><p class="meta">Admins can see how many signed-in users return and how they use the API through MCP tools, the CLI, browsers and scripts.</p>
<form id="usage-signin" class="usage-signin" hidden><label>Admin token <input id="usage-token" type="password" autocomplete="off" placeholder="ak_…"></label>
<button>Show usage</button> <span id="usage-msg" class="meta"></span></form></div>
</section>

<p class="meta foot-note">Data as JSON: <a href="/api/stats">/api/stats</a> · Your pages, with your token: <a href="/api/stats/pages">/api/stats/pages</a> · A team’s pages, for its members: <code>/api/stats/teams/NAME</code> · API usage, for admins: <a href="/api/stats/usage">/api/stats/usage</a>.</p>
<div id="tip" class="tip" role="tooltip" hidden></div>
</main>`, { scripts: ['stats.js'], styles: ['stats.css'] });
}

/**
 * /stats's Popular list: the pages with the most visits (each visitor once a day per page) over
 * the period picked beside its title. public/stats.js swaps in the list for another period.
 */
export function popularList({ weeks, pages }) {
  const period = (w) => (w == null ? 'All time' : w === 1 ? 'Last week' : `Last ${w} weeks`);
  const choices = [...new Set([...POPULAR_CHOICES, weeks ?? POPULAR_CHOICES[0]])].sort((a, b) => a - b);
  const picker = `<form class="period-picker" action="/stats#popular" method="get"><select name="weeks" aria-label="Period">${[...choices, null]
    .map((w) => `<option value="${w ?? 'all'}"${w === weeks ? ' selected' : ''}>${period(w)}</option>`).join('')}</select>`
    + '<noscript><button>Show</button></noscript></form>';
  const n = (count, word) => `${fmtNum(count)} ${word}${count === 1 ? '' : 's'}`;
  return barList(pages.map((p) => ({ label: p.title, value: p.visits, href: p.url, tip: `${p.title}: ${n(p.visits, 'visit')}, ${n(p.views, 'view')}` })),
    { id: 'popular', title: 'Popular', unit: 'visits', control: picker, empty: weeks == null ? 'No views yet.' : `No views in the ${period(weeks).toLowerCase()}.` });
}

const fmtNum = (n) => Number(n || 0).toLocaleString('en-US');
const USAGE_SERIES = [{ key: 'mcp', label: 'MCP' }, { key: 'cli', label: 'CLI' }, { key: 'browser', label: 'Browser' }, { key: 'http', label: 'Other HTTP' }];

/** The period Usage & retention opens with. The JSON API keeps its own default. */
export const USAGE_DAYS = 90;

/**
 * The API usage section of /stats, for admins (loaded by public/stats.js with the
 * saved token): calls by kind of client, per day, the most used MCP tools and CLI
 * commands, and the busiest routes with their errors.
 */
const USAGE_RANGES = [[30, '30 days'], [90, '90 days'], [365, '1 year'], ['all', 'All time']];

export function usageSection(u) {
  const t = u.totals;
  const range = u.days == null ? 'all time' : u.days === 365 ? 'the last year' : `the last ${u.days} days`;
  const md = (d) => new Date(`${d}T12:00`).toLocaleDateString('en-US', u.unit === 'month' ? { month: 'short', year: 'numeric' } : { month: 'short', day: 'numeric' });
  const periodName = (p) => (u.unit === 'day' ? md(p) : u.unit === 'week' ? `Week of ${md(p)}` : md(p));
  const share = (n) => (t.calls ? `${Math.round((n / t.calls) * 100)}% of calls` : '');
  const totals = u.series.map((d) => USAGE_SERIES.reduce((n, s) => n + d[s.key], 0));
  const picker = `<nav class="range-picker" aria-label="Period">${USAGE_RANGES.map(([v, label]) => {
    const on = (u.days ?? 'all') === v;
    return `<a href="?days=${v}#usage" data-days="${v}"${on ? ' class="on" aria-current="true"' : ''}>${label}</a>`;
  }).join('')}</nav>`;
  const routes = u.routes.length ? `<div class="scroll"><table class="routes-table" aria-label="Busiest routes"><thead><tr><th>Route</th><th class="num">Calls</th><th class="num">Errors</th></tr></thead>
<tbody>${u.routes.map((r) => `<tr><td><code>${esc(r.method)} ${esc(r.route)}</code></td><td class="num">${fmtNum(r.calls)}</td>`
    + `<td class="num">${r.errors ? `<span class="err-count">${fmtNum(r.errors)}</span>` : '0'}</td></tr>`).join('')}</tbody></table></div>`
    : '<p class="empty">No API calls yet.</p>';
  return `${picker}${retentionFigures(u)}
${cohortChart(u.retention.cohorts)}
<section class="hero" aria-label="API usage numbers">
${heroTile(t.calls, u.days == null ? 'API calls, all time' : `API calls, ${USAGE_RANGES.find(([v]) => v === u.days)?.[1] ?? `${u.days} days`}`,
    { sub: `${plural(t.users, 'signed-in API caller')}${u.days == null || u.days > u.retention_days ? ` in the last ${u.retention_days} days` : ''}`,
      spark: sparkline(totals, { label: `API calls per ${u.unit}` }) })}
${heroTile(t.mcp, 'MCP tool calls', { sub: share(t.mcp) })}
${heroTile(t.cli, 'CLI calls', { sub: share(t.cli) })}
${heroTile(t.calls ? `${((t.errors / t.calls) * 100).toFixed(1)}%` : '0%', 'Errors (4xx/5xx)', { sub: `${fmtNum(t.errors)} calls${t.server_errors ? `, ${fmtNum(t.server_errors)} server errors` : ''}` })}
</section>
<div class="charts">
${stackedColumnChart(u.series.map((d) => ({ date: d.period, label: periodName(d.period), short: md(d.period), values: d })), USAGE_SERIES,
    { title: `API calls per ${u.unit}, by client`, unit: 'calls', headline: `${fmtNum(t.calls)} in ${range}`, caption: `API calls per ${u.unit}, ${range}, by client` })}
</div>
<div class="charts">
${barList(u.mcp_tools.map((r) => ({ label: r.name, value: r.calls })), { title: 'Most used MCP tools', unit: 'calls', empty: 'No MCP calls yet.' })}
${barList(u.cli_commands.map((r) => ({ label: r.name, value: r.calls })), { title: 'Most used CLI commands', unit: 'calls', empty: 'No CLI calls yet.' })}
</div>
<figure class="chart"><figcaption><span>Busiest routes</span><b>errors are 4xx/5xx answers</b></figcaption>${routes}</figure>
${searchFigures(u.searches, range)}
${peopleFigure(u, range)}
<p class="meta">Every <code>/api</code> request: who called (the MCP tool or CLI command; browsers and other HTTP clients by kind), the route's pattern and the status, never query strings, request bodies or tokens. Each request's details are kept ${u.retention_days} days, then folded into daily totals that are kept for good. MCP calls that fail on your machine before reaching the server aren't counted.</p>`;
}

/** The admin's selected period includes today. Exact-day returns wait for the day to finish. */
function retentionFigures(u) {
  const { period, by_day } = u.retention;
  const percent = (rate) => rate == null ? '—' : rate.toLocaleString('en-US', { style: 'percent', maximumFractionDigits: 1 });
  const dates = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
  const firstSeen = (from, to) => from ? `First active ${dates.formatRange(new Date(from), new Date(to))}` : `First active by ${dates.format(new Date(to))}`;
  const range = u.days == null ? 'All time' : u.days === 1 ? 'Today' : `Last ${plural(u.days, 'day')}`;
  const previous = u.days === 1 ? 'yesterday' : `the previous ${plural(u.days, 'day')}`;
  const comparison = !period ? 'Choose a shorter range to compare periods.'
    : !period.previous_users ? 'No users recorded in the previous period.'
      : `${fmtNum(period.retained_users)} of ${fmtNum(period.previous_users)} from ${previous} returned`;
  const rows = by_day.map(({ day, first_seen_start, first_seen_end, eligible_users, retained_users, rate }) => {
    const tip = esc(firstSeen(first_seen_start, first_seen_end));
    return `<tr class="mark" tabindex="0" data-tip="${tip}">
<th scope="row" data-sort="${day}">Day ${day}<span class="sr-only"> · ${tip}</span></th>
<td class="return-bar">${rate == null ? '' : `<span class="bl-track"><span class="bl-bar" style="width:${(rate * 100).toFixed(1)}%"></span></span>`}</td>
<td class="num" data-sort="${eligible_users ? retained_users : ''}">${eligible_users ? `${fmtNum(retained_users)} of ${fmtNum(eligible_users)}` : 'None eligible'}</td>
<td class="num" data-sort="${rate ?? ''}"><b>${percent(rate)}</b></td></tr>`;
  }).join('');
  return `<section class="charts retention" aria-label="User retention">
<figure class="chart"><figcaption><span>Signed-in activity</span><b>${range}</b></figcaption>
<div class="hero">
${heroTile(u.totals.unique_users, 'Unique users', { sub: `of ${plural(u.users_total, 'account')}` })}
${heroTile(percent(period?.rate), 'Period retention', { sub: comparison })}
</div>
<p class="meta">Each account counts once across API calls and recorded page views. ${u.track_people
    ? 'Activity from before tracking began may be missing.'
    : `Tracking is off. New views are anonymous and API calls keep user IDs for ${u.retention_days} days.`}</p>
</figure>
<figure class="chart"><figcaption><span>Returns after first recorded activity</span></figcaption>
<table class="people-table" aria-label="Return rates by day">
<thead><tr><th scope="col" colspan="2">Return day</th><th scope="col" class="num">Returned</th><th scope="col" class="num">Rate</th></tr></thead>
<tbody>${rows}</tbody></table>
<p class="meta">Each row counts users whose exact return day fell ${u.days == null ? 'before today' : u.days === 1 ? 'yesterday' : `in the last ${plural(u.days, 'complete day')}`}.</p>
</figure></section>`;
}

/**
 * What was searched for, and what found nothing, while the deployment keeps searches
 * (`config track-searches on`); what it kept before stays on show once that is turned off.
 * A search links to itself, to see what it finds now.
 */
function searchFigures(s, range) {
  if (!s || (!s.track_searches && !s.totals.searches)) return '';
  const t = s.totals;
  const row = (r, value) => ({ label: r.query, value, href: `/?q=${encodeURIComponent(r.query)}`,
    tip: `${r.query}: searched ${fmtNum(r.searches)} time${r.searches === 1 ? '' : 's'}, ${fmtNum(r.empty)} with nothing found` });
  return `<div class="charts" id="searches">
${barList(s.top.map((r) => row(r, r.searches)), { title: 'Most searched', unit: 'searches', headline: `${fmtNum(t.searches)} in ${range}`, empty: 'No searches counted yet.' })}
${barList(s.empty.map((r) => row(r, r.empty)), { title: 'Searches that found nothing', unit: 'searches', headline: `${fmtNum(t.empty)} of ${fmtNum(t.searches)}`, empty: 'Every search found something.' })}
</div>
<p class="meta">Searches from the search box, the command line, MCP and <code>/api/search</code>, counted per day by what was searched for, never by who searched or from where. Typing in the search box counts as the search it ends on. Kept ${s.retention_days} days${s.track_searches ? '' : '; no longer being counted (<code>config track-searches on</code>)'}.</p>`;
}

/** "just now", "5 min ago", "3 h ago", else the date. */
function whenAgo(ts) {
  if (ts == null) return '—';
  const m = Math.round((Date.now() / 1000 - ts) / 60);
  return m < 1 ? 'just now' : m < 60 ? `${m} min ago` : m < 1440 ? `${Math.round(m / 60)} h ago`
    : new Date(ts * 1000).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
}
const clientMix = (p) => USAGE_SERIES.map((s) => `${fmtNum(p[s.key])} ${s.label}`).join(', ');

/**
 * The People table in the usage section: each signed-in user's API calls (split by kind of
 * client), errors, pages uploaded and viewed, and when they were last seen. A name opens their
 * activity below the table (public/stats.js loads /stats/usage/people/NAME).
 */
function peopleFigure(u, range) {
  const people = u.people;
  const max = Math.max(1, ...people.map((p) => p.calls));
  const rows = people.map((p) => `<tr>
<th scope="row" data-sort="${esc(p.name)}"><button type="button" class="person-link" data-person="${esc(p.name)}" aria-controls="person-detail">${esc(p.name)}</button>${p.admin ? ' <span class="badge">admin</span>' : ''}</th>
<td><span class="mark mix" tabindex="0" data-tip="${esc(`${p.name}: ${fmtNum(p.calls)} API calls (${clientMix(p)})`)}">`
    + `<span class="mix-track"><span class="mix-bar" style="width:${p.calls ? Math.max((p.calls / max) * 100, 2).toFixed(1) : 0}%">`
    + USAGE_SERIES.filter((s) => p[s.key]).map((s) => `<i class="sw s${USAGE_SERIES.indexOf(s) + 1}" style="flex:${p[s.key]}"></i>`).join('')
    + `</span></span><span class="mix-n">${fmtNum(p.calls)}</span></span></td>
<td class="num">${p.errors ? `<span class="err-count">${fmtNum(p.errors)}</span>` : '0'}</td>
<td class="num">${fmtNum(p.pages_uploaded)}</td><td class="num">${fmtNum(p.pages)}</td><td class="num">${fmtNum(p.views)}</td>
<td class="when" data-sort="${p.last_seen ?? ''}">${esc(whenAgo(p.last_seen))}</td></tr>`).join('');
  const table = people.length ? `<ul class="legend-row">${USAGE_SERIES.map((s, i) => `<li><i class="sw s${i + 1}"></i>${s.label}</li>`).join('')}</ul>
<div class="scroll"><table class="people-table" aria-label="People"><thead><tr><th scope="col">Person</th><th scope="col">API calls</th><th scope="col" class="num">Errors</th>
<th scope="col" class="num">Pages uploaded</th><th scope="col" class="num">Pages viewed</th><th scope="col" class="num">Views</th><th scope="col">Last seen</th></tr></thead>
<tbody>${rows}</tbody></table></div>`
    : `<p class="empty">No signed-in activity in ${esc(range)}.</p>`;
  const note = u.track_people
    ? 'Pages viewed counts views made while signed in, since <code>track-people</code> was turned on; they\'re kept as long as views are, for good. API calls show who made them: details for 90 days, then each person\'s daily totals.'
    : 'Run <code>html-server config track-people on</code> to record signed-in page views and keep daily API totals per user beyond 90 days. Previously recorded activity stays visible.';
  return `<figure class="chart people" id="people"><figcaption><span>People</span><b>${fmtNum(people.length)} of ${plural(u.users_total, 'user')} active in ${esc(range)}</b></figcaption>
${table}
<div id="person-detail" class="person-detail" hidden></div>
<p class="meta"><strong>Pages uploaded</strong> counts each page once per person in this period, even across multiple versions. ${note}</p></figure>`;
}

/** One person's activity, shown under the People table: their totals, tools and commands, and the pages they viewed. */
export function personSection(p) {
  const t = p.totals;
  const range = p.days == null ? 'all time' : p.days === 365 ? 'the last year' : `the last ${p.days} days`;
  const minor = [[t.calls, 'API calls'], ...USAGE_SERIES.map((s) => [t[s.key], s.label]), [t.errors, t.errors === 1 ? 'error' : 'errors'],
    [t.pages_uploaded, t.pages_uploaded === 1 ? 'page uploaded' : 'pages uploaded'],
    [t.pages, t.pages === 1 ? 'page viewed' : 'pages viewed'], [t.views, t.views === 1 ? 'view' : 'views']];
  const label = { mcp: 'MCP', cli: 'CLI', browser: 'Browser', http: 'HTTP' };
  const pages = p.pages.length ? `<div class="scroll"><table class="routes-table" aria-label="Pages viewed"><thead><tr><th>Page</th><th class="num">Views</th><th>Last viewed</th></tr></thead>
<tbody>${p.pages.map((r) => `<tr><td><a href="${esc(r.url)}">${esc(r.title)}</a></td><td class="num">${fmtNum(r.views)}</td><td data-sort="${r.last ?? ''}">${esc(whenAgo(r.last))}</td></tr>`).join('')}</tbody></table></div>`
    : `<p class="empty">${p.track_people ? `No pages viewed while signed in, in ${esc(range)}.` : 'Views aren\'t recorded by person: <code>html-server config track-people on</code> starts it.'}</p>`;
  const more = [p.more_pages ? `${plural(p.more_pages, 'more page')} not listed` : '',
    p.hidden.pages ? `${plural(p.hidden.views, 'view')} of ${plural(p.hidden.pages, 'page')} you can't see (someone else's private pages, or the trash), not named` : '']
    .filter(Boolean);
  return `<div class="person-head"><h3>${esc(p.name)}${p.admin ? ' <span class="badge">admin</span>' : ''}</h3>
<span class="meta">${esc(range)} · last seen ${esc(whenAgo(t.last_seen))}</span>
<button type="button" class="person-close" aria-label="Close ${esc(p.name)}'s activity">Close</button></div>
<ul class="minor" aria-label="${esc(p.name)}'s totals">${minor.map(([v, l]) => `<li><b>${fmtNum(v)}</b> ${esc(l)}</li>`).join('')}</ul>
<div class="charts two-one">
<figure class="chart"><figcaption><span>Pages viewed</span></figcaption>${pages}${more.length ? `<p class="meta">${esc(more.join('; '))}.</p>` : ''}</figure>
${barList(p.tools.map((r) => ({ label: `${label[r.client] ?? r.client} · ${r.name}`, value: r.calls })), { title: 'MCP tools and CLI commands', unit: 'calls', empty: 'None used.' })}
</div>`;
}

// Notes are served sandboxed (like every page), and a sandboxed page may not be allowed
// to load stylesheets or fonts, so the site's styles are inlined into each note, with the
// main typefaces as data: URIs (the rarer italic keeps its URL). Read once;
// responses are gzipped, which takes back most of the base64.
//
// A card's preview is the exception (`fonts: false`): a page of cards would carry the
// typefaces once per note, about 100 KB each, for a picture too small to tell them by.
// Its styles name no typefaces, so it draws in the reader's own. (Leaving them as URLs
// is no better: a sandboxed frame shares no cache, and fetches them again on every visit.)
const INLINE_FONTS = new Set(['funnel-display.woff2', 'funnel-sans.woff2', 'dm-mono.woff2']);
const NOTE_CSS = {};
const noteCss = (fonts = true) => (NOTE_CSS[fonts] ??= ['style.css', 'note.css']
  .map((f) => fileText(`public/${f}`)).join('\n')
  .replace(/@font-face\s*\{[^}]*\}\s*/g, (rule) => (fonts ? rule : ''))
  .replace(/url\(\/_static\/fonts\/([\w.-]+)\)/g, (m, f) => (INLINE_FONTS.has(f)
    ? `url(data:font/woff2;base64,${fileBytes(`public/fonts/${f}`).toString('base64')})` : m))
  .replace(/<\/style/gi, '<\\/style'));

/**
 * A Markdown note as a page of the site, laid out like a Quartz page: the sidebar and
 * explorer on the left; breadcrumbs, title, date, reading time and tags above the note;
 * on the right a local graph, the contents and backlinks. Notes are served sandboxed
 * (like every page), and a sandboxed page may not load stylesheets, so the site's
 * styles are inlined. `chrome: false` (gallery-card previews) is just the note. Links
 * that leave the note use target="_top", so they work inside the review page's frame too.
 */
export function notePage({ slug, title, tags = [], html, backlinks = [], okf = null, updated, version, latest, freshness, shared, description, chrome = true, canEmbed = false, embedPinned = false, editable = false, showMove = false,
  explorer = [], path = '', graph = null, theme = null, sidebar = null, previews = {}, source = null, copyLabel, extra = '', inFrame = false, fonts = true, remix = '', hearts = 0 }) {
  const S = encodePath(slug);
  const day = updated ? new Date(updated * 1000).toLocaleDateString('en-US', { year: 'numeric', month: 'short', day: 'numeric' }) : '';
  const words = html.replace(/<[^>]+>/g, ' ').split(/\s+/).filter(Boolean).length;
  const top = (s) => s.replace(/<a (?![^>]*target=)/g, '<a target="_top" '); // site links break out of any frame
  const old = version < latest;
  const versions = isStaticSite() || inFrame ? '' : `
  · v${version}${old ? ` of ${latest}` : ''} · <a href="/history/${S}" target="_top">history</a> · <a href="/review/${S}?v=${version}" target="_top">comments</a>`;
  const tag = (t) => (isStaticSite() ? `<span class="tag-link">${esc(t)}</span>` : `<a class="tag-link" href="/?category=${encodeURIComponent(t)}" target="_top">${esc(t)}</a>`);
  const actions = source != null ? `<p class="page-actions">${copyButton(copyLabel)} ${isStaticSite() ? '' : `<a class="heart" href="/history/${S}" target="_top" title="Give this page a heart, on its History">${HEART_ICON}<span class="sr-only">Hearts</span><span class="heart-count">${hearts || ''}</span></a>`} ${remixButton(remix)} ${canEmbed ? embedControl(slug, version, title, embedPinned) : ''} ${isStaticSite() || inFrame ? '' : `${editable ? `<a href="/review/${S}?edit=1" target="_top">Edit</a> ` : ''}${showMove ? `<a href="/review/${S}?move=1" target="_top">Move…</a>` : ''}`}</p>` : '';
  const head = `${inFrame ? '' : `<nav class="breadcrumbs" aria-label="Breadcrumbs">${crumbs(path, title, explorer)}</nav>`}
<h1 class="article-title">${esc(title)}</h1>
<p class="content-meta">${day ? `${esc(day)}, ` : ''}${Math.max(1, Math.round(words / 200))} min read${extra ? ` · ${esc(extra)}` : ''}${versions}</p>
${inFrame ? '' : actions}
${freshnessStrip(freshness, slug, version, { historical: old, shared })}
${tags.length ? `<ul class="note-tags">${tags.map((t) => `<li>${tag(t)}</li>`).join('')}</ul>` : ''}${okf ? conceptHead(okf, { description, previews }) : ''}`;
  const toc = [...html.matchAll(/<h([23]) id="([^"]+)">([\s\S]*?)<\/h\1>/g)]
    .map(([, d, id, inner]) => `<li class="d${d}"><a href="#${esc(id)}">${inner.replace(/<[^>]+>/g, '')}</a></li>`);
  const right = `<aside class="sidebar right" aria-label="On this page">
${graph ? localGraph(graph, slug) : ''}
${toc.length > 1 ? `<details class="toc" open><summary><h2>Table of Contents</h2>${ICONS.chevron}</summary><ul>${toc.join('')}</ul></details>` : ''}
${backlinksSection(backlinks)}
</aside>`;
  const main = `<main id="main-content" class="center note">${chrome ? head : `<h1 class="article-title">${esc(title)}</h1>`}<article class="content">${html}</article>${chrome && inFrame ? actions : ''}</main>`;
  // Review already has a top bar. Keep the site's links below the note, inside
  // its sandbox, so the reader can concentrate on the version being discussed.
  const layout = !chrome ? main : inFrame
    ? `<div class="page embedded-note">${main}${right}${siteMenu(null)}</div>`
    : `<div class="page">${siteNav('pages', { explorer, current: slug, menu: false })}${main}${right}${top(footer())}</div>${SIDEBAR_SCRIPT}`;
  return `<!doctype html><html lang="en"${theme === 'dark' || theme === 'light' ? ` data-theme="${theme}"` : ''}${sidebar === 'hidden' ? ' data-sidebar="hidden"' : ''}><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)} · HTML Server</title>${description ? `<meta name="description" content="${esc(description)}">` : ''}
${ICON_LINK}${PREFS_HEAD}<style>${noteCss(fonts)}</style></head>
<body class="note-body">${layout}${chrome ? `
${previewData(previews)}${source != null ? sourceData(source) + inlined().copy : ''}${isStaticSite() ? '' : inlined().search}${inlined().popover}
${tableScript(html)}` : ''}</body></html>`;
}

const TRUST = { 'human-reviewed': 'Human-reviewed', 'machine-confirmed': 'Machine-confirmed', unverified: 'Unverified' };
const STATUS = { draft: 'Draft', deprecated: 'Deprecated' };
/** A timestamp as written in frontmatter → "Nov 5, 2026" (UTC); the text itself when it isn't one. */
const okfDay = (at, time) => (time == null ? at : new Date(time).toLocaleDateString('en-US', { year: 'numeric', month: 'short', day: 'numeric', timeZone: 'UTC' }));

/**
 * What a concept of a knowledge bundle says about itself (PageDelivery's #concept), above
 * the note: its type, status and trust as badges, its description, then the asset it
 * describes, who made and checked it, when to check it again, and its sources. Everything
 * is the frontmatter's own text, escaped; only http(s) addresses and pages here are links.
 */
function conceptHead(c, { description = '', previews = {} } = {}) {
  const a = (l, label = l.text) => (l.href
    ? `<a href="${esc(l.href)}"${l.external ? ' rel="noopener noreferrer"' : ''} target="_top">${esc(label)}</a>`
    : label === l.text ? `<code>${esc(label)}</code>` : `${esc(label)} <code>${esc(l.text)}</code>`);
  const titled = (l) => (l.href && !l.external ? previews[safeDecodePath(l.href)]?.title : null) || l.text;
  const badges = [];
  if (c.role === 'index') badges.push('<span class="okf-badge">Index</span>');
  if (c.role === 'log') badges.push('<span class="okf-badge">Update log</span>');
  if (c.type) badges.push(isStaticSite() ? `<span class="okf-badge okf-type">${esc(c.type)}</span>` : `<a class="okf-badge okf-type" href="${esc(c.typeUrl)}" target="_top" title="Every ${esc(c.type)}">${esc(c.type)}</a>`);
  if (c.status) badges.push(`<span class="okf-badge okf-status okf-${STATUS[c.status.toLowerCase()] ? c.status.toLowerCase() : 'other'}">${esc(STATUS[c.status.toLowerCase()] ?? `Status: ${c.status}`)}</span>`);
  if (c.type) badges.push(`<span class="okf-badge okf-trust okf-${c.tier}" title="${esc(c.tier === 'unverified' ? 'Nobody has confirmed this since it last changed' : c.tier === 'human-reviewed' ? 'A person confirmed this after it last changed' : 'A process confirmed this after it last changed; no person has')}">${TRUST[c.tier]}</span>`);
  if (c.stale === 'stale') badges.push(`<span class="okf-badge okf-stale" title="Past its review date: check it again before relying on it">Stale since ${esc(okfDay(c.staleAfter, Date.parse(c.staleAfter)))}</span>`);
  if (c.stale === 'malformed') badges.push(`<span class="okf-badge okf-stale" title="stale_after can't be read as a date, so this isn't known to be fresh">Review date unreadable: ${esc(c.staleAfter)}</span>`);
  const rows = [];
  if (c.supersededBy) rows.push(['Superseded by', a(c.supersededBy, titled(c.supersededBy))]);
  if (c.resource) rows.push(['Resource', a(c.resource)]);
  if (c.runtime) rows.push(['Runtime', `${esc(c.runtime)}${c.attestable ? '' : ' (no attester: its runs can\'t be checked)'}`]);
  if (c.generated) rows.push(['Generated', `${c.generated.by ? `by ${esc(c.generated.by)}` : ''}${c.generated.at ? `${c.generated.by ? ', ' : ''}${esc(okfDay(c.generated.at, c.generated.time))}` : ''}`]);
  if (c.verified?.length) rows.push(['Verified', c.verified.map((v) => `by ${esc(v.by)}, ${esc(okfDay(v.at, v.time))}${v.current ? '' : ' <span class="okf-old">(before the last change)</span>'}`).join('<br>')]);
  if (c.stale === 'fresh') rows.push(['Review by', esc(okfDay(c.staleAfter, Date.parse(c.staleAfter)))]);
  if (c.sources?.length) rows.push(['Sources', `<ul>${c.sources.map((s) => `<li>${a(s, s.label === s.text ? titled(s) : s.label)}${[s.author && `by ${esc(s.author)}`, s.usageCount != null && `used ${fmtNum(s.usageCount)} times`, s.lastModified && `changed ${esc(okfDay(s.lastModified, Date.parse(s.lastModified) || null))}`].filter(Boolean).map((x) => ` · ${x}`).join('')}</li>`).join('')}</ul>`]);
  if (c.bundle?.okfVersion) rows.push(['Format', `<a href="https://okf.md/" rel="noopener noreferrer" target="_top">Open Knowledge Format</a> ${esc(c.bundle.okfVersion)}`]);
  if (c.bundle?.license) rows.push(['License', esc(c.bundle.license)]);
  if (c.folderUrl && !isStaticSite()) rows.push(['Lists', `<a href="${esc(c.folderUrl)}" target="_top">${esc(c.folderUrl)}</a>`]);
  if (!badges.length && !rows.length) return '';
  return `<section class="okf" aria-label="About this ${c.type ? 'concept' : 'page'}">${badges.length ? `<p class="okf-badges">${badges.join(' ')}</p>` : ''}
${description ? `<p class="okf-description">${esc(description)}</p>` : ''}
${rows.length ? `<dl class="okf-facts">${rows.map(([k, v]) => `<div><dt>${k}</dt><dd>${v}</dd></div>`).join('')}</dl>` : ''}</section>`;
}
const safeDecodePath = (href) => { try { return decodeURIComponent(href.replace(/[?#].*$/, '').replace(/^\/(?:pages\/)?/, '')); } catch { return ''; } };

const backlinksSection = (backlinks) => `<section class="backlinks"><h2>Backlinks</h2>${backlinks.length
  ? `<ul>${backlinks.map((b) => `<li><a href="${esc(b.url)}" target="_top">${esc(b.title)}</a></li>`).join('')}</ul>`
  : '<p class="none">No backlinks found</p>'}</section>`;

const previewData = (previews) => `<script id="page-previews" type="application/json">${JSON.stringify(previews).replace(/</g, '\\u003c')}</script>`;

/**
 * An HTML page in the site's frame (what a browser tab gets at /pages/<name>.html): the
 * sidebar, a title bar with the page's tags and links, then the page itself in an iframe,
 * sized to the window so its own scrolling, sticky headers and full-height layouts work.
 * Below it, its local graph and backlinks. ?raw=1 is the page alone.
 */
export function htmlFramePage({ page, n, view, bundled, freshness, pinned = false, query, canEmbed = false, data = false, room = false, saves = false, backlinks, explorer, graph, previews = {}, remix = '' }) {
  const S = encodePath(page.slug), compare = compareHref(page, n);
  const old = n !== page.latest_version;
  const day = new Date(page.updated_at * 1000).toLocaleDateString('en-US', { year: 'numeric', month: 'short', day: 'numeric' });
  return shell(`${page.title} · HTML Server`, `${siteNav('pages', { explorer, current: page.slug })}<main id="main-content" class="center framed">
<header class="frame-head"><div class="frame-title">
<nav class="breadcrumbs" aria-label="Breadcrumbs">${crumbs(page.slug, page.title, explorer)}</nav>
<h1 class="article-title">${esc(page.title)}</h1>
<p class="content-meta">${old ? '' : `${esc(day)} · `}v${n}${old ? ` of ${page.latest_version}` : ''} · ${plural(page.views ?? 0, 'view')}
  · <a href="/history/${S}">history</a>${compare ? ` · <a ${compare}>compare visually</a>` : ''} · <a href="/review/${S}?v=${n}">comments</a>
  · <a href="/pages/${S}?v=${n}&amp;raw=1">full page ↗</a></p>
<p class="content-meta" id="made-with" data-output="${esc(page.slug)}" data-version="${n}" hidden></p>
<p class="page-actions">${pageActions(page, n, view, bundled)} <button type="button" class="copy-source" data-src="/api/artifacts/${S}/versions/${n}">${COPY_ICON}<span>Copy HTML</span></button> ${heartButton(page.slug, page.title, page.hearts)} ${remixButton(remix)} ${canEmbed ? embedControl(page.slug, n, page.title, pinned) : ''} ${saves ? `<button type="button" ${savedData(page)}>Saved data</button>` : ''} ${page.visibility !== 'private' || page.role === 'owner' ? `<a href="/review/${S}?move=1">Move…</a>` : ''}</p>
</div>${page.tags.length ? `<ul class="note-tags">${page.tags.map((t) => `<li><a class="tag-link" href="/?category=${encodeURIComponent(t)}">${esc(t)}</a></li>`).join('')}</ul>` : ''}</header>
${freshnessStrip(freshness, page.slug, n, { historical: old })}
${pageIframe(page, n, query, '1', data, room, view)}
<div class="frame-foot">${graph ? localGraph(graph, page.slug) : ''}${backlinksSection(backlinks)}</div>
</main>${previewData(previews)}${inlined().popover}${inlined().copy}${FRAME_SCRIPT}`, { scripts: ['heart.js', 'page-view.js', 'run-origins.js', 'remix.js', ...(data ? ['data-bridge.js'] : []), ...(saves ? ['saved-data.js'] : [])] });
}

// The wrapper and its discussion are already bound to n. Pin the inner request
// even when the outer URL follows latest. Pass through the page's own query and hash.
function pageIframe(page, n, query, mode, data, room, view) {
  const params = new URLSearchParams(view ? undefined : query);
  for (const key of ['bar', 'frame', 'raw', 'preview', 'embed']) params.delete(key);
  params.set('v', String(n));
  params.set('embed', mode);
  const src = `/pages/${encodePath(page.slug)}?${esc(params.toString())}`;
  const iframe = `<iframe class="page-frame${mode === '1' ? ' auto' : ''}" src="${src}" title="${esc(page.title)}"${data ? ` data-keeps-data="${esc(page.slug)}"` : ''}${room ? ' data-keeps-room="1"' : ''}></iframe>`;
  // For an opted-in page the module supplies only declared state before first paint.
  if (view && !isStaticSite()) return `${iframe.replace(' src=', ' data-src=')}<noscript>${iframe}</noscript>`;
  return `<template id="page-frame-template">${iframe}</template><noscript>${iframe}</noscript>
<script>(() => {
  const template = document.getElementById('page-frame-template');
  const frame = template.content.firstElementChild;
  if (location.hash && location.hash !== '#comments') frame.setAttribute('src', frame.getAttribute('src') + location.hash);
  template.replaceWith(frame);
})()</script>`;
}

/** Opens what the page has saved, personal and shared (public/saved-data.js). */
const savedData = (page) => `aria-haspopup="dialog" data-saved-data="${esc(page.slug)}" data-title="${esc(page.title)}"`;

const BAR_ICONS = {
  edit: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 20h4L19 9l-4-4L4 16zM13 7l4 4"/></svg>',
  present: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 5h16v11H4zM12 16v4M8 20h8M10.5 8v5l4-2.5z"/></svg>',
  data: '<svg viewBox="0 0 24 24" aria-hidden="true"><ellipse cx="12" cy="6" rx="7" ry="2.8"/><path d="M5 6v12c0 1.5 3.1 2.8 7 2.8s7-1.3 7-2.8V6M5 12c0 1.5 3.1 2.8 7 2.8s7-1.3 7-2.8"/></svg>',
  info: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="8.5"/><path d="M12 11v5.5M12 7.6v.2"/></svg>',
  home: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 11 12 4l8 7v8a1 1 0 0 1-1 1h-4v-6h-6v6H5a1 1 0 0 1-1-1z"/></svg>',
  comment: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 5h14a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1h-7l-5 4v-4H5a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1z"/></svg>',
  link: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1"/></svg>',
};

/**
 * An HTML page on its own (what a browser tab gets at /pages/<name>.html from outside the
 * site): the page bar, then the page in an iframe that fills the rest of the window, so its
 * own scrolling, sticky headers and full-height layouts work. The bar's menu and comments
 * are public/page-bar.js; what the viewer may not do stays hidden until the API says they
 * may. ?raw=1 is the page with nothing of the site's; ?frame=1 puts it in the site's frame.
 */
export function barPage({ page, n, view, bundled, freshness, query = new URLSearchParams(), data = false, room = false, saves = false, remix = '', made = null, office = '' }) {
  const deck = office === 'pptx';
  const S = encodePath(page.slug);
  const old = n !== page.latest_version;
  const v = `v=${n}&amp;`, compare = compareHref(page, n);
  const item = (attrs, label) => `<li role="none"><${attrs.startsWith('href') ? 'a' : 'button type="button"'} role="menuitem" ${attrs}>${label}</${attrs.startsWith('href') ? 'a' : 'button'}></li>`;
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(page.title)}</title>${page.description ? `<meta name="description" content="${esc(page.description)}">` : ''}${ICON_LINK}${FONT_PRELOAD}${PREFS_HEAD}<link rel="stylesheet" href="/_static/style.css"><link rel="stylesheet" href="/_static/page-bar.css"></head>
<body class="bar-page" data-slug="${esc(page.slug)}" data-version="${n}" data-latest="${page.latest_version}"${made?.prompt ? ' data-made' : ''}>
<header class="page-bar">
<a class="page-bar-home" href="/" title="All artifacts" aria-label="All artifacts">${BAR_ICONS.home}</a>
<div class="page-bar-menu"><button type="button" id="page-menu-btn" aria-haspopup="menu" aria-expanded="false" aria-controls="page-menu"><span class="page-bar-title">${esc(page.title)}</span>${ICONS.chevron}</button>
<ul id="page-menu" role="menu" hidden>
<li role="none" class="meta">Edited ${esc(whenAgo(page.updated_at))} · v${n}${old ? ` of ${page.latest_version}` : ''}</li>
${item('data-act="copy"', 'Copy link')}
${pageActions(page, n, view, bundled, true)}
${item('data-act="reviewed" hidden', 'Mark reviewed')}
${item('data-act="links" hidden', 'Limited links…')}
${item(`href="/api/artifacts/${S}/versions/${n}?download=1" download`, 'Download')}
${office ? item(`data-act="${office}"`, office === 'pptx' ? 'Download PowerPoint' : 'Download Excel file') : ''}
${item(`href="/pages/${S}?${v}frame=1"`, 'Open in site')}
${item(`href="/pages/${S}?${v}raw=1"`, 'Page alone')}
<li role="separator"></li>
${saves ? item(savedData(page), 'Saved data…') : ''}
${item(`href="/history/${S}"`, 'History')}
${compare ? item(compare, 'Compare visually') : ''}
${item(`href="/history/${S}#made"`, 'How it was made')}
${remix ? `<li role="none">${remixButton(remix, 'role="menuitem" ')}</li>` : ''}
${item('data-act="mypin" hidden', 'Pin for me')}
${item('data-act="pin" hidden', 'Feature')}
${item(`href="/review/${S}?maintenance=1" data-act="maintenance" hidden`, 'Maintenance…')}
${item('data-act="move" hidden', 'Rename or move…')}
${item('data-act="duplicate" hidden', 'Duplicate…')}
<li role="separator" data-owner hidden></li>
${item('data-act="trash" class="danger" hidden', 'Move to trash')}
</ul></div>
<span class="page-bar-by">by ${esc(page.owner)}</span>
${old ? `<a class="page-bar-old" href="/pages/${S}?bar=1">v${n} of ${page.latest_version} · see current</a>` : ''}
<span class="page-bar-status" role="status"></span>
${remixButton(remix, '', false)}
${heartButton(page.slug, page.title, page.hearts)}
${made ? `<button type="button" id="page-about-btn" aria-expanded="false" aria-controls="page-about">${BAR_ICONS.info}<span>Prompt</span></button>` : ''}
${deck ? `<button type="button" id="page-edit-btn" data-act="edit" hidden>${BAR_ICONS.edit}<span>Edit</span></button><button type="button" id="page-present-btn" data-act="present">${BAR_ICONS.present}<span>Present</span></button>` : ''}
${saves ? `<button type="button" id="page-data-btn" ${savedData(page)}>${BAR_ICONS.data}<span>Saved data</span></button>` : ''}
<button type="button" id="page-comments-btn" aria-expanded="false" aria-controls="page-comments">${BAR_ICONS.comment}<span>Comments</span></button>
<button type="button" id="page-share-btn" data-act="share" aria-haspopup="dialog">${BAR_ICONS.link}<span>Share</span></button>
${notificationMenu()}${userMenu({ theme: false })}
</header>
${freshnessStrip(freshness, page.slug, n, { historical: old })}
<div id="made-with" hidden></div>
<main id="main-content" class="page-bar-body"><h1 class="sr-only">${esc(page.title)}</h1>${pageIframe(page, n, query, 'bar', data, room, view)}
${made ? `<aside id="page-about" aria-labelledby="atitle" hidden>
<p class="meta">by ${esc(page.owner)} · edited ${new Date(page.updated_at * 1000).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })}</p>
<h2 id="atitle">${esc(page.title)}</h2>
${page.description ? `<p class="about-desc">${esc(page.description)}</p>` : ''}
<p class="page-actions">${remixButton(remix, '', false)} ${heartButton(page.slug, page.title, page.hearts)}</p>
${madeFacts(made)}
<p class="meta">How v${n} was made, as whoever published it said. Nothing checks it. <a href="/history/${S}#made">History</a></p>
</aside>` : ''}
<aside id="page-comments" aria-labelledby="ctitle" hidden>
<h2 id="ctitle">Comments</h2><p id="who" class="meta"></p>
<details id="signin"><summary>Sign in to comment</summary>
<p class="meta">Paste your token (ask the admin for one). It is saved in this browser only.</p>
<input id="tok" type="password" autocomplete="off" aria-label="Token"> <p><button type="button" id="save">Save</button></p></details>
<form id="new" hidden><p id="quoting" class="quoting" hidden><span>About</span> <q id="quote-text"></q> <button type="button" id="quote-clear" aria-label="Don't quote the page">×</button></p><textarea id="body" placeholder="Comment on this version, or select words on the page first" aria-label="Comment"></textarea>
<p><button>Post</button></p></form>
<p id="err" class="err" role="status"></p>
<div id="list"></div></aside></main>
${BAR_SCRIPT}<script src="/_static/search.js" type="module"></script>${inlined().copy}<script src="/_static/session.js" type="module"></script><script src="/_static/notifications.js" type="module"></script><script src="/_static/page-bar.js" type="module"></script><script src="/_static/page-view.js" type="module"></script><script src="/_static/remix.js" type="module"></script><script src="/_static/heart.js" type="module"></script>${data ? '<script src="/_static/data-bridge.js" type="module"></script>' : ''}${saves ? '<script src="/_static/saved-data.js" type="module"></script>' : ''}</body></html>`;
}

// The bar's half of public/in-frame.js: a link the page follows opens in the tab, on the
// same terms as in the site's frame (see FRAME_SCRIPT).
const BAR_SCRIPT = `<script>addEventListener('message',(e)=>{const f=document.querySelector('.page-frame');
if(!f||e.source!==f.contentWindow||e.data?.htmlServer!=='go')return;let u;try{u=new URL(e.data.href)}catch{return}
if(/^https?:$/.test(u.protocol)&&navigator.userActivation?.isActive===true)location.assign(u.href)})</script>`;

/**
 * An example from the gallery in the site's frame, as a browser tab gets it at /gallery/<file>:
 * the sidebar (its Skills folder open, if the example is one of a skill's), a title bar, then the
 * example in an iframe. Examples have no versions, comments or links to show.
 */
// Over an effective-html example: the skill it shows, linked to the skill in its repo.
function skillLine(slug) {
  const skill = SKILLS.find((s) => s.examples.some(([f]) => f === slug));
  return skill ? `<p class="skill-line">Made with the <a href="${SKILLS_REPO}/tree/main/skills/${skill.name}" target="_blank" rel="noopener">${esc(skill.name)} ↗</a> skill from <a href="${SKILLS_REPO}" target="_blank" rel="noopener">effective-html</a>: ${esc(skill.use.charAt(0).toLowerCase() + skill.use.slice(1))}</p>` : '';
}

export function exampleFramePage(e, { explorer } = {}) {
  return shell(`${e.title} · HTML Server`, `${siteNav('gallery', { explorer })}<main id="main-content" class="center framed">
<header class="frame-head"><div class="frame-title">
<nav class="breadcrumbs" aria-label="Breadcrumbs"><a href="/gallery" target="_top">Gallery</a><span class="sep" aria-hidden="true">❯</span><span aria-current="page">${esc(e.title)}</span></nav>
<h1 class="article-title">${esc(e.title)}</h1>
<p class="content-meta">${e.description ? `${esc(e.description)} · ` : ''}<a href="/gallery/${e.slug}?raw=1">full page ↗</a></p>${skillLine(e.slug)}
<p class="page-actions">${frameActions({ view: e.view, path: e.url + '?frame=1', source: e.url + '?source=1', name: e.slug, origin: 'gallery/' + e.slug })}</p>
</div>${e.category ? `<ul class="note-tags"><li><a class="tag-link" href="/gallery?category=${encodeURIComponent(e.category)}">${esc(categoryLabel(e.category))}</a></li></ul>` : ''}</header>
<iframe class="page-frame auto" ${e.view && !isStaticSite() ? 'data-' : ''}src="/gallery/${e.slug}?embed=1" title="${esc(e.title)}"></iframe>
</main>${FRAME_SCRIPT}`, { scripts: isStaticSite() ? [] : ['page-view.js', 'remix.js'] });
}

// The frame's half of the page's scripts (public/embed-size.js, public/in-frame.js). Sizing:
// with native responsive iframes the browser sizes it; otherwise take the height the page
// reports. Either way, a page that asks for window height gets it. A link the page follows
// opens in the tab: an http(s) link, only just after the viewer clicked or pressed a key (a
// click in the page activates this window too), so the page can't send the tab anywhere by
// itself, as its sandbox wouldn't let it.
const FRAME_SCRIPT = `<script>(()=>{const native=CSS.supports('frame-sizing','content-height');
addEventListener('message',(e)=>{const f=document.querySelector('.page-frame');if(!f||e.source!==f.contentWindow)return;const d=e.data||{};
if(d.htmlServer==='go'){let u;try{u=new URL(d.href)}catch{return}
if(/^https?:$/.test(u.protocol)&&navigator.userActivation?.isActive===true)location.assign(u.href);return}
if(d.htmlServer!=='size')return;
if(d.mode==='window'){f.classList.remove('auto');f.style.height='';return}
if(!native&&f.classList.contains('auto')&&d.height>=40)f.style.height=Math.min(d.height,100000)+'px'})})()</script>`;

/** Home › folder › note, from where the note lives; a folder with an index note links to it. */
function crumbs(path, title, explorer, folderPage = false) {
  const parts = path ? path.split('/').slice(0, -1) : [];
  const isIndex = /(^|\/)index\.(md|markdown)$/i.test(path);
  const { byPath, directories } = explorerLayout(explorer);
  const out = ['<a href="/" target="_top">Home</a>'];
  parts.forEach((dir, i) => {
    if ((isIndex || folderPage) && i === parts.length - 1) return; // a folder's own index note: the folder is the page itself
    const idx = byPath.get(`${parts.slice(0, i + 1).join('/')}/index.md`.toLowerCase());
    const dirPath = parts.slice(0, i + 1).join('/');
    if (directories.has(dirPath + '/')) { out.push(`<a href="/${encodePath(dirPath)}/" target="_top">${esc(dir)}</a>`); return; }
    out.push(idx ? `<a href="${esc(idx.url)}" target="_top">${esc(idx.title)}</a>` : `<span>${esc(dir)}</span>`);
  });
  out.push(`<span aria-current="page">${esc(title)}</span>`);
  return out.join('<span class="sep" aria-hidden="true">❯</span>');
}

// A sandboxed note needs its own copy of the overlay data. Only the current
// ID changes across notes with the same visible graph.
const overlays = new WeakMap();
function graphData(index, nodes, current) {
  if (!overlays.has(index)) {
    const data = { nodes: nodes.map(n => [n.id, n.title, n.url]), edges: index.edges.map(e => [e.source, e.target]) };
    overlays.set(index, JSON.stringify(data).slice(1).replace(/</g, '\\u003c'));
  }
  return `{"current":${JSON.stringify(current).replace(/</g, '\\u003c')},${overlays.get(index)}`;
}

/**
 * The "Graph View" box: this page and the pages linked to or from it. Drawn here as a
 * static picture, which public/minigraph.js (inlined, with the site's graph as data)
 * turns into Quartz's live local graph, and whose expand button opens the global one.
 */
export function localGraph(data, slug) {
  const W = 280, H = 190, cx = W / 2, cy = H / 2;
  const index = graphIndex(data.nodes, data.edges);
  const me = index.bySlug.get(slug);
  if (!me) return '';
  const others = index.around(me.id, 1).filter(n => n !== me).sort((a, b) => a.title.localeCompare(b.title)).slice(0, 30);
  const pos = new Map([[me.id, [cx, cy]]]);
  // One ring, or two when crowded (alternating, so neighbours' labels don't collide).
  const two = others.length > 10;
  others.forEach((n, i) => {
    const a = (i / others.length) * Math.PI * 2 - Math.PI / 2;
    const r = two ? (i % 2 ? 78 : 50) : 62;
    pos.set(n.id, [cx + Math.cos(a) * r * 1.35, cy + Math.sin(a) * r]);
  });
  const edges = index.within(pos).map((e) => {
    const [x1, y1] = pos.get(e.source), [x2, y2] = pos.get(e.target);
    return `<line x1="${x1.toFixed(1)}" y1="${y1.toFixed(1)}" x2="${x2.toFixed(1)}" y2="${y2.toFixed(1)}"/>`;
  }).join('');
  const short = (t) => (t.length > 22 ? `${t.slice(0, 21)}…` : t);
  const node = (n) => {
    const [x, y] = pos.get(n.id);
    return `<a href="${esc(n.url)}" target="_top" class="${n === me ? 'me' : ''}"><title>${esc(n.title)}</title>
<circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="${n === me ? 5.5 : 4}"/><text x="${x.toFixed(1)}" y="${(y + 13).toFixed(1)}">${esc(short(n.title))}</text></a>`;
  };
  // The whole graph opens in an overlay over the page (public/minigraph.js draws it there).
  const expand = isStaticSite() ? '' : `<button type="button" class="graph-expand" aria-label="Open the graph of all pages" title="Open the graph of all pages">${ICONS.expand}</button>`;
  return `<section class="graph-view"><h2>Graph View</h2><div class="graph-box${two ? ' crowded' : ''}">
${expand}
<svg viewBox="0 0 ${W} ${H}" role="group" aria-label="Pages linked to or from this one"><g class="edges">${edges}</g><g class="nodes">${others.map(node).join('')}${node(me)}</g></svg>
</div></section>
<script id="site-graph" type="application/json">${graphData(index, data.nodes, me.id)}</script>${inlined().graph}`;
}

/** Every version, newest first: view it, see what it changed, or compare any two. */
export function historyPage(a, { explorer, remix = '' } = {}) {
  const S = encodePath(a.slug);
  const when = (t) => { // "2026-10-20 07:12": short, sortable, never wraps
    const d = new Date(t * 1000);
    return `${d.toLocaleDateString('en-CA')} ${d.toTimeString().slice(0, 5)}`;
  };
  const kb = (n) => (n < 1024 ? `${n} B` : `${(n / 1024).toFixed(1)} KB`);
  const rows = a.versions.slice().reverse().map((v) => `<tr>
  <td class="vn" data-sort="${v.n}"><a href="/pages/${S}?v=${v.n}">v${v.n}</a>${v.n === a.latest_version ? ' <span class="cur">current</span>' : ''}</td>
  <td class="nw" data-sort="${v.created_at}">${esc(when(v.created_at))}${v.verified_at != null ? `<div class="meta">Verified ${esc(when(v.verified_at))}</div>` : ''}</td><td class="nw">${esc(v.author)}</td><td>${esc(v.note)}${v.made?.model || v.made?.tool ? `${v.note ? ' ' : ''}<span class="meta made-with">${esc([v.made.model, v.made.tool].filter(Boolean).join(' · '))}</span>` : ''}</td><td class="num" data-sort="${v.size}">${kb(v.size)}</td>
  <td class="acts">${v.n > 1 ? `<a href="/review/${S}/changes?from=${v.n - 1}&amp;to=${v.n}&amp;back=1">changes</a>` : '<span class="meta">first</span>'}
    · <a href="/review/${S}?v=${v.n}">review</a>${isInstruction(a.kind) ? ` · <a href="${esc(a.url)}?v=${v.n}">${plural(v.run_count, 'run')}</a>` : ''}</td></tr>`).join('');
  const opts = (sel) => a.versions.slice().reverse()
    .map((v) => `<option value="${v.n}"${v.n === sel ? ' selected' : ''}>v${v.n}</option>`).join('');
  return shell(`History: ${a.title} · HTML Server`, `${siteNav(null, { explorer })}<main id="main-content" class="wrap history">
<p class="meta"><a href="/pages/${S}">${esc(a.title)}</a></p>
<h1>History</h1>
${freshnessStrip(a.freshness, a.slug, a.latest_version)}
<p class="meta">${esc(a.slug)} · ${a.versions.length} version${a.versions.length === 1 ? '' : 's'} · owned by ${esc(a.owner)}</p>
<p class="page-actions">${heartButton(a.slug, a.title, a.hearts)}</p>
${madePanel(a, remix)}
<h2>Versions</h2>
${a.versions.length > 1 ? `<form class="compare" action="/review/${S}/changes" method="get">
  From <select name="from" aria-label="From version">${opts(a.latest_version - 1)}</select>
  to <select name="to" aria-label="To version">${opts(a.latest_version)}</select>
  <input type="hidden" name="back" value="1">
  <button name="of" value="visual" formaction="/review/${S}">Compare visually</button>
  ${isNote(a.slug) ? '' : `<button name="of" value="claims" formaction="/review/${S}">Claims</button>`}
  <button name="of" value="text">Visible text</button><button name="of" value="source">Source</button></form>` : ''}
<div class="scroll"><table class="versions" aria-label="Version history"><thead><tr><th>Version</th><th>Uploaded</th><th>By</th><th>Note</th><th class="num">Size</th><th>Changes</th></tr></thead>
<tbody>${rows}</tbody></table></div>${a.moves?.length ? `<h2>Moves</h2><ul>${a.moves.map((m) => `<li>${esc(when(m.created_at))}: ${esc(m.old_path)} → ${esc(m.new_path)}</li>`).join('')}</ul>` : ''}</main>${inlined().copy}`, { scripts: isStaticSite() ? [] : ['heart.js', 'tables.js'] });
}

export function runPage(slug, { title = 'Runs', explorer } = {}) {
  return shell(`${title} · HTML Server`, `${siteNav('pages', { explorer, current: slug })}
<main class="wrap run-page" data-slug="${esc(slug)}" data-max-bytes="${MAX_BODY_BYTES}">
  <p id="run-status" role="status">Loading page…</p>
  <form id="run-signin" hidden>
    <label>Sign in with a token<input type="password" name="token" autocomplete="off" required></label>
    <button>Sign in</button><a href="/account">Get a token</a>
  </form>
  <div id="run-page" hidden>
    <div class="run-heading">
      <div>
        <div class="run-kicker"><a id="page-kind"></a><span id="page-address"></span></div>
        <div class="run-title"><h1 id="page-title"></h1><select id="run-version" aria-label="Version"></select></div>
        <p id="page-description"></p>
        <p class="run-byline" id="page-byline"></p>
      </div>
      <button class="run-primary" id="add-run" aria-haspopup="dialog">+ Add run</button>
    </div>
    <section id="skill-controls" aria-label="Skill versions" hidden></section>
    <nav class="run-tabs" aria-label="Page sections">
      <a data-tab="runs">Runs</a><a data-tab="source">Source</a><a data-tab="history">History</a>
      <a data-tab="compare">Compare runs</a><a id="run-review">Review</a>
    </nav>
    <section id="run-content" aria-label="Page content"></section>
  </div>
</main>`, { scripts: ['runs.js'], styles: ['runs.css'] });
}

export function reviewPage(slug, direct = '') {
  return shell('Review', `${topBar(null, { sidebar: false })}<main id="main-content"><div class="bar"><h1><span id="title"></span></h1>
<select id="ver" aria-label="Version"></select>
<button id="share-page" aria-haspopup="dialog" hidden>Share</button>
<button id="move-page" hidden>Move…</button>
<button id="share-links" hidden>Limited links…</button>
<span class="meta" id="role" hidden></span>
<button id="mark-reviewed" hidden>Mark reviewed</button>
<a id="edit-note" hidden>Edit</a>
<button id="copy-view" hidden><span>Copy this view</span></button>
<button id="remix" aria-haspopup="dialog" hidden>Remix</button>
<button id="maintain" hidden>Maintenance</button>
<button id="claims" hidden>Claims</button>
<button id="visual" hidden>Compare visually</button>
<button id="changes">Show changes</button><button id="restore" hidden>Make this version current</button>
<a id="open" target="_blank" rel="noopener">Open page</a> <a id="review-runs" hidden>Runs</a> <span id="made-with" hidden></span> <button id="hist" aria-expanded="false" aria-controls="history">History</button> <a id="jump" href="#comments">Comments</a></div>
<div id="update-result" role="status"></div>
<div id="update-banner"></div>
<p id="compare-notice" role="alert" hidden></p>
<section id="comparison" aria-label="Visual comparison" hidden></section>
<nav id="diff-types" aria-label="Compare versions" hidden><strong></strong><button data-kind="claims">Claims</button><button data-kind="text">Visible text</button><button data-kind="source">Source</button></nav>
<section id="claim-comparison" aria-label="Claim changes" hidden></section>
<div class="review"><div id="frame-slot"><iframe id="frame" title="Page"></iframe></div><section id="history" hidden></section><aside id="comments" aria-labelledby="ctitle">
<section id="proposal" aria-label="Pending proposal" hidden></section>
<p id="claim-filter" hidden>Claim <button id="claim-open" type="button"></button> <button id="claim-clear" type="button">Show all comments</button></p>
<h2 id="ctitle">Comments</h2><p id="who" class="meta"></p>
<details id="signin"><summary>Sign in to comment</summary>
<p class="meta">Paste your token (ask the admin for one). It is saved in this browser only.</p>
<input id="tok" type="password" autocomplete="off" aria-label="Sign-in token"> <p><button id="save">Save</button></p></details>
<form id="new" hidden><p id="quoting" class="quoting" hidden><span>About</span> <q id="quote-text"></q> <button type="button" id="quote-clear" aria-label="Don't quote the page">×</button></p><textarea id="body" placeholder="Comment on this version, or select words on the page first" aria-label="Comment"></textarea>
<p><button>Post</button></p></form>
<p id="err" class="err" role="status"></p>
<button id="show-feedback" aria-controls="feedback" aria-expanded="false" disabled>Copy open feedback</button>
<section id="feedback" aria-label="Open feedback" hidden>
<p class="meta">Open threads on all versions, with links to the original discussion. Check the text before sharing.</p>
<textarea readonly id="feedback-text" aria-label="Feedback preview" hidden></textarea>
<button type="button" id="copy-feedback" hidden>Copy text</button> <button type="button" id="hide-feedback">Close</button>
<p id="feedback-status" role="status"></p></section>
<p id="no-claim-comments" class="meta" hidden>No comments on this claim yet.</p>
<div id="list"></div></aside></div></main>`, { scripts: ['review.js'], styles: ['maintenance.css', 'compare.css'], bodyAttrs: `class="review-body" data-slug="${esc(slug)}" data-direct="${esc(direct)}"`, frame: false });
}

/**
 * The editor for a Markdown note (/review/<name>?edit=1): its source beside a preview, saved
 * as a new version. A trusted site page; the preview is the note rendered by the server,
 * shown sandboxed without scripts (public/edit.js).
 */
export function editPage(slug) {
  return shell('Edit', `${topBar(null, { sidebar: false })}<main id="main-content" class="edit-main"><div class="bar"><h1>Edit <span id="title"></span></h1>
<span id="status" class="meta" role="status"></span><span id="who" class="who-list" aria-label="Also editing" hidden></span>
<input id="note" placeholder="What changed (optional)" aria-label="What changed" maxlength="200">
<button id="save" disabled>Save as new version</button> <a id="cancel" href="/pages/${encodePath(slug)}">Cancel</a></div>
<p id="problem" class="edit-problem" role="alert" hidden></p>
<details id="local-draft" class="edit-signin" hidden><summary>Recover your unsent draft</summary>
<textarea id="local-text" aria-label="Unsent draft" readonly></textarea>
<button type="button" id="use-draft">Use this text</button> <button type="button" id="copy-draft">Copy draft</button> <button type="button" id="discard-draft">Discard draft</button></details>
<details id="signin" class="edit-signin" hidden><summary>Sign in to edit</summary>
<p class="meta">Paste your token (ask the admin for one). It is saved in this browser only.</p>
<input id="tok" type="password" autocomplete="off" aria-label="Token"> <button type="button" id="save-token">Save</button></details>
<div class="edit"><div class="edit-source"><textarea id="source" spellcheck="true" aria-label="Markdown source" disabled></textarea><div id="carets" aria-hidden="true"></div></div>
<div class="edit-preview"><iframe id="preview" title="Preview" sandbox=""></iframe></div></div></main>`,
  { scripts: ['edit.js'], bodyAttrs: `data-slug="${esc(slug)}" class="edit-body"`, frame: false });
}

/**
 * The slide editor (/review/<name>?edit=deck): type on the slides of a page made from the
 * slides type, saved as a new version of its content (public/deck-edit.js). The page itself
 * says nothing of the deck: the script asks for it as the viewer.
 */
export function deckEditPage(slug) {
  const layouts = [['bullets', 'Title and bullets'], ['text', 'Title and text'], ['columns', 'Two columns'], ['table', 'Table'], ['stat', 'Big number'], ['quote', 'Quote'], ['section', 'Section title']];
  return shell('Edit', `${topBar(null, { sidebar: false })}<main id="main-content" class="deck-main"><div class="bar"><h1>Edit <span id="title"></span></h1>
<span id="status" class="meta" role="status"></span>
<input id="note" placeholder="What changed (optional)" aria-label="What changed" maxlength="200">
<button id="save" disabled>Save as new version</button> <a id="cancel" href="/pages/${encodePath(slug)}">Close</a></div>
<p id="problem" class="edit-problem" role="alert" hidden></p>
<details id="signin" class="edit-signin" hidden><summary>Sign in to edit</summary>
<p class="meta">Paste your token (ask the admin for one). It is saved in this browser only.</p>
<input id="tok" type="password" autocomplete="off" aria-label="Token"> <button type="button" id="save-token">Save</button></details>
<div class="deck"><section class="deck-side" aria-label="Slides">
<div class="deck-side-tools"><button type="button" id="deck-new" popovertarget="deck-layouts">Add slide</button>
<button type="button" id="deck-duplicate" disabled>Duplicate</button><button type="button" id="deck-up" aria-label="Move slide up" disabled>↑</button><button type="button" id="deck-down" aria-label="Move slide down" disabled>↓</button><button type="button" id="deck-delete" class="danger" aria-label="Delete slide" disabled>Delete</button></div>
<div id="deck-layouts" popover aria-label="Slide layouts">${layouts.map(([key, label]) => `<button type="button" data-layout="${key}">${label}</button>`).join('')}</div>
<ol id="deck-thumbs"></ol></section>
<section class="deck-work" aria-label="Slide"><div id="deck-tools" hidden><div><button type="button" id="deck-undo" disabled>Undo</button><button type="button" id="deck-redo" disabled>Redo</button></div>
<div role="group" aria-label="Add to this slide"><span class="meta">Add</span><div id="deck-add-parts"></div></div><div id="deck-part" role="group" aria-label="Selected part"></div></div>
<div id="deck-stage"></div>
<p id="deck-overflow" role="status" hidden>This slide holds more than fits. Shorten it or split it in two.</p>
<div id="deck-alt" hidden><label for="deck-alt-text">Describe the image for people who can't see it</label><input id="deck-alt-text" maxlength="400"></div>
<div id="deck-notes-box" hidden><label for="deck-notes">Speaker notes</label> · <span id="deck-count" class="meta"></span><textarea id="deck-notes" maxlength="4000"></textarea></div>
<input type="file" id="deck-file" accept="image/png,image/jpeg,image/gif,image/webp" aria-label="Image" hidden></section></div></main>`,
  { scripts: ['deck-edit.js'], styles: ['deck-edit.css'], bodyAttrs: `data-slug="${esc(slug)}" class="deck-body"`, frame: false });
}

const DOC_ICONS = {
  undo: '<path d="M9 14 4 9l5-5"/><path d="M4 9h10a6 6 0 0 1 0 12h-3"/>', redo: '<path d="m15 14 5-5-5-5"/><path d="M20 9H10a6 6 0 0 0 0 12h3"/>',
  strong: '<path d="M7 5h6a3.5 3.5 0 0 1 0 7H7zM7 12h7a3.5 3.5 0 0 1 0 7H7z"/>', em: '<path d="M10 5h7M7 19h7M14 5l-4 14"/>',
  strike: '<path d="M4 12h16M16.5 7.5C16 5.8 14.3 5 12 5c-2.7 0-4.5 1.3-4.5 3.2 0 1.5 1 2.4 2.5 3M7 16c.6 2 2.5 3 5 3 2.8 0 4.7-1.3 4.7-3.4 0-.6-.1-1.1-.4-1.6"/>',
  code: '<path d="m8 7-5 5 5 5M16 7l5 5-5 5"/>', highlight: '<path d="m9 11-4 4v4h4l4-4M9 11l7-7 4 4-7 7M9 11l4 4"/>',
  link: '<path d="M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1"/>',
  bullets: '<path d="M9 6h11M9 12h11M9 18h11M4.5 6h.01M4.5 12h.01M4.5 18h.01"/>', numbers: '<path d="M10 6h10M10 12h10M10 18h10M4 4.5h1.2V9M4 15h2.2L4 19h2.4"/>',
  checklist: '<path d="m3.5 6.5 1.5 1.5 3-3M3.5 16.5l1.5 1.5 3-3M12 7h8M12 17h8"/>', quote: '<path d="M5 5v14M10 8h9M10 12h9M10 16h6"/>',
  image: '<rect x="4" y="5" width="16" height="14" rx="1.5"/><path d="m4 16 4.5-4.5 4 4 2.5-2.5 5 4.5M15 9.5h.01"/>', table: '<rect x="4" y="5" width="16" height="14" rx="1.5"/><path d="M4 10h16M4 14.5h16M12 5v14"/>',
  rule: '<path d="M4 12h16"/>', comment: '<path d="M5 5h14a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1h-7l-5 4v-4H5a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1zM12 8v6M9 11h6"/>',
  editing: '<path d="m4 20 1-4L16.5 4.5l3 3L8 19zM14 7l3 3"/>', suggesting: '<path d="M5 5h14a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1h-7l-5 4v-4H5a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1zM8.5 9.5h7M8.5 12.5h4"/>',
  viewing: '<path d="M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12z"/><circle cx="12" cy="12" r="2.8"/>',
};
const DOC_MODES = [['editing', 'Editing', 'Change the document directly'], ['suggesting', 'Suggesting', 'Your edits wait as suggestions'], ['viewing', 'Viewing', 'Read it without suggestions']];

/**
 * A document in its editor (public/document.js): the text on a sheet, with comments and
 * suggestions beside it, and a menu for how your typing is taken: Editing, Suggesting or
 * Viewing. A trusted site page: it draws the text through the editor's own schema, never
 * HTML of the document's. The page says nothing of the document unless given its title:
 * at /review/<name>?doc=1 the script asks for the rest as whoever is signed in.
 */
export function documentPage(slug, { title = '', description = '' } = {}) {
  const S = encodePath(slug);
  const icon = (name) => glyph(DOC_ICONS[name]);
  const tool = (name, label, key = '') => `<button type="button" data-run="${name}" aria-label="${label}" title="${label}"${key ? ` data-key="${key}"` : ''}>${icon(name)}</button>`;
  const item = (attrs, label) => `<li role="none"><${attrs.startsWith('href') ? 'a' : 'button type="button"'} role="menuitem" ${attrs}>${label}</${attrs.startsWith('href') ? 'a' : 'button'}></li>`;
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title || 'Document')}</title>${description ? `<meta name="description" content="${esc(description)}">` : ''}${ICON_LINK}${FONT_PRELOAD}${PREFS_HEAD}${['style.css', 'page-bar.css', 'document.css'].map((s) => `<link rel="stylesheet" href="/_static/${s}">`).join('')}</head>
<body class="bar-page doc-page" data-slug="${esc(slug)}">
<header class="page-bar"><a class="skip-link" href="#main-content">Skip to the document</a>
<a class="page-bar-home" href="/" title="All artifacts" aria-label="All artifacts">${BAR_ICONS.home}</a>
<div class="page-bar-menu"><button type="button" id="page-menu-btn" aria-haspopup="menu" aria-expanded="false" aria-controls="page-menu"><span class="page-bar-title">${esc(title || 'Document')}</span>${ICONS.chevron}</button>
<ul id="page-menu" role="menu" hidden><li role="none" class="meta" id="doc-facts"></li>
${item('data-act="copy"', 'Copy link')}
${item('data-act="save" hidden', 'Save a version…')}
${item(`href="/history/${S}"`, 'Version history')}
${item(`href="/review/${S}"`, 'Compare and review')}
${item('data-act="download"', 'Download Markdown')}
${item(`href="/pages/${S}?raw=1"`, 'Published version')}
${item('data-act="print"', 'Print…')}
<li role="separator" data-owner hidden></li>
${item('data-act="move" hidden', 'Rename or move…')}
${item('data-act="trash" class="danger" hidden', 'Move to trash')}</ul></div>
<span id="doc-status" role="status"></span>
<span id="who" class="who-list" aria-label="Also here" hidden></span>
<button type="button" id="page-share-btn" data-act="share" aria-haspopup="dialog">${BAR_ICONS.link}<span>Share</span></button>
${notificationMenu()}${userMenu({ theme: true })}
</header>
<div class="doc-tools" id="doc-tools" role="region" aria-label="Tools" hidden>
<div class="doc-format" role="toolbar" aria-label="Formatting">
${tool('undo', 'Undo', 'Mod-z')}${tool('redo', 'Redo', 'Mod-Shift-z')}
<select id="doc-block" aria-label="Text style"><option value="paragraph">Normal text</option><option value="h1">Title</option><option value="h2">Heading</option><option value="h3">Subheading</option><option value="h4">Small heading</option><option value="codeblock">Code</option></select>
${tool('strong', 'Bold', 'Mod-b')}${tool('em', 'Italic', 'Mod-i')}${tool('strike', 'Strikethrough', 'Mod-Shift-x')}${tool('highlight', 'Highlight', 'Mod-Shift-h')}${tool('code', 'Inline code', 'Mod-e')}${tool('link', 'Link', 'Mod-k')}
<span class="doc-gap"></span>${tool('bullets', 'Bulleted list', 'Mod-Shift-8')}${tool('numbers', 'Numbered list', 'Mod-Shift-7')}${tool('checklist', 'Checklist', 'Mod-Shift-9')}${tool('quote', 'Quote')}${tool('table', 'Table')}${tool('image', 'Image')}${tool('rule', 'Divider')}
<select id="doc-table" aria-label="Change the table" hidden><option value="">Table…</option><option value="rowAfter">Add a row</option><option value="columnAfter">Add a column</option><option value="deleteRow">Delete this row</option><option value="deleteColumn">Delete this column</option><option value="deleteTable">Delete the table</option></select>
<span class="doc-gap"></span>${tool('comment', 'Comment', 'Mod-Alt-m')}</div>
<button type="button" id="doc-notes" aria-controls="doc-margin" aria-expanded="false" hidden>${icon('comment')}<span></span></button>
<div class="doc-menu" id="doc-pending" hidden><button type="button" aria-haspopup="menu" aria-expanded="false"><span></span>${ICONS.chevron}</button>
<ul role="menu" hidden>${item('data-all="accept"', 'Accept all')}${item('data-all="reject"', 'Reject all')}</ul></div>
<div class="doc-menu" id="doc-mode" hidden><button type="button" aria-haspopup="menu" aria-expanded="false" aria-label="Mode">${icon('editing')}<span>Editing</span>${ICONS.chevron}</button>
<ul role="menu" hidden>${DOC_MODES.map(([mode, name, what]) => `<li role="none"><button type="button" role="menuitemradio" aria-checked="false" data-mode="${mode}">${icon(mode)}<span><strong>${name}</strong><small>${what}</small></span></button></li>`).join('')}</ul></div>
</div>
<p id="problem" class="edit-problem" role="alert" hidden></p>
<details id="signin" class="edit-signin" hidden><summary>Sign in to open this document</summary>
<p class="meta">Paste your token (ask the admin for one). It is saved in this browser only.</p>
<input id="tok" type="password" autocomplete="off" aria-label="Token"> <button type="button" id="save-token">Save</button></details>
<div class="doc-body"><nav id="doc-outline" aria-label="Outline" hidden></nav>
<main id="main-content"><div id="doc-sheet"></div><noscript><p>The editor needs JavaScript. <a href="/pages/${S}?raw=1">Read this document</a> without it.</p></noscript></main>
<aside id="doc-margin" aria-label="Comments and suggestions"></aside></div>
<button type="button" id="doc-add" hidden aria-label="Comment on the selected words" title="Comment">${icon('comment')}</button>
<div class="page-bar-status" role="status"></div>
<script src="/_static/search.js" type="module"></script><script src="/_static/session.js" type="module"></script><script src="/_static/notifications.js" type="module"></script><script src="/_static/document.js" type="module"></script></body></html>`;
}

const SHEET_COLORS = ['#1f2328', '#5c636b', '#b3261e', '#b45309', '#8a6d00', '#1a7f37', '#0b6b50', '#0e7490', '#1d4ed8', '#6d28d9', '#a21caf', '#ffffff',
  '#eceef0', '#fbe3e1', '#fdebd3', '#fff3bf', '#dff3e2', '#e7f0ec', '#dcf1f5', '#e0e9fd', '#ece4fb', '#fae3f6'];
const SHEET_ICONS = {
  chart: '<path d="M4 4v16h16M8.500 16v-5M12.500 16V7M16.500 16v-7"/>',
  left: '<path d="M4 6h16M4 11h10M4 16h16M4 21h10"/>', center: '<path d="M4 6h16M7 11h10M4 16h16M7 21h10"/>', right: '<path d="M4 6h16M10 11h10M4 16h16M10 21h10"/>',
  color: '<path d="m6 16 6-12 6 12M8.2 12h7.6"/>', fill: '<path d="m5 11 7-7 7 7-7 6zM12 4 9.5 1.5M20 14c1 1.4 1.5 2.2 1.5 2.9a1.5 1.5 0 0 1-3 0c0-.7.5-1.5 1.5-2.9z"/>',
  sort: '<path d="M7 5v14m0 0-3-3m3 3 3-3M14 7h6M14 12h4.500M14 17h3"/>', lines: '<rect x="4" y="4" width="16" height="16" rx="1.5"/><path d="M4 9.500h16M4 14.500h16M10 4v16"/>', plus: '<path d="M12 5v14M5 12h14"/>',
};

/**
 * A sheet in its editor (public/sheet.js): the grid, its tabs, a formula bar and tools. A
 * trusted site page, which only ever sets a cell's text as text. Like documentPage it says
 * nothing of the sheet unless given its title: the script asks as whoever is signed in.
 */
export function sheetPage(slug, { title = '', description = '' } = {}) {
  const S = encodePath(slug);
  const icon = (name) => glyph(SHEET_ICONS[name] ?? DOC_ICONS[{ bold: 'strong', italic: 'em' }[name] ?? name]);
  const tool = (name, label, text) => `<button type="button" data-run="${name}" aria-label="${label}" title="${label}"${text ? ` class="word" data-text="${text}"></button>` : `>${icon(name)}</button>`}`;
  const item = (attrs, label, key = '') => `<li role="none"${/data-act="(?:save|title|import)"/.test(attrs) ? ' data-edits hidden' : ''}><${attrs.startsWith('href') ? 'a' : 'button type="button"'} role="menuitem" ${attrs}>${label}${key ? `<kbd>${key}</kbd>` : ''}</${attrs.startsWith('href') ? 'a' : 'button'}></li>`;
  const line = '<li role="separator"></li>';
  const colors = (id, label, none) => `<div class="doc-menu color-menu" id="${id}"><button type="button" aria-haspopup="menu" aria-expanded="false" aria-label="${label}" title="${label}">${icon(id === 'text-color' ? 'color' : 'fill')}</button>
<ul role="menu" hidden><li role="none" class="none"><button type="button" role="menuitem" data-color="">${none}</button></li>${SHEET_COLORS.map((c) => `<li role="none"><button type="button" role="menuitem" data-color="${c}" aria-label="${c}" style="--c:${c}"></button></li>`).join('')}</ul></div>`;
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title || 'Sheet')}</title>${description ? `<meta name="description" content="${esc(description)}">` : ''}${ICON_LINK}${FONT_PRELOAD}${PREFS_HEAD}${['style.css', 'page-bar.css', 'document.css', 'sheet.css', 'sheet-chart.css'].map((s) => `<link rel="stylesheet" href="/_static/${s}">`).join('')}</head>
<body class="bar-page doc-page sheet-page" data-slug="${esc(slug)}">
<header class="page-bar"><a class="skip-link" href="#sheet-layer">Skip to the cells</a>
<a class="page-bar-home" href="/" title="All artifacts" aria-label="All artifacts">${BAR_ICONS.home}</a>
<div class="page-bar-menu"><button type="button" id="page-menu-btn" aria-haspopup="menu" aria-expanded="false" aria-controls="page-menu"><span class="page-bar-title">${esc(title || 'Sheet')}</span>${ICONS.chevron}</button>
<ul id="page-menu" role="menu" hidden><li role="none" class="meta" id="doc-facts"></li>
${item('data-act="copy"', 'Copy link')}
${item('data-act="title"', 'Change the title…')}
${item('data-act="save"', 'Save a version…')}
${item(`href="/history/${S}"`, 'Version history')}
${item(`href="/review/${S}"`, 'Compare and review')}
${item('data-act="find"', 'Find…')}
${item('data-act="import"', 'Import Excel or CSV…')}
${item('data-act="excel"', 'Download as Excel')}
${item('data-act="export"', 'Download this tab as CSV')}
${item(`href="/pages/${S}?raw=1"`, 'Published version')}
<li role="separator" data-owner hidden></li>
${item('data-act="move" hidden', 'Rename or move…')}
${item('data-act="trash" class="danger" hidden', 'Move to trash')}</ul></div>
<span id="doc-status" role="status"></span>
<span id="who" class="who-list" aria-label="Also here" hidden></span>
<button type="button" id="page-share-btn" data-act="share" aria-haspopup="dialog">${BAR_ICONS.link}<span>Share</span></button>
${notificationMenu()}${userMenu({ theme: true })}
</header>
<p id="problem" class="edit-problem" role="alert" hidden></p>
<details id="signin" class="edit-signin" hidden><summary>Sign in to open this sheet</summary>
<p class="meta">Paste your token (ask the admin for one). It is saved in this browser only.</p>
<input id="tok" type="password" autocomplete="off" aria-label="Token"> <button type="button" id="save-token">Save</button></details>
<main id="sheet-main" hidden><h1 class="sr-only" id="sheet-title">${esc(title || 'Sheet')}</h1>
<div class="doc-tools" id="doc-tools" hidden><div class="doc-format" role="toolbar" aria-label="Formatting">
${tool('undo', 'Undo')}${tool('redo', 'Redo')}<span class="doc-gap"></span>
<select id="number-format" aria-label="Number format"><option value="">Automatic</option><option value="number">Number</option><option value="currency">Currency</option><option value="percent">Percent</option><option value="date">Date</option><option value="datetime">Date and time</option><option value="text">Plain text</option></select>
${tool('fewer', 'Fewer decimal places', '.0')}${tool('more', 'More decimal places', '.00')}<span class="doc-gap"></span>
${tool('bold', 'Bold')}${tool('italic', 'Italic')}${tool('strike', 'Strikethrough')}${colors('text-color', 'Text colour', 'Automatic')}${colors('fill-color', 'Fill colour', 'No fill')}<span class="doc-gap"></span>
${tool('left', 'Align left')}${tool('center', 'Align centre')}${tool('right', 'Align right')}<span class="doc-gap"></span>
${tool('chart', 'Chart the selected cells')}<div class="doc-menu" id="lines-menu"><button type="button" aria-haspopup="menu" aria-expanded="false">${icon('lines')}<span>Rows and columns</span>${ICONS.chevron}</button><ul role="menu" hidden>
${item('data-run="rowAbove"', 'Insert row above')}${item('data-run="rowBelow"', 'Insert row below')}${item('data-run="colLeft"', 'Insert column left')}${item('data-run="colRight"', 'Insert column right')}${line}
${item('data-run="deleteRows"', 'Delete selected rows')}${item('data-run="deleteCols"', 'Delete selected columns')}${line}
${item('data-run="sortUp"', 'Sort by this column, A to Z')}${item('data-run="sortDown"', 'Sort by this column, Z to A')}${line}
${item('data-run="freezeRows"', 'Freeze rows down to here')}${item('data-run="freezeCols"', 'Freeze columns up to here')}${item('data-run="unfreeze"', 'Unfreeze all')}${line}
${item('data-run="fit"', 'Fit column width')}${item('data-run="clearFormats"', 'Clear formatting')}</ul></div>
</div></div>
<div class="formula-bar"><input id="cell-name" aria-label="Go to a cell" autocomplete="off" spellcheck="false"><span class="fx" aria-hidden="true">fx</span><input id="formula-input" aria-label="Value or formula" autocomplete="off" spellcheck="false" autocapitalize="off"><span id="why" role="status" hidden></span></div>
<div class="sheet-body"><div class="sheet-wrap"><div id="sheet-scroll" tabindex="-1"><div id="sheet-space"><div id="sheet-layer" role="grid" tabindex="0" aria-multiselectable="true"></div><div id="sheet-charts"></div></div></div>
<textarea id="cell-input" aria-label="Cell" rows="1" autocomplete="off" spellcheck="false" autocapitalize="off" hidden></textarea><ul id="names" role="listbox" aria-label="Functions" hidden></ul>
<div id="find" role="search" hidden><input id="find-text" type="search" aria-label="Find in every tab" placeholder="Find in every tab" autocomplete="off"><span id="find-count" role="status"></span><button type="button" data-find="-1" aria-label="Previous">↑</button><button type="button" data-find="1" aria-label="Next">↓</button><button type="button" data-find="close" aria-label="Close">✕</button></div></div>
<aside id="chart-panel" aria-labelledby="chart-heading" hidden><form><div class="chart-head"><h2 id="chart-heading">Chart</h2><button type="button" data-chart-run="close" aria-label="Close">✕</button></div>
<label>Type <select name="type"><option value="column">Column</option><option value="bar">Bar</option><option value="line">Line</option><option value="area">Area</option><option value="pie">Pie</option><option value="scatter">Scatter</option></select></label>
<label>Title <input name="title" maxlength="200" autocomplete="off"></label>
<label>Cells <input name="range" maxlength="500" autocomplete="off" spellcheck="false" aria-describedby="chart-hint chart-problem"></label>
<p id="chart-hint" class="meta">Names in the first row, labels in the first column. Leave columns out with a comma: A1:A9,D1:D9.</p><p id="chart-problem" role="status"></p>
<button type="button" data-chart-run="selection">Use the selected cells</button>
<label class="tick"><input type="checkbox" name="stacked"> Stacked</label><label class="tick"><input type="checkbox" name="by_row"> Each row is a series</label>
<button type="button" class="danger" data-chart-run="delete">Delete chart</button></form></aside></div><div id="chart-tip" hidden></div>
<footer class="sheet-foot"><button type="button" id="add-tab" aria-label="Add a tab" title="Add a tab">${icon('plus')}</button><div id="tabs" role="tablist" aria-label="Tabs"></div>
<div class="doc-menu" id="tab-menu"><button type="button" aria-haspopup="menu" aria-expanded="false" aria-label="This tab">${ICONS.chevron}</button><ul role="menu" hidden>${[['rename', 'Rename…'], ['duplicate', 'Duplicate'], ['left', 'Move left'], ['right', 'Move right'], ['delete', 'Delete']].map(([t, l]) => item(`data-tab="${t}"`, l)).join('')}</ul></div>
<span id="summary"></span></footer></main>
<noscript><p class="edit-problem">The editor needs JavaScript. <a href="/pages/${S}?raw=1">Read this sheet</a> without it.</p></noscript>
<input type="file" id="csv-file" accept=".xlsx,.xlsm,.csv,.tsv,.txt,text/csv" aria-label="Excel or CSV file" hidden>
<div class="page-bar-status" role="status"></div>
<script src="/_static/search.js" type="module"></script><script src="/_static/session.js" type="module"></script><script src="/_static/notifications.js" type="module"></script><script src="/_static/sheet.js" type="module"></script></body></html>`;
}

// Minified styles and scripts can put an entire app on one line. Fold long
// unchanged runs but keep the original text available without running scripts.
const lowSurrogate = (s, i) => s.charCodeAt(i) >= 0xdc00 && s.charCodeAt(i) <= 0xdfff;
function lineContext(text, leading) {
  if (text.length < 240) return esc(text);
  let at = leading ? text.length - 80 : 80;
  if (lowSurrogate(text, at)) at++;
  const hidden = leading ? text.slice(0, at) : text.slice(at);
  const fold = `<details class="fold"><summary aria-label="Show unchanged text" title="Show unchanged text">…</summary>${esc(hidden)}</details>`;
  return leading ? fold + esc(text.slice(at)) : esc(text.slice(0, at)) + fold;
}

function changedLine(line, other) {
  if (!other) return esc(line);
  const length = Math.min(line.length, other.length);
  let start = 0, end = 0;
  while (start < length && line[start] === other[start]) start++;
  while (end < length - start && line[line.length - end - 1] === other[other.length - end - 1]) end++;
  if (start + end === 0) return esc(line);
  if (start && lowSurrogate(line, start)) start--;
  if (end && lowSurrogate(line, line.length - end)) end--;
  const changed = line.slice(start, line.length - end);
  return lineContext(line.slice(0, start), true) + (changed ? `<mark>${esc(changed)}</mark>` : '')
    + lineContext(line.slice(line.length - end), false);
}

function diffTable(fromN, target, [a, b], { code, empty } = {}) {
  let groups, tooMany = null;
  try { groups = groupedOpcodes(a, b); } catch (e) {
    if (e.status !== 422) throw e;
    [groups, tooMany] = [[], e.message]; // versions too far apart: say so in place of the table
  }
  const cell = (n, text, cls, other) => (n == null ? '<td class="n"></td><td class="x"></td>'
    : `<td class="n">${n}</td><td class="${cls}">${code && cls !== 'eq' ? changedLine(text, other) : esc(text)}</td>`);
  let rows = '';
  groups.forEach((g, gi) => {
    if (gi) rows += '<tr class="gap"><td colspan="4">⋯</td></tr>';
    for (const [t, i1, i2, j1, j2] of g) {
      const len = Math.max(i2 - i1, j2 - j1);
      for (let k = 0; k < len; k++) {
        const ai = i1 + k < i2 ? i1 + k : null, bj = j1 + k < j2 ? j1 + k : null;
        const cls = t === 'equal' ? 'eq' : null;
        rows += `<tr>${cell(ai == null ? null : ai + 1, a[ai], cls || 'del', b[bj])}${cell(bj == null ? null : bj + 1, b[bj], cls || 'ins', a[ai])}</tr>`;
      }
    }
  });
  return groups.length
    ? `<table${code ? ' class="code"' : ''}><colgroup><col class="cn"><col><col class="cn"><col></colgroup><thead><tr><th colspan="2">v${fromN}</th><th colspan="2">${target}</th></tr></thead><tbody>${rows}</tbody></table>`
    : `<p class="same">${tooMany ? `${esc(tooMany[0].toUpperCase() + tooMany.slice(1))}.` : empty || `No differences between v${fromN} and ${target}.`}</p>`;
}

/** Side-by-side changes. Served sandboxed, with no scripts even in the review iframe. */
export function diffPage({ from: fromN, to: toN, proposed, entry, files }, { back, visual, source, single } = {}) {
  const target = proposed ? 'Proposed update' : `v${toN}`;
  const bytes = (n) => n == null ? '—' : `${n.toLocaleString('en-US')} B`;
  const summary = files.map((file) => {
    const heading = `<b>${file.status}</b> <code>${esc(file.path)}</code> <small>${bytes(file.before)} → ${bytes(file.after)}</small>`;
    if (file.path === 'index.html' && entry) return `<div class="file">${heading}</div>`;
    const empty = esc(fileMessage(file));
    if (single) return file.lines ? diffTable(fromN, target, file.lines, { code: true, empty }) : `<p class="same">${empty}</p>`;
    if (!file.lines && file.kind === 'text') return `<div class="file">${heading}</div>`;
    if (!file.lines) return `<div class="file">${heading} · ${empty}</div>`;
    return `<details${files.length <= 3 ? ' open' : ''}><summary class="file">${heading}</summary>${diffTable(fromN, target, file.lines, { code: true, empty })}</details>`;
  }).join('');
  const empty = files.length ? (source ? 'No changes to the entry source.' : 'No visible text changes to the entry page.') : '';
  const body = (single ? summary : files.length || !entry ? `<section><h2>Changed files (${files.length})</h2>${summary}</section>` : '')
    + (entry ? diffTable(fromN, target, entry, { code: source, empty }) : '');
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>v${fromN} → ${target}</title><style>
:root{color-scheme:light dark;--bg:#fff;--fg:#161814;--mute:#60635b;--line:#dedfd9;--del:#fcecec;--ins:#ecf6dc;--deltx:#902720;--instx:#305111}
@media(prefers-color-scheme:dark){:root{--bg:#0f0f0f;--fg:#dedfdb;--mute:#a5a7a0;--line:#30312e;--del:#3a1d1f;--ins:#2b3521;--deltx:#ffb6af;--instx:#dafa9c}}
body{margin:0;background:var(--bg);color:var(--fg);font:14px/1.55 system-ui,sans-serif}
table{width:100%;border-collapse:collapse;table-layout:fixed}th{position:sticky;top:0;background:var(--bg);text-align:left;
padding:.7rem .85rem;border-bottom:1px solid var(--line);font-weight:600}
td{vertical-align:top;padding:.25rem .5rem;white-space:pre-wrap;overflow-wrap:anywhere;font:13px/1.6 ui-monospace,monospace}
th+th,td:nth-child(3){border-left:1px solid var(--line)}
col.cn{width:clamp(2.4rem,8vw,4rem)}td.n{color:var(--mute);text-align:right;font-size:12px;user-select:none;padding-inline:.2rem}
td.n::after{display:inline-block;width:1.25em;text-align:center;content:""}
td.n:has(+.del)::after{content:"−";color:var(--deltx)}td.n:has(+.ins)::after{content:"+";color:var(--instx)}
td.del,td.n:has(+.del){background:var(--del)}td.del{color:var(--deltx)}
td.ins,td.n:has(+.ins){background:var(--ins)}td.ins{color:var(--instx)}
.gap td{text-align:center;color:var(--mute);padding:.4rem}
section{border-bottom:1px solid var(--line)}h2,.file{margin:0;padding:.6rem .75rem;font-size:14px}
.file{border-top:1px solid var(--line);overflow-wrap:anywhere}summary{cursor:pointer}b{text-transform:capitalize}
small{color:var(--mute);white-space:nowrap}code,.code td:not(.n){font:13px/1.6 ui-monospace,monospace;tab-size:2}
.fold{display:inline}.fold summary{display:inline-block;background:var(--bg);padding:0 .4rem;border:1px solid var(--line);border-radius:.25rem}
mark{color:inherit;background:#eb575733}.ins mark{background:#28b86533}nav{display:flex;gap:1rem}
.back{display:block;padding:.6rem .75rem;border-bottom:1px solid var(--line);color:inherit;font-size:13px}.same{padding:1.5rem;color:var(--mute)}
</style></head><body>${back ? `<nav><a class="back" href="${esc(back)}" target="_top">← History</a>${visual ? `<a class="back" href="${esc(visual)}" target="_top">Compare visually</a>` : ''}</nav>` : ''}${body}</body></html>`;
}

/**
 * A claim link's page (GET /api/claim/CODE): whose token it shows, and a button that shows it.
 * A button, not the page itself, so a link preview or a mail scanner opening the address
 * can't use it up. `claim` is null once the link is used or expired.
 */
export function claimPage(claim) {
  const mins = claim ? Math.max(1, Math.round((claim.expires_at - Date.now() / 1000) / 60)) : 0;
  const body = claim?.github_login
    ? `<h1>Your HTML Server token</h1>
<p>This link is for the GitHub account <strong>${esc(claim.github_login)}</strong>. Sign in to GitHub to show it's you,
and your token is shown once. It works one time, for the next ${plural(mins, 'minute')}. If you already have a token, the new one replaces it.</p>
<form method="post"><button type="submit" class="primary">Continue with GitHub</button></form>
<p class="meta">GitHub asks once to let HTML Server read your profile and email addresses. Nothing else is read, and nothing of GitHub's is kept.</p>`
    : claim
    ? `<h1>Your HTML Server token</h1>
<p>This link makes a new token for <strong>${esc(claim.name)}</strong> and shows it once. It works one time, for the next
${plural(mins, 'minute')}. If you already have a token, the new one replaces it.</p>
<form method="post"><button type="submit" class="primary">Show my token</button></form>`
    : `<h1>This link has been used or has expired</h1>
<p>A claim link shows its token once and works for ${CLAIM_LINK_MINUTES} minutes. Run the workflow again, or ask an admin, for a new one.</p>
<p>If you didn't open it yourself, someone else may have. Opening a new link replaces the token they saw.</p>`;
  return shell('Your token · HTML Server', `${topBar(null, { sidebar: false })}<main id="main-content" class="wrap claim">${body}</main>`, { frame: false });
}

/**
 * Your account (/account), signed in through SSO: who you are here, your API token (make or
 * replace it: shown once), and for an admin, the users. `sso` null: SSO isn't set up.
 */
/** The command to install the command line: from this server when it offers its package, else from GitHub. */
export const cliInstall = (server, cli) => (cli ? `npm install -g ${server}/api/cli/html-server.tgz` : CLI_FROM_GITHUB);

/**
 * /account/recent: the pages you viewed, the newest pages, your own newest and your pins,
 * in full. public/recent.js fills it as whoever is signed in in this browser: the server
 * draws the same page for everyone.
 */
export function recentPage() {
  const part = (kind, id, title, note, extra = '') => `<section class="recent-lists" data-recent-full="${kind}" aria-labelledby="${id}">
<h2 id="${id}">${title}${extra}</h2><p class="meta">${note}</p><ul></ul><p class="empty" hidden>Nothing here yet.</p></section>`;
  return shell('Recent pages · HTML Server', `${topBar(null, { sidebar: false })}<main id="main-content" class="wrap recent-page"><h1>Recent pages</h1>
${part('viewed', 'viewed', 'Recently viewed', `The last ${RECENT_KEPT} pages you opened, kept with your account when you're signed in and seen by you alone. Not signed in, it's the last ${RECENT_PAGES} in this browser.`,
    ' <button type="button" class="link-btn" data-clear-recent>Clear</button>')}
${part('pinned', 'pinned', 'Pinned by you', 'Pages you pinned for yourself, from a page\'s menu. Only you see them.')}
${part('added_by_you', 'yours', 'Recently added by you', 'Your own newest pages.')}
${part('added', 'added', 'Recently added', 'The newest pages you may read, whoever made them. <a href="/?sort=created">All artifacts, newest first</a>.')}
</main>`, { scripts: ['recent.js'], bodyAttrs: `data-recent-limit="${RECENT_KEPT}"`, frame: false });
}

/** Page data is fetched in the trusted UI, which also works for a saved token. */
export function trashPage() {
  return shell('Trash · HTML Server', `${topBar(null, { sidebar: false })}<main id="main-content" class="wrap trash-page">
<h1>Trash</h1>
<p>Restore a page to its original path with its versions, comments and sharing settings.</p>
<div id="trash-notice" role="status"></div>
<p id="trash-status" role="status">Loading your trash…</p>
<button type="button" id="trash-retry" hidden>Retry</button>
<ul id="trash-list" aria-label="Your trashed pages"></ul>
<nav class="pager" aria-label="Trash pages" hidden><button id="trash-prev">← Previous</button>
<span id="trash-page"></span><button id="trash-next">Next →</button></nav>
</main>`, { scripts: ['trash.js'], frame: false });
}

export function accountPage({ user = null, sso = null, server = '', cli = false, users = null, teams = [], teamCreation = DEFAULT_TEAM_CREATION, trackPeople = false, trackSearches = false }) {
  const bar = topBar(null, { sidebar: false });
  if (!sso) {
    return shell('Account · HTML Server', `${bar}<main id="main-content" class="wrap claim"><h1>Your account</h1>
<p>Single sign-on isn't set up on this server, so there's no account page. Your token is your sign-in:
replace it with <code>POST /api/me/token</code>, or ask an admin to (<code>html-server reset-token NAME</code>).</p></main>`, { frame: false });
  }
  const when = (t) => (t ? new Date(t * 1000).toLocaleString('en-US', { dateStyle: 'medium', timeStyle: 'short' }) : '—');
  const idle = sso.tokenIdleDays && user.oidc_sub != null
    ? ` It stops working if you don't sign in here for ${plural(sso.tokenIdleDays, 'day')}, and works again when you do.` : '';
  const rows = (users || []).map((u) => `<tr><td>${esc(u.name)}</td><td>${u.is_admin ? 'admin' : u.claims_only ? 'claims-only' : 'user'}</td>
<td>${u.sso ? 'yes' : 'no'}</td><td data-sort="${u.last_sso_at ?? ''}">${esc(when(u.last_sso_at))}</td></tr>`).join('');
  const teamHelp = user.is_admin ? 'Teams you create with the CLI start empty. You can manage any team.'
    : teamCreation === 'anyone' ? 'You can create a team and become its first maintainer.'
      : 'Ask an admin to create a team on this server.';
  return shell('Account · HTML Server', `${bar}<main id="main-content" class="wrap claim account">
<h1>Your account</h1>
<dl class="account-facts"><dt>Username</dt><dd>${esc(user.name)}</dd>
${user.email ? `<dt>Email</dt><dd>${esc(user.email)}</dd>` : ''}
<dt>Role</dt><dd>${user.is_admin ? 'admin' : 'user'}</dd>
<dt>Signed in</dt><dd>${user.oidc_sub != null ? `through single sign-on, last ${esc(when(user.last_sso_at))}` : 'with an API token'}</dd></dl>
${trackPeople ? '<p class="meta">This server records which pages you view while signed in, and how you use the API (the command line, MCP tools and scripts, by day). Admins see both on the Stats page. Page owners see how many signed-in people read their pages and came back, not who. Views are kept indefinitely; API details for 90 days, then daily totals.</p>' : ''}
${trackSearches ? '<p class="meta">This server counts what is searched for here and whether it found anything, by day. Not who searched: admins see the searches on the Stats page, without names, for 90 days.</p>' : ''}
<h2>The command line</h2>
<p>Install <code>html-server</code>${cli ? ' from this server' : ''} (it needs Node.js 24 or newer). It's the version this server runs.</p>
<p class="claim-token"><input id="cli-install" readonly value="${esc(cliInstall(server, cli))}" aria-label="The install command" spellcheck="false"> <button type="button" data-copy="cli-install">Copy</button></p>
<p>Then make a token below and run <code>html-server login</code>. After this server is upgraded, run the same command again.</p>
<h2>API token</h2>
<p>For the <code>html-server</code> command line, MCP and scripts. You have one at a time: a new one replaces the old,
which stops working.${idle}</p>
<p><button type="button" class="primary" id="account-token">Make a new token</button> <span id="account-msg" class="meta" role="status"></span></p>
<div id="account-new" hidden>
<p><strong>Copy it now:</strong> it won't be shown again.</p>
<p class="claim-token"><input id="claim-token" readonly aria-label="Your new token" spellcheck="false"> <button type="button" data-copy="claim-token">Copy</button></p>
<p>Then run <code>html-server login</code>, give it <code>${esc(server)}</code>, and paste the token.</p></div>
<h2>Teams</h2>
${teams.length ? `<div class="scroll"><table class="users" aria-label="Teams"><thead><tr><th>Team</th><th>Your role</th><th>Members</th><th>Pages</th><th>Stats</th></tr></thead><tbody>${
    teams.map((t) => `<tr><td><a href="/?team=${encodeURIComponent(t.name)}">${esc(t.name)}</a></td><td>${esc(t.role ?? 'not a member')}</td><td>${t.members}</td><td>${t.pages}</td><td><a href="/stats?team=${encodeURIComponent(t.name)}#your-teams" aria-label="Stats for ${esc(t.name)}">Stats</a></td></tr>`).join('')}</tbody></table></div>`
    : '<p>You aren\'t in a team.</p>'}
<p class="meta">A page given to a team can be edited by its members, and read only by them and admins if it's set so.
${teamHelp} Maintainers manage their team with <code>html-server team</code> or <code>/api/teams</code>.</p>
${users ? `<h2>Users</h2><div class="scroll"><table class="users" aria-label="Users"><thead><tr><th>Name</th><th>Role</th><th>SSO</th><th>Last sign-in</th></tr></thead><tbody>${rows}</tbody></table></div>
<p class="meta">Change roles or delete users with the API (<code>DELETE /api/users/NAME</code>) or <code>html-server</code> on the server.</p>` : ''}
<form method="post" action="/api/oidc/logout"><button type="submit">Sign out</button></form>
<script>(() => {
  const go = document.getElementById('account-token'), msg = document.getElementById('account-msg'), box = document.getElementById('claim-token');
  go.onclick = async () => {
    if (!confirm('Make a new token? Your current one, if you have one, stops working.')) return;
    go.disabled = true; msg.textContent = '';
    try {
      const r = await fetch('/api/me/token', { method: 'POST' });
      const data = await r.json();
      if (!r.ok) throw new Error(data.error || r.statusText);
      box.value = data.token; document.getElementById('account-new').hidden = false; box.select();
    } catch (e) { msg.textContent = e.message; } finally { go.disabled = false; }
  };
  for (const b of document.querySelectorAll('[data-copy]')) {
    b.onclick = async () => {
      const field = document.getElementById(b.dataset.copy);
      field.select();
      try { await navigator.clipboard.writeText(field.value); b.textContent = 'Copied'; } catch { document.execCommand('copy'); }
    };
  }
})();</script></main>`, { frame: false, scripts: ['tables.js'] });
}

/** Something stopped a claim (the wrong GitHub account, a sign-in from another browser): what, and what to do. */
export function claimProblemPage(title, text) {
  return shell('Your token · HTML Server', `${topBar(null, { sidebar: false })}<main id="main-content" class="wrap claim"><h1>${esc(title)}</h1><p>${esc(text)}</p></main>`, { frame: false });
}

/** What a limited link (/v/<token>) shows in place of its page: that it ran out, or a form for its password. */
export function sharedLinkPage({ title, text, password = false, error = '' }) {
  return shell(`${title} · HTML Server`, `${topBar(null, { sidebar: false })}<main id="main-content" class="wrap claim"><h1>${esc(title)}</h1><p>${esc(text)}</p>
${password ? `<form method="post" class="link-password"><label for="link-password">Password</label> <input id="link-password" name="password" type="password" required autofocus autocomplete="off">
<button type="submit" class="primary">Open the page</button>${error ? ` <span class="err" role="alert">${esc(error)}</span>` : ''}</form>` : ''}</main>`, { frame: false });
}

/** The token, shown this once (POST /api/claim/CODE), with how to use it. */
export function claimedPage({ name, token, server, cli = false, created = false, renamed_from: renamed = null }) {
  return shell('Your token · HTML Server', `${topBar(null, { sidebar: false })}<main id="main-content" class="wrap claim">
<h1>Your token, ${esc(name)}</h1>
${renamed ? `<p>Your account was <strong>${esc(renamed)}</strong>; it's now <strong>${esc(name)}</strong>, your email on GitHub. Your pages came with it.</p>` : ''}
${created ? '<p>Your account is new.</p>' : ''}
<p><strong>Copy it now:</strong> this page won't show it again, and reloading it won't either. Any token you had before no longer works.</p>
<p class="claim-token"><input id="claim-token" readonly value="${esc(token)}" aria-label="Your token" spellcheck="false">
<button type="button" id="claim-copy">Copy</button></p>
<h2>Use it</h2>
<ul>
<li><strong>In this browser</strong>, for Upload, comments and the rest: <button type="button" id="claim-here">Sign in here</button> <span id="claim-done" class="meta" role="status"></span></li>
<li><strong>The command line:</strong> install it with <code>${esc(cliInstall(server, cli))}</code> (Node.js 24 or newer), then run <code>html-server login</code>, give it <code>${esc(server)}</code>, and paste the token. MCP uses the same login.</li>
<li><strong>Scripts:</strong> keep it in a secret store and send it as <code>Authorization: Bearer &lt;token&gt;</code>.</li>
</ul>
<script type="module">import { browserSignIn } from '/_static/signin.js';
(() => {
  const box = document.getElementById('claim-token'), done = document.getElementById('claim-done');
  document.getElementById('claim-copy').onclick = async (e) => {
    box.select();
    try { await navigator.clipboard.writeText(box.value); e.target.textContent = 'Copied'; } catch { document.execCommand('copy'); }
  };
  document.getElementById('claim-here').onclick = () => {
    const saved = browserSignIn().save(box.value);
    done.textContent = saved ? 'Signed in.' : "This browser won't keep it; copy it instead.";
  };
})();</script></main>`, { frame: false });
}

/**
 * About HTML Server, as Markdown: why HTML (Thariq Shihipar's essay), why a server for it,
 * and the effective-html skills the gallery's examples were made with, listed from SKILLS
 * so the table can't drift. Served at /about (and /about.md), linked from the top bar.
 */
export function aboutMarkdown() {
  const ESSAY = 'https://claude.dev/blog/using-claude-code-the-unreasonable-effectiveness-of-html/';
  const skills = SKILLS.map((s) => `| [${s.name}](${SKILLS_REPO}/tree/main/skills/${s.name}) | ${s.use} | ${
    s.examples.map(([f, label]) => `[${label}](/gallery/${f})`).join(' · ')} |`).join('\n');
  return `HTML Server hosts the pages you and your AI agents make (HTML pages, Markdown notes and
Jupyter notebooks), gives each one an address, and keeps every version. It's open source,
MIT-licensed: [${REPO_URL.replace('https://', '')}](${REPO_URL}).

## Why HTML

In [The unreasonable effectiveness of HTML](${ESSAY}) (claude.dev, May 2026), Thariq Shihipar
suggests one change of habit: when you ask Claude Code for a plan, a spec, a review or a
report, ask for an HTML file instead of Markdown. His reasons, briefly:

- **Long Markdown goes unread.** A plan hundreds of lines long gets skimmed at best; a page
  with sections, tabs and a diagram gets read.
- **HTML carries more:** tables, figures, real diagrams, options side by side, code and
  controls, where Markdown falls back on ASCII boxes.
- **Hand-editing matters less now.** Markdown's strength was being easy to edit by hand,
  which counts for less when the agent drafts and revises.
- **A page can answer back.** Sliders, toggles and copy buttons let the reader adjust a
  choice and hand it straight back to the agent.
- **It's worth the tokens.** HTML costs more to generate, and he finds the gain in quality,
  and in how much gets read, worth it.

The gallery has [a one-page summary](/gallery/featured-unreasonable-effectiveness-of-html.html),
with an example of each kind of page the essay describes. Read the essay itself for his.

## Why a server

An HTML file on your laptop is easy to make and hard to share: it has no address and no
history, and nobody else can find it. HTML Server gives each page:

- **An address** to send, public or private (a private page has a share link).
- **Every version,** with visual comparisons, file diffs, restore and comments.
  Open History to compare two designs side by side, toggle between them or drag a slider.
- **Search, links and a graph** across everything: backlinks, hover previews and each
  page's local graph, so pages find each other.
- **Many ways in:** **Upload** in the browser, the \`html-server\` command line, Claude and
  other AI apps [over MCP](/docs/mcp), and the [HTTP API](/docs/api). See [Docs](/docs).

## Making good pages: effective-html

[effective-html](${SKILLS_REPO}) (MIT) is a set of agent skills for pages like these. Each
example in the [Gallery](/gallery) made with one says so at the top, linked to its skill.

| Skill | What it makes | Examples |
| --- | --- | --- |
${skills}
`;
}

const TOOL_SECTIONS = [
  ['Find pages and server info', ['list_pages', 'search_pages', 'get_page', 'search_docs', 'server_info']],
  ['Publish and manage versions', ['publish_page', 'patch_page', 'get_evidence_guide', 'publish_trace', 'duplicate_page', 'page_history', 'diff_versions', 'restore_version']],
  ['Edit a published folder', ['list_bundle_files', 'read_bundle_file', 'apply_bundle_changes']],
  ['Organize pages', ['move_pages', 'list_categories', 'set_page_category', 'tag_pages', 'feature_page']],
  ['Share pages', ['list_collaborators', 'set_collaborator', 'revoke_collaborator', 'list_teams', 'set_page_visibility', 'get_share_link', 'rotate_share_link', 'list_share_links', 'create_share_link', 'revoke_share_link']],
  ['Manage assets', ['list_assets', 'upload_asset', 'delete_asset']],
  ['Record and manage runs', ['add_run', 'list_runs', 'get_run', 'set_run_visibility', 'delete_run']],
  ['Review comments', ['mark_reviewed', 'get_open_feedback', 'list_comments', 'list_open_comments', 'add_comment', 'resolve_comment', 'reopen_comment']],
  ['Suggest edits to documents', ['suggest_edits', 'get_suggestions']],
  ['Read and change sheets', ['read_sheet', 'edit_sheet']],
  ['Maintain living artifacts', ['set_maintenance', 'list_stale_pages', 'get_maintenance', 'propose_update']],
  ['Work with page types', ['list_page_types', 'get_page_type', 'publish_page_type', 'create_from_type', 'get_page_content', 'update_page_content']],
  ['Read and write page data', ['get_page_data', 'set_page_data', 'delete_page_data']],
  ['Trash and restore pages', ['trash_page', 'list_trash', 'restore_page']],
];

// Reading order is independent of route matching priority. Aliases and verbs sharing
// a handler stay together.
const ENDPOINT_SECTIONS = [
  ['Browsing and search', ['gallery', 'list', 'search', 'random', 'graphData']],
  ['Publishing and versions', ['uploadPlan', 'put', 'publish', 'putBundle', 'readBundle', 'patchBundle', 'source', 'patchPage', 'describe', 'duplicate', 'setMade', 'history', 'raw', 'diff', 'restoreVersion']],
  ['Viewing and sharing', ['render', 'preview', 'renderShare', 'visibility', 'rotateShare', 'collaborators', 'invitees', 'setCollaborator', 'revokeCollaborator', 'shareLinks', 'createShareLink', 'revokeShareLink']],
  ['Folders, tags and pins', ['folder', 'folders', 'movePages', 'syncLookup', 'syncMoves', 'tags', 'tagPages', 'categories', 'setCategories', 'setCategory', 'pinPages', 'pin', 'unpin']],
  ['Reading history and favorites', ['recentPage', 'recent', 'clearRecent', 'pinMine', 'unpinMine', 'hearts', 'heart', 'unheart']],
  ['Notifications', ['notifications', 'markNotifications']],
  ['Trash and recovery', ['trashPage', 'delete', 'restore']],
  ['Page types and content', ['types', 'type', 'putType', 'content', 'putContent']],
  ['Page data and live rooms', ['data', 'setData', 'deleteData', 'roomTicket']],
  ['Assets', ['assets', 'putAsset', 'assetFile', 'deleteAsset']],
  ['Skill versions and access', ['enableSkill', 'disableSkill', 'promoteSkill', 'unpromoteSkill', 'skills', 'skill', 'skillSource', 'recordSkillRun']],
  ['Prompts, skills and runs', ['runPage', 'runs', 'addRun', 'run', 'runFile', 'shareRun', 'deleteRun']],
  ['Reviews and comments', ['review', 'reviewChanges', 'markReviewed', 'comments', 'openComments', 'openFeedback', 'addComment', 'resolveComment', 'deleteComment']],
  ['Suggested edits', ['suggestions', 'suggest', 'decideSuggestions']],
  ['Sheets', ['cells', 'changeCells']],
  ['Living artifacts', ['stalePages', 'getMaintenance', 'setMaintenance', 'removeMaintenance', 'proposeUpdate', 'proposalPreview', 'decideUpdate', 'makeMaintenanceToken', 'revokeMaintenanceToken']],
  ['Stats and usage', ['stats', 'statsData', 'outcomesData', 'teamOutcomesData', 'views', 'usageData', 'personData']],
  ['Webhooks', ['webhooks', 'addWebhook', 'testWebhook', 'deleteWebhook']],
  ['Teams and access', ['listTeams', 'createTeam', 'team', 'setTeamMember', 'removeTeamMember', 'deleteTeam', 'pageTeam', 'folderTeam', 'adoptFolder']],
  ['Users and tokens', ['account', 'me', 'rotateOwnToken', 'listUsers', 'createUser', 'resetToken', 'deleteUser']],
  ['Sign-in and claim links', ['oidcLogin', 'oidcCallback', 'oidcLogout', 'claimLink', 'claimPage', 'claim', 'claimCallback']],
  ['Server and CLI', ['health', 'cliInfo', 'cliLatest']],
  ['Docs and examples', ['docs', 'mcpDocs', 'apiDocs', 'guideDocs', 'searchDocs', 'docsSource', 'llmsTxt', 'about', 'examples', 'example']],
];

// The index and its tables always agree. New tools and routes stay visible until grouped.
function referenceTables(items, { sections, key, fallback, columns, cells, level = 4 }) {
  const pending = Map.groupBy(items, key);
  const groups = sections.map(([title, names]) => {
    const rows = names.flatMap((name) => pending.get(name) ?? []);
    for (const name of names) pending.delete(name);
    return [title, rows];
  }).filter(([, rows]) => rows.length);
  if (pending.size) groups.push([fallback, [...pending.values()].flat()]);
  const line = (values) => `| ${values.map((v) => v.replace(/\|/g, '\\|').replace(/\n/g, ' ')).join(' | ')} |`;
  const header = `${line(columns)}\n${line(columns.map(() => '---'))}`;
  const links = groups.map(([title]) => `- [${title}](#${headingId(title)})`).join('\n');
  const tables = groups.map(([title, rows]) => `${'#'.repeat(level)} ${title}

${header}
${rows.map((row) => line(cells(row))).join('\n')}`).join('\n\n');
  return `${links}\n\n${tables}`;
}

const toolTables = (tools, level) => referenceTables(tools, {
  sections: TOOL_SECTIONS, key: (t) => t.name, fallback: 'Other tools', level,
  columns: ['Tool', 'Title', 'What it does'],
  cells: ({ name, title, description }) => {
    const label = title || name[0].toUpperCase() + name.slice(1).replaceAll('_', ' ');
    return [`\`${name}\``, label, description.split(/(?<=\.)\s/)[0]];
  },
});
const endpointTables = (routes, level) => referenceTables(routes.filter((r) => r.doc), {
  sections: ENDPOINT_SECTIONS, key: (r) => r.handler, fallback: 'Other endpoints', level,
  columns: ['Method', 'Path', 'Who', 'What'],
  cells: (r) => [r.method, `\`${r.label}\``, r.who, r.doc],
});

// The static docs site has no account page or index of pages to link to.
const ACCOUNT = () => (isStaticSite() ? 'Account' : '[Account](/account)');
const MCP_ADD = 'claude mcp add html-server -- html-server mcp';
const MCP_SETUP = `\`\`\`sh
${MCP_ADD}
\`\`\`

Other apps take the same command in their MCP settings:

\`\`\`json
{ "mcpServers": { "html-server": { "command": "html-server", "args": ["mcp"] } } }
\`\`\``;
const MCP_SKILLS = `Use [Claude Code 2.1.331 or newer](https://code.claude.com/docs/en/mcp#use-skills-from-mcp-servers) in an interactive session.
Sign in to the CLI and this site with the same HTML Server account. Add the server as
\`html-server\` with the command above. If it already exists, reconnect it in \`/mcp\`
after installing a new CLI or changing your skills. Your organization may restrict MCP skills.

Two commands ship with the CLI. You can inspect both under **Artifacts → Skills**.

- \`/html-server:publish-analysis\` checks calculations and publishes an HTML report with evidence.
- \`/html-server:address-feedback\` checks open threads, previews a fix and replies on the original review.

To add your own, create a single Markdown skill with a YAML header and instructions.

\`\`\`md
---
name: launch-check
description: Evaluate a launch decision from an experiment readout.
---

Check the primary metric and guardrails. Explain what would change the decision.
\`\`\`

Select a version, choose **Enable in Claude**, and review the exact instructions before confirming.
Only enable sources you trust. New edits leave your version pinned. Use **Switch** or **Disable**
to change it. Reconnect in \`/mcp\` and run \`/html-server:launch-check\`. The prefix follows your MCP server name.

Owners can **Compare runs**, **Promote** a version for readers, roll back to the previous
recommendation or clear it to show the latest by default. A version link always opens that version.
Each person's Claude selection stays independent.

Choose **Copy run prompt** on an enabled skill and append your task in Claude Code.
The prompt supplies the exact version identifier and asks for a private run.
When using a skill to produce your own page, pass its exact \`skill_uri\` to \`publish_page\` or
\`patch_page\`. This records a private run with the saved version and no trace. For an existing result,
call \`add_run\` with \`skill_uri\` and \`output_page\` containing \`name\`, \`version\` and \`sha256\`.
Built-ins save a private copy of the instructions on first use. Recording requires permission
to comment on the skill. Discovery, reading and dry runs never record usage. If a publish returns
\`run_error\`, check \`list_runs\` and retry only \`add_run\` with \`run_input\`.`;

const MCP_NOTES = `**Only \`public: true\` publishes a new MCP page publicly.** A new page with a named or inherited
team defaults to team visibility. Other new pages are private. With no named team, \`public: false\`
keeps a new page owner-private in a team folder.

For an existing folder, start with \`get_open_feedback\` and \`list_bundle_files\`. Read just the
affected path with \`read_bundle_file\` at the listed version. Pass that version as \`base_version\` to
\`apply_bundle_changes\` to publish one version with all other files intact. If another editor
published first, reread and merge. Sending \`files\` to \`publish_page\` replaces the entire folder.

**Living artifacts.** Open **Review → Maintenance** on a page you own. Save a plan and
create a restricted key under **Agent access**. Run a separate MCP client with
\`HTML_SERVER_URL\` and that key as \`HTML_SERVER_TOKEN\`. It can use \`list_stale_pages\`,
\`get_maintenance\` and \`propose_update\` for all your maintained pages, including private
ones. It runs its own checks outside HTML Server. Only you can approve publication in
Review. Treat submitted evidence as the agent’s account of its checks.`;
const apiQuickstart = (base) => `\`\`\`sh
A=${base}
H="Authorization: Bearer $HTML_SERVER_TOKEN"

# upload, or add a version (the URL must end in / so curl appends the file name)
curl -T trip-plan.html -H "$H" -H "X-Note: first draft" $A/api/artifacts/

# a Markdown note works the same way
curl -T weekly-review.md -H "$H" $A/api/artifacts/

# view it, search, read it as text, trash, then delete for good
open $A/pages/trip-plan
curl "$A/api/search?q=shelling"
curl "$A/pages/trip-plan?format=md"            # the page as Markdown
curl -X DELETE -H "$H" $A/api/artifacts/trip-plan.html
curl -X DELETE -H "$H" "$A/api/artifacts/trip-plan.html?purge=1"
\`\`\``;
const apiRules = () => `- **Folders:** publish with \`--folder research\` or \`--name research/report.html\`. Nested URLs open at \`/research/report.html\`; \`/research/\` lists the folder. Use \`mv FROM TO\` or **Move…** to organize pages without losing versions or old links. Use \`sync DIR --migrate-paths\` to migrate old flat sync addresses explicitly.
- **The URL is the file name:** \`trip-plan.html\` is served at \`/pages/trip-plan.html\`, and \`/pages/trip-plan\`
  works too. Names are shared across the whole server: the first user to upload a name owns it.
- **HTML pages, Markdown notes and notebooks:** a \`.md\` upload is a note, rendered in the site's layout, with
  \`[[wikilinks]]\`, frontmatter tags and backlinks; an \`.ipynb\` is a Jupyter notebook, shown with its saved
  outputs. Images and PDFs that notes embed are assets (\`/api/assets\`). A note whose frontmatter names a \`type\` is a
  concept, as in the [Open Knowledge Format](https://okf.md/): its type, description, resource and trust show on the
  page, \`?concept_type=\` filters lists and search, and \`sync\` reads a whole bundle (its \`index.md\` and \`log.md\` apart).
- **anyone\\*** means everyone allowed into the server for public pages, the owner and invited readers for
  private pages, and the owner alone for metadata and history in the trash.
- **Named collaborators.** In Review or the page bar, choose **Share** to invite an existing user to a private page.
  A viewer can read all versions and comments. A commenter can reply and start threads.
  An editor can also publish, restore and tag. Only the owner manages invitations and share links.
  Removing an invitation leaves existing share links intact.
- **Shared with me** (\`?scope=shared\`) lists your private invitations. **Needs my review** (\`?scope=review\`)
  shows the ones you can comment on where someone else published the current version and you have yet to
  comment, reply or choose **Mark reviewed** on that version. Use the same scopes in list and search requests.
- **Teams** are groups of users (\`/api/teams\`, \`html-server team\`). By default, a regular user can create
  a team and becomes its first maintainer. An admin can create a team in either mode and chooses its members.
  With \`html-server config teams admin\`, only admins can create teams.
  Upload with \`?team=NAME\` (a team you're in) and its members can add versions to the page; add
  \`X-Visibility: team\` and only they (and admins) can read it, which **anyone\\*** then means for that page. Members get such a page's
  \`share_url\`, since a browser tab sends no token. Only the owner changes a page's team or visibility.
  A **folder** can be a team's (\`POST /api/folders/team\`, \`html-server team folder\`): only its members make pages there,
  and a page made there starts as the team's. Who reads a page is still the page's own setting, wherever it is moved.
- **Opened from outside the site** (a typed or shared link) or from a card on the home page, an HTML page is
  shown on its own under the page bar (its name with a menu, comments, Share). Opened from the site's other links (sidebar, search, backlinks), or with \`?frame=1\`, it sits in the site's frame
  (sidebar, title bar, graph, backlinks), sized to the page; ⌘K inside the page opens search, and links it
  follows open in the tab. Iframes, curl and other clients always get the page itself, as does \`?raw=1\`.
- **Editing a note in the browser:** \`/review/<name>?edit=1\` (the note's **Edit** link). It saves with \`?base=n\`, so a save
  made meanwhile is never overwritten; \`POST /api/artifacts/<name>/preview\` renders a draft without storing it.
- **Page data:** an HTML page with \`<meta name="html-server-data" content="">\` gets \`window.htmlServer.data\` and keeps
  what its readers do: \`mine\` (a reader's own), \`each\` (every reader's own, read by all: votes, sign-ups) and \`shared\`
  (one value for everyone). \`/api/artifacts/<name>/data\` reads and writes it from outside the page; it works under the page bar
  and in the site's frame, where the site's page asks the API for the sandboxed one.
- **Page types** (\`GET /api/types\`: slides, dashboard, sheet, sql, trace, whiteboard) are ready-made pages that draw a JSON document, their content.
  \`PUT /api/artifacts/<name>/content\` with \`{"type": "slides", "content": {...}}\` makes the page; the same without
  \`type\` gives it new content as its next version. Content a type doesn't draw is refused, naming the place.
  \`PUT /api/types/<name>\` with \`{"template": "...", "definition": {...}}\` publishes a type of your own as a type page;
  pages made from it keep the version they were made with until sent with \`"type_version": "latest"\`.
- **Duplicate** a page you can read into a private page of your own (\`POST /api/artifacts/<name>/duplicate\`, \`html-server cp\`,
  \`duplicate_page\`): v1 is its latest version; history, comments and views stay with the original.
- **Artifacts** uses a page's \`<meta name="description">\` and \`<meta name="category">\` for its card text and
  category on [the home page](/).
- **Editing:** by default only a page's owner adds versions. On a server with open editing
  (\`html-server config editing open\`), anyone signed in can add or restore versions of public pages; a page given
  to a team takes versions from its members either way. Only the owner trashes, deletes, moves or changes visibility.
  Every version records who uploaded it. Use \`?base=n\` to require an existing page at version n or
  \`?base=0\` to create a new page only. Each page's versions are listed at \`/history/<name>\`.
- **Lifecycle:** active → trashed → purged, or trashed → active again. A trashed page can't take new versions,
  and only trashed pages can be purged; anything else returns 409 with the allowed actions.
- **Pages run in a sandbox:** their JavaScript works, but it can't use browser storage or call this API. Links
  they open in a new tab load as ordinary tabs. \`html-server serve --sandbox-allow PERMISSION\` adds permissions.
- **Errors** are JSON: \`{"error": "..."}\`. Max ${+(MAX_BODY_BYTES / (1024 * 1024)).toFixed(1)} MB per upload. Reserved
  names: ${[...RESERVED_SLUGS].sort().map((x) => `\`${x}\``).join(', ')}.`;

/**
 * The docs, as Markdown: how to use HTML Server from the command line, from AI apps over
 * MCP, and over HTTP. Built from the same sources the code uses (the CLI's usage text,
 * the MCP tools, the ROUTES table), so it can't drift. /docs.md is all of it, for agents and
 * for anyone who wants the source. `summary`: as /docs shows it, with MCP and the HTTP API in
 * brief and the rest on their own pages (mcpMarkdown, apiMarkdown).
 */
export function docsMarkdown(base, routes, { tools = [], cliHere = false, summary = false } = {}) {
  const cli = usage({ backupDir: '~/.html-server/backups', homeDir: '~/.html-server' }).split('\n').slice(2).join('\n');
  return `# Docs

[HTML Server v${VERSION}](${RELEASE_URL}) hosts, versions, searches and links HTML pages and Markdown notes.
There are four ways in: the [browser](#browser), the [command line](#command-line), [AI apps over MCP](/docs/mcp) and the [HTTP API](/docs/api). Source,
changelog and every release: [${REPO_URL.replace('https://', '')}](${REPO_URL}). The reference on one page, as Markdown: [/docs.md](/docs.md).

## Guide

${guideSections().map((s) => `- **${s.title}:** ${s.pages.map((p) => `[${p.title}](${p.url})`).join(', ')}`).join('\n')}

## Browser

On **Artifacts**, press **Upload** or drop files onto the page. Upload HTML, Markdown or a notebook to publish an
artifact. Upload the same file again to add a version. Images and PDFs become assets that notes embed by name.
Paste your token the first time. The browser keeps it for this site and sends the same requests as
\`html-server put\` and \`PUT /api/assets/<name>\`.

Drop a **CSV, JSON or Parquet** file on the home page or **Artifacts**, or choose **Analyze data → Try sample data**.
Your browser profiles the file locally. Select a column, drag across histogram bars or a scatterplot,
or search in **Data preview**. The whole report follows your selection. **Data quality** opens rows
with missing values, duplicates or outliers.

**Publish report** lets you preview or download a standalone HTML file before sharing it.
The default private summary includes column names, counts, distributions, correlations and
exact numeric and date statistics. Check for sensitive information. Select **Include raw data**
only if readers should be able to extract every column of the selected rows.

Choose **Publish a folder** inside Upload for a static site with a root index.html. Each publish keeps a complete version of the site and its files. On a public page, **Copy embed** copies an iframe that follows the latest version or stays fixed at the version you choose.

## Prompts and skills

Choose **Artifacts → Prompts → New prompt** or **Skills → New skill** to write Markdown.
You can also use **Upload** and choose the type beside a Markdown file. New \`SKILL.md\` and
\`PROMPT.md\` files are recognized automatically. Keep multiple skills in separate folders.

Select the version you used and choose **Add run**. Upload or paste the output, a text or
JSON trace, or both. **Link pages** can attach the exact version of a second instruction
or an output page you own. **Compare runs** shows results side by side with the source diff.

Runs start private. Remove secrets before uploading. Sharing a run exposes the outputs
and note to current readers of all linked pages, including guests if all become public.
The trace requires a separate opt-in. A share link to the page alone never includes runs.
Contributing requires permission to comment on the prompt or skill.

\`\`\`sh
html-server put question.md --kind prompt --private
html-server runs add question.md --at 1 --trace events.jsonl --output decision.md
html-server runs ls question.md --at 1 --json
\`\`\`

Over MCP, use \`publish_page\` with \`kind\` and \`markdown\`. Pass the exact name and version
to \`add_run\` along with \`outputs\` or \`trace\`. Each file takes a name and either text
\`content\` or \`base64\`. Use \`list_runs\` to discover runs and \`get_run\` to request a file.

## Command line

Install it (Node.js 24 or newer${cliHere && !isStaticSite() ? '; from this server, the version it runs' : ''}), sign in once, and publish:

\`\`\`sh
${cliInstall(base, cliHere && !isStaticSite())}
html-server login --url ${base}      # asks for your token, checks it, saves it
html-server put trip-plan.html "first draft"
\`\`\`

Every command (\`html-server help COMMAND\` shows one):

\`\`\`text
${cli}
\`\`\`

${summary ? `## MCP: Claude and other AI apps

\`html-server mcp\` lets Claude Code, Claude Desktop, Cursor and other MCP apps publish, read and review pages here.
With the command line installed and signed in:

\`\`\`sh
${MCP_ADD}
\`\`\`

**[Connect your agent](/docs/mcp)** has the setup for each app, prompts to try and all ${tools.length} tools.

## HTTP API

Everything here is also an HTTP request with a bearer token: publish, search, comment, share, and hear about it by webhook.

\`\`\`sh
curl -T trip-plan.html -H "Authorization: Bearer $HTML_SERVER_TOKEN" ${base}/api/artifacts/
\`\`\`

**[Use the API](/docs/api)** has a quickstart, the rules pages follow and every endpoint.
` : `## MCP: Claude and other AI apps

\`html-server mcp\` runs HTML Server as an MCP server, so Claude Code, Claude Desktop, Cursor and other MCP
clients can publish and manage pages. The app starts it; it uses the server and token the CLI is signed in to.

${MCP_SETUP}

${MCP_NOTES}

### Skills over MCP

${MCP_SKILLS}

### Tools

${toolTables(tools, 4)}

## HTTP API

### Quickstart

${apiQuickstart(base)}

### Rules

${apiRules()}

### Endpoints

${endpointTables(routes, 4)}
`}`;
}

/** /docs/mcp: connecting an AI app, from installing the command line to the tools it gets. */
export function mcpMarkdown(base, { tools = [], cliHere = false } = {}) {
  const here = cliHere && !isStaticSite();
  return `# Connect your agent

Let Claude Code, Claude Desktop, Cursor or another MCP app publish pages, read them, answer comments
and propose updates. It works as you, with your token, and can do what you can do.

**It runs on your computer.** Your app starts \`html-server mcp\`, which talks to ${base} for you.
There is no address to paste into an app that only takes a remote MCP server's URL.

## Set up

**1. Install the command line** (Node.js 24 or newer${here ? '; from this server, the version it runs' : ''}):

\`\`\`sh
${cliInstall(base, here)}
\`\`\`

**2. Sign in.** Your token comes from your ${ACCOUNT()} page if you use single sign-on, or else from
the server's admin. This asks for it, checks it and saves it:

\`\`\`sh
html-server login --url ${base}
\`\`\`

**3. Add it to your app.** In Claude Code:

${MCP_SETUP}

If a desktop app can't find the command, use the full path that \`which html-server\` prints.

**4. Check it.** Ask your agent: *Which HTML Server am I connected to, and who am I there?*

## Try asking

- *Turn this analysis into a page on HTML Server and give me the link. Keep it private.*
- *Find our pages about onboarding and summarize what they disagree on.*
- *Read the open feedback on my pages, fix what you can, publish new versions and reply to each comment.*
- *Compare the last two versions of the weekly report and tell me what changed.*

## Good to know

${MCP_NOTES}

## Skills over MCP

${MCP_SKILLS}

## Tools

${toolTables(tools, 3)}
`;
}

/** /docs/api: the HTTP API, from the first request to every endpoint. */
export function apiMarkdown(base, routes) {
  return `# Use the API

Publish, search, read, comment and share with plain HTTP requests. The command line and the MCP tools use this same API.

Reading public pages needs no token${isStaticSite() ? '' : ', unless the server asks everyone to sign in'}. For the rest, send yours as \`Authorization: Bearer <token>\`. It comes from
your ${ACCOUNT()} page if you use single sign-on, or else from the server's admin. Keep it out of pages and repositories.

## Quickstart

With your token in \`HTML_SERVER_TOKEN\`:

${apiQuickstart(base)}

## For agents and automation

- **Pages as Markdown:** add \`?format=md\` to a page's address, or send \`Accept: text/markdown\`.
- **What's here:** ${isStaticSite() ? '`/llms.txt`' : '[/llms.txt](/llms.txt)'} lists the pages you may read, each linked as Markdown.
- **These docs as Markdown:** [/docs/api.md](/docs/api.md), or the whole reference at [/docs.md](/docs.md).
  Add \`.md\` to a guide page's address for its Markdown. \`/api/docs/search?q=\` searches all of them.
- **Webhooks:** an admin can have the server tell Slack, Discord, ntfy or any address when a page is published,
  commented on or opened by a limited link. See [Webhooks](#webhooks).
- **AI apps:** [connect your agent](/docs/mcp) over MCP instead of writing requests.

## Rules

${apiRules()}

## Endpoints

${endpointTables(routes, 3)}
`;
}

/**
 * Where a heading of the full docs is now, for those /docs itself only summarizes:
 * {id: address}. So an old link to /docs#endpoints still arrives (markdownPage's `moved`).
 */
export function movedDocs(base, routes, options) {
  const ids = (md) => [...renderMarkdown(md, {}).matchAll(/<h[2-6] id="([^"]+)"/g)].map(([, id]) => id);
  const here = new Set(ids(docsMarkdown(base, routes, { ...options, summary: true })));
  const moved = {};
  for (const [path, md] of [['/docs/mcp', mcpMarkdown(base, options)], ['/docs/api', apiMarkdown(base, routes)]]) {
    for (const id of ids(md)) if (!here.has(id)) moved[id] ??= `${path}#${id}`;
  }
  return moved;
}

// A link to a heading that moved to another page (`moved`: {id: address}) goes on to it.
const movedScript = (moved) => `<nav hidden data-moved>${Object.entries(moved).map(([id, url]) => `<a data-id="${esc(id)}" href="${esc(url)}"></a>`).join('')}</nav>
<script>(()=>{const go=()=>{const id=location.hash.slice(1),a=id&&!document.getElementById(id)&&document.querySelector('[data-moved] [data-id="'+CSS.escape(id)+'"]');if(a)location.replace(a.href)};addEventListener('hashchange',go);go()})()</script>`;

/**
 * A Markdown document the server itself publishes (the API docs), in the site's note
 * layout: the sidebar, the document, its contents on the right, and a copy-source button.
 * `source`: what that button copies, when it is more than the page shows. `moved`: headings now elsewhere.
 * `render`: for a document whose links need resolving (the guide's).
 */
export function markdownPage({ title, md, source = md, active, sourceUrl, explorer, moved, render = renderMarkdown }) {
  const html = render(md, { title });
  const toc = [...html.matchAll(/<h([234]) id="([^"]+)">([\s\S]*?)<\/h\1>/g)]
    .map(([, d, id, inner]) => `<li class="d${d}"><a href="#${esc(id)}">${inner.replace(/<[^>]+>/g, '')}</a></li>`);
  return shell(`${title} · HTML Server`, `${siteNav(active, { explorer })}<main id="main-content" class="center note doc">
<h1 class="article-title">${esc(title)}</h1>
<p class="content-meta">HTML Server v${esc(VERSION)} · <a href="${esc(sourceUrl)}">Markdown</a></p>
<p class="page-actions">${copyButton()}</p>
<article class="content">${html}</article></main>
<aside class="sidebar right" aria-label="On this page">${toc.length > 1 ? `<details class="toc" open><summary><h2>Table of Contents</h2>${ICONS.chevron}</summary><ul>${toc.join('')}</ul></details>` : ''}</aside>
${sourceData(source)}${inlined().copy}${tableScript(html)}${moved ? movedScript(moved) : ''}`);
}
