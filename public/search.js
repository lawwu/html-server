// Search from anywhere, like Quartz: ⌘K or Ctrl+K (or / when not typing), or click the
// top bar's search button. Results come from /api/search as you type; arrows move, Enter
// opens. ⌘/Ctrl+Enter, ⌘/Ctrl-click or a middle click opens the result in a new tab, an HTML
// page on its own (?bar=1) rather than in the site's frame. Where the page can't fetch (some browsers block a sandboxed note's requests), it
// matches titles from the explorer already on the page, and Enter searches everything.
import { browserSignIn } from './signin.js';
import { trapModal } from './modal.js';
import { latestRequest } from './async-state.js';
const auth = browserSignIn();
let releaseFocus;
const trigger = document.querySelector('[data-quick-search]');
let modal, input, list, status, items = [], at = -1, timer, pending = '', lastRead = -Infinity;
const reading = latestRequest();
const cache = new Map(); // anonymous results while the dialog is open
const LIMIT = 12, DOCS_LIMIT = 4;
const inDocs = /^\/docs(\/|$)/.test(location.pathname);

const go = (url) => { try { window.top.location.href = url; } catch { location.href = url; } };
// An HTML page alone; a note has no view but the site's, so it opens as it is.
const alone = (url) => {
  const u = new URL(url, location.href);
  if (u.origin === location.origin && !/\.(md|ipynb)$|^\/docs(\/|$)/i.test(u.pathname)) u.searchParams.set('bar', '1');
  return u.href;
};
const goAlone = (url) => window.open(alone(url), '_blank', 'noopener');
const marked = (s) => {
  // The API brackets matched words: "the [graph] view" → mark them.
  if (!s.includes('[')) return s;
  const frag = document.createDocumentFragment();
  s.split(/(\[[^\]]+\])/).forEach((part) => {
    if (/^\[[^\]]+\]$/.test(part)) { const m = document.createElement('mark'); m.textContent = part.slice(1, -1); frag.append(m); }
    else if (part) frag.append(part);
  });
  return frag;
};

function forget() {
  clearTimeout(timer);
  pending = '';
  reading.cancel(); cache.clear();
  if (modal) { input.value = ''; show([], ''); }
}
auth?.subscribe(forget);
addEventListener('pageshow', (event) => { if (event.persisted) forget(); });

function open() {
  if (modal && !modal.hidden) return;
  const invoker = document.activeElement === document.body ? trigger : document.activeElement;
  if (!modal) {
    modal = document.createElement('div');
    modal.className = 'search-modal';
    modal.innerHTML = '<div class="search-panel" role="dialog" aria-modal="true" aria-label="Search">'
      + '<div class="search-field"><input type="search" placeholder="Search artifacts and docs" aria-label="Search artifacts and docs" autocomplete="off" role="combobox" aria-controls="global-results" aria-expanded="false" aria-autocomplete="list">'
      + '<button type="button" aria-label="Close search" aria-keyshortcuts="Escape">Close</button></div>'
      + '<p class="search-status" aria-live="polite"></p><ul id="global-results" class="search-results" role="listbox" aria-label="Search results"></ul></div>';
    document.body.append(modal);
    input = modal.querySelector('input');
    list = modal.querySelector('ul');
    status = modal.querySelector('.search-status');
    modal.querySelector('button').addEventListener('click', close);
    modal.addEventListener('mousedown', (e) => { if (e.target === modal) close(); });
    input.addEventListener('input', search);
    input.addEventListener('keydown', (e) => {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        if (items.length) select(at < 0 && e.key === 'ArrowUp' ? items.length - 1
          : Math.max(0, Math.min(items.length - 1, at + (e.key === 'ArrowDown' ? 1 : -1))));
      } else if (e.key === 'Enter') {
        e.preventDefault();
        if (items[at] && (e.metaKey || e.ctrlKey)) goAlone(items[at].url);
        else if (items[at]) go(items[at].url);
        else if (input.value.trim()) {
          const path = `/?q=${encodeURIComponent(input.value.trim())}`;
          if (e.metaKey || e.ctrlKey) window.open(path, '_blank', 'noopener'); else go(path);
        }
      }
    });
  }
  modal.hidden = false;
  document.documentElement.classList.add('searching');
  input.value = '';
  releaseFocus = trapModal(modal, close, invoker);
  input.focus();
  input.select();
  show([], '');
}

function close() {
  if (!modal || modal.hidden) return;
  forget();
  modal.hidden = true;
  document.documentElement.classList.remove('searching');
  releaseFocus?.();
  releaseFocus = null;
}

function select(i) {
  list.children[at]?.firstElementChild.setAttribute('aria-selected', 'false');
  at = i;
  const option = list.children[i]?.firstElementChild;
  if (option) {
    option.setAttribute('aria-selected', 'true');
    input.setAttribute('aria-activedescendant', option.id);
    option.scrollIntoView({ block: 'nearest' });
  } else input.removeAttribute('aria-activedescendant');
}

function show(results, message, selectFirst = true) {
  if (status.textContent !== message) status.textContent = message;
  if (!results.length && !items.length) return;
  items = results;
  at = -1;
  input.setAttribute('aria-expanded', String(items.length > 0));
  list.replaceChildren(...results.map((r, i) => {
    const li = document.createElement('li');
    li.setAttribute('role', 'none');
    const a = document.createElement('a');
    a.setAttribute('role', 'option');
    a.setAttribute('aria-selected', 'false');
    a.id = `global-result-${i}`;
    a.tabIndex = -1;
    a.href = r.url;
    a.target = '_top';
    const h = document.createElement('span');
    h.className = 'r-title';
    if (r.page) {
      const docs = document.createElement('span');
      docs.className = 'page-kind';
      docs.textContent = 'Docs';
      h.append(docs, ' ');
    } else if (r.kind === 'prompt' || r.kind === 'skill' || r.kind === 'document' || r.kind === 'sheet') {
      const kind = document.createElement('span');
      kind.className = 'page-kind';
      kind.textContent = r.kind[0].toUpperCase() + r.kind.slice(1);
      h.append(kind, ' ');
    }
    h.append(marked(r.title_highlight || r.title));
    a.append(h);
    if (r.page && r.page !== r.title) {
      const t = document.createElement('span');
      t.className = 'r-tags';
      t.textContent = r.page;
      a.append(t);
    }
    if (r.tags?.length || r.concept_type) {
      const t = document.createElement('span');
      t.className = 'r-tags';
      t.textContent = [r.concept_type, ...(r.tags ?? []).slice(0, 4).map((x) => `#${x}`)].filter(Boolean).join(' ');
      a.append(t);
    }
    if (r.snippet || r.description) {
      const p = document.createElement('span');
      p.className = 'r-snip';
      p.append(marked(r.snippet || r.description));
      a.append(p);
    }
    a.addEventListener('click', (e) => { if (e.metaKey || e.ctrlKey) { e.preventDefault(); goAlone(r.url); } });
    a.addEventListener('auxclick', (e) => { if (e.button === 1) { e.preventDefault(); goAlone(r.url); } });
    li.append(a);
    if (selectFirst) li.addEventListener('mousemove', () => { if (at !== i) select(i); });
    return li;
  }));
  select(selectFirst && results.length ? 0 : -1);
}

// What the line under the box says of an answer: nothing, unless it isn't what was asked for.
const said = (data) => (!data.results?.length ? data.docs?.length ? 'No artifacts match. These are from the docs.' : 'No matches.' : data.match === 'any' ? 'No page has all of these words. These have some of them.' : '');

// Artifacts, then sections of the docs; the docs first when searching from them.
const found = ({ results = [], docs = [] }) => (inDocs ? [...docs, ...results] : [...results, ...docs]);

function search() {
  if (modal.hidden) return;
  const q = input.value.trim();
  if (q && q === pending) return;
  clearTimeout(timer); reading.cancel();
  pending = '';
  if (!q) return show([], '');
  const cached = cache.get(q);
  if (cached) return show(found(cached), said(cached));
  pending = q;
  show([], 'Searching…');
  // Dispatch immediately after a pause. Coalesce bursts without delaying
  // each keystroke another 60 ms or leaving stale results selectable.
  const delay = 60 - (performance.now() - lastRead);
  if (delay > 0) timer = setTimeout(() => run(q), delay);
  else run(q);
}

async function run(q) {
  const request = reading.start();
  lastRead = performance.now();
  try {
    const path = `/api/search?q=${encodeURIComponent(q)}&limit=${LIMIT}&docs=${DOCS_LIMIT}&projection=brief`;
    let r = await (auth?.request ?? fetch)(path, { signal: request.signal });
    if (!request.current) return;
    if (r.status === 401 && auth?.token) r = await fetch(path, { signal: request.signal });
    if (!r.ok) throw Object.assign(new Error(), { status: r.status, retry: Number(r.headers.get('Retry-After')) });
    const data = await r.json();
    if (!request.current) return;
    if (!auth?.signedIn && data.results?.every((hit) => hit.visibility === 'public')) {
      cache.set(q, data);
      if (cache.size > 200) cache.delete(cache.keys().next().value);
    }
    if (auth?.token) for (const page of data.results) {
      if (page.visibility === 'private' || page.visibility === 'team') {
        page.url = '/review/' + page.slug.split('/').map(encodeURIComponent).join('/');
        if (page.kind === 'skill' || page.kind === 'prompt') page.url += '/runs';
        else if (page.kind === 'document') page.url += '?doc=1';
        else if (page.kind === 'sheet') page.url += '?sheet=1';
      }
    }
    show(found(data), said(data));
  } catch (e) {
    if (!request.current) return;
    const hits = titleMatches(q);
    const limit = e.status === 429 ? (e.retry > 0 ? `Search limited. Retry in ${e.retry}s. ` : 'Search limited. ') : '';
    show(hits, limit + (hits.length ? 'Titles only. Use arrows to select a title. ' : '') + 'Press Enter to search all artifacts.', false);
  } finally {
    if (request.current) pending = '';
    request.finish();
  }
}

/** A substring also finds prefixes inside camel case ("flav" → ObsidianFlavoredMarkdown). */
function titleMatches(q) {
  const words = q.toLowerCase().split(/\s+/).filter(Boolean);
  const seen = new Set(), results = [];
  for (const a of document.querySelectorAll('.tree a[href^="/"]')) {
    const url = a.getAttribute('href');
    if (seen.has(url)) continue;
    seen.add(url);
    const title = a.textContent.trim(), lower = title.toLowerCase();
    if (words.every((w) => lower.includes(w))) results.push({ title, url });
    if (results.length === LIMIT) break;
  }
  return results;
}

addEventListener('keydown', (e) => {
  const typing = /^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement?.tagName) || document.activeElement?.isContentEditable;
  if ((e.key === 'k' && (e.metaKey || e.ctrlKey)) || (e.key === '/' && !typing)) {
    // Slash focuses the visible filter. The shortcut advertised in the top bar is global.
    const home = document.getElementById('q');
    e.preventDefault();
    if (e.key === '/' && home?.getClientRects().length && modal?.hidden !== false) { home.focus(); home.select(); } else if (modal && !modal.hidden) close(); else open();
  } else if (e.key === 'Escape') close();
});
trigger?.addEventListener('click', open);
// ⌘K inside an HTML page in the site's frame: the page runs sandboxed, so its key presses
// never reach this window; public/in-frame.js passes that one on.
addEventListener('message', (e) => {
  if (e.data?.htmlServer === 'search' && e.source === document.querySelector('.page-frame')?.contentWindow) open();
});
