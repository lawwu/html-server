// The gallery: live search (re-fetch the server-rendered cards as you type), sorting
// (the same, re-fetched in the new order) and the grid/list toggle (the same cards,
// styled per layout). Without JS the forms and the links still work.
//
// Each card leads with a live preview, and a preview put back into the document loads
// its page again, so new results never replace the cards on show: those stay where
// they are, take the new highlights, and are reordered (CSS order) or hidden.
import { galleryHref, galleryParams } from './gallery-links.js';
import { privateFrame } from './private-frame.js';
import { openMove } from './move.js';
import { browserSignIn } from './signin.js';
import { bindUpload } from './upload.js';
import './copy.js';
import { latestRequest, singleAction } from './async-state.js';
const auth = browserSignIn();
const box = document.getElementById('q');
const scope = box.form.elements.namedItem('scope')?.value;
const kind = box.form.elements.namedItem('kind')?.value;
const personal = scope || kind;
const prompt = document.getElementById('scope-signin');
const results = document.getElementById('results');
const count = document.getElementById('count');
const toggles = [...document.querySelectorAll('.vt')];
const url = new URLSearchParams(location.search);
const recursive = url.get('recursive') === '1';
const category = url.get('category') || '';
const conceptType = url.get('concept_type') || '';
const team = url.get('team') || ''; // a team's pages: kept through search, sorting, tags and layouts
const BASE = box.form.dataset.base || '/'; // "/" for your pages, "/gallery" for the examples
const PREF = 'artifact_gallery_view';
const SORT_PREF = 'artifact_gallery_sort';
const sortSel = document.getElementById('sort'); // your pages only, not the examples
const reading = latestRequest();
let timer;
// The chosen sort; '' means the default (best match while searching, else recently updated).
let sort = url.get('sort') || '';
const sortFor = (q) => (sort === 'relevance' && !q ? '' : sort); // best match means nothing without a query
// Which page of cards is on show (Previous and Next are plain links); a new search or order starts again at 1.
let page = url.get('page') || '';

const pref = () => { try { return localStorage.getItem(PREF); } catch { return null; } };
// A view in the URL wins (it's a shared link); otherwise use this browser's last choice.
let view = [url.get('view'), pref()].find((v) => v === 'grid' || v === 'list') || 'grid';

/** The URL for the current state; grid is the default, so it stays implicit. */
function stateParams(q = box.value.trim(), over = {}) {
  return galleryParams({ q, category, kind, conceptType, team, scope, view, sort, recursive, page }, over);
}
const href = (params) => galleryHref(BASE, params);

// Keep normal, middle and modified clicks identical. Navigation is the browser's job.
const filters = document.getElementById('filters');
for (const event of ['click', 'focusin']) document.addEventListener(event, (e) => {
  for (const menu of document.querySelectorAll('details.filters[open]')) if (!menu.contains(e.target)) menu.open = false;
});
document.addEventListener('keydown', (e) => {
  const menu = e.target.closest('details.filters[open]');
  if (e.key !== 'Escape' || !menu) return;
  menu.open = false;
  menu.querySelector('summary').focus();
});
const depth = document.querySelector('[data-folder-depth]');
function syncLinks(q = box.value.trim()) {
  if (depth) {
    depth.hidden = !!q;
    document.querySelector('[data-folder-search]').hidden = !q;
    depth.href = href(stateParams('', { recursive: recursive ? '' : '1', page: '' }));
  }
  for (const chip of document.querySelectorAll('.chip, .card:not([hidden]) .tags a')) {
    const choice = chip.hasAttribute('data-category') ? { category: chip.dataset.category } : { concept_type: chip.dataset.conceptType };
    chip.href = href(stateParams(q, { ...choice, page: '' }));
  }
  for (const toggle of toggles) toggle.href = href(stateParams(q, { view: toggle.dataset.view }));
  for (const link of results.querySelectorAll('.pager a')) {
    link.href = href(stateParams(q, { page: new URL(link.href).searchParams.get('page') }));
  }
  filters.hidden = !(q || team || category || conceptType);
  filters.querySelector('a').href = href(stateParams('', { team: '', category: '', concept_type: '', page: '' }));
}

/** Show the order in effect, and offer "Best match" only while searching. */
function syncSort(q = box.value.trim()) {
  if (!sortSel) return;
  const best = sortSel.querySelector('option[value="relevance"]');
  best.hidden = best.disabled = !q;
  sortSel.value = sortFor(q) || (q ? 'relevance' : 'updated');
}
const syncUrl = () => { history.replaceState(null, '', href(stateParams())); syncLinks(); };

function setView(v) {
  view = v;
  results.className = v;
  for (const t of toggles) {
    const on = t.dataset.view === v;
    t.classList.toggle('on', on);
    t.setAttribute('aria-current', String(on));
  }
  try { localStorage.setItem(PREF, v); } catch { /* not remembered */ }
  syncUrl();
}

/** Where the cards for a query come from: just the results area of the page. */
function fragmentUrl(q = box.value.trim()) {
  const params = new URLSearchParams({ fragment: '1' });
  if (personal) params.set('filters', '1');
  for (const [k, v] of stateParams(q)) params.set(k, v);
  return `${BASE}?${params}`;
}

// Native lazy loading starts several screens ahead. Keep distant public
// thumbnails inert until they approach the viewport. The private preview
// loader below has its own credential and cancellation lifecycle.
const thumbnail = card => card.querySelector('.thumb iframe') ?? card.querySelector('.thumb template')?.content.firstElementChild;
const deferred = new IntersectionObserver(entries => {
  for (const { target, isIntersecting } of entries) {
    if (!isIntersecting || !target.isConnected) continue;
    deferred.unobserve(target);
    const template = target.querySelector('template');
    if (template) target.replaceChildren(template.content);
  }
}, { rootMargin: '200px' });
function observeThumbnails() {
  deferred.disconnect();
  for (const template of results.querySelectorAll('.card:not([hidden]) .thumb template')) deferred.observe(template.parentElement);
}

// Results already fetched on this visit, so going back to an earlier query (backspace) is instant.
const cache = new Map();
let cached = 0;
function clearCache() { cache.clear(); cached = 0; }
function remember(key, html) {
  if (personal || team || auth.session) return;
  // Keep lightweight version information with the bounded HTML cache. Moves
  // and republishes must still invalidate a query after its frames are evicted.
  const previews = new Map();
  for (const card of results.querySelectorAll('.card:not([hidden])')) {
    const frame = thumbnail(card);
    if (frame?.dataset.created) previews.set(card.dataset.slug, { created: frame.dataset.created, src: frame.getAttribute('src') });
  }
  cached -= cache.get(key)?.html.length || 0;
  cache.set(key, { html, previews });
  cached += html.length;
  for (const [k, h] of cache) { // oldest first
    if (cached <= 4e6 || k === key) break;
    cache.delete(k);
    cached -= h.html.length;
  }
}

/** Lay out a results fragment over the cards on show; returns the line for above them ("812 matches · showing the first 500"). */
// Personal results include account-specific controls, tags and file access.
// Never keep a previous account's cards, or leave hidden previews running.
const previews = latestRequest();
let observer;
function clearPersonal() {
  previews.cancel();
  observer?.disconnect();
  results.replaceChildren();
  for (const filter of document.querySelectorAll('.library-tools details.filters')) filter.remove();
  count.textContent = '';
}
function showPersonal(fragment) {
  clearPersonal();
  const menus = fragment.querySelector('template[data-filters]');
  if (menus) {
    sortSel.form.before(menus.content);
    menus.remove();
  }
  results.append(fragment);
  const request = previews.start();
  observer = new IntersectionObserver((entries, io) => {
    if (!request.current) return;
    for (const { isIntersecting, target } of entries) if (isIntersecting) {
      io.unobserve(target);
      privateFrame(target, target.dataset.privateSrc, { auth, signal: request.signal }).catch(() => {
        if (request.current) target.title = 'Preview unavailable';
      });
    }
  }, { rootMargin: '200px' });
  for (const f of results.querySelectorAll('[data-private-src]')) observer.observe(f);
  if (prompt) prompt.hidden = true;
  count.hidden = false;
  syncLinks();
}

function show(html) {
  const next = document.createElement('template');
  next.innerHTML = html;
  const cardCount = next.content.querySelectorAll('.card').length;
  const label = next.content.querySelector('[data-count]')?.dataset.count;
  if (personal) {
    showPersonal(next.content);
    return label;
  }
  let grid = results.querySelector('.cards');
  if (!grid) results.prepend(grid = Object.assign(document.createElement('div'), { className: 'cards' }));
  const key = (el) => el.dataset.slug || el.dataset.section || '';
  const shown = new Map([...grid.children].map((el) => [key(el), el]));
  const known = new Map(), creations = new Set();
  for (const { previews } of cache.values()) for (const [slug, { created, src }] of previews) {
    known.set(slug, src);
    creations.add(created);
  }
  const parts = (card) => [...card.children].filter((el) => !el.matches('.thumb, .pick')); // all but the preview and the checkbox
  const seen = new Set();
  [...(next.content.querySelector('.cards')?.children ?? [])].forEach((el, i) => {
    let cur = shown.get(key(el));
    const nextPreview = thumbnail(el);
    const previous = known.get(key(el));
    if (previous ? previous !== nextPreview?.getAttribute('src') : creations.has(nextPreview?.dataset.created)) clearCache();
    if (cur && cur.dataset.kind !== el.dataset.kind) {
      cur.replaceWith(el);
      cur = el;
    }
    if (!cur) {
      grid.append(cur = el);
    } else if (el.matches('.card')) {
      cur.classList.toggle('pinned', el.classList.contains('pinned'));
      const preview = thumbnail(cur);
      if (preview && preview.getAttribute('src') !== nextPreview.getAttribute('src')) {
        cur.querySelector('.thumb').replaceWith(el.querySelector('.thumb')); // re-pointing a live iframe would add a Back entry
        clearCache(); // older queries may still describe this page before the change
      }
      const [now, then] = [parts(cur), parts(el)];
      if (now.map((n) => n.outerHTML).join('') !== then.map((n) => n.outerHTML).join('')) { now.forEach((n) => n.remove()); cur.append(...then); }
    }
    cur.hidden = false;
    if (cur.style.order !== String(i)) cur.style.order = i;
    seen.add(cur);
  });
  // Keep the previous set warm for backspacing. Older hidden previews would
  // otherwise keep running indefinitely, even after their HTML left the cache.
  for (const el of shown.values()) {
    if (seen.has(el)) continue;
    if (el.hidden) el.remove(); else el.hidden = true;
  }
  results.querySelector(':scope > .empty')?.remove();
  results.querySelector(':scope > .pager')?.remove();
  const empty = next.content.querySelector('.empty');
  if (empty) results.append(empty);
  const pager = next.content.querySelector('.pager');
  if (pager) results.append(pager);
  observeThumbnails();
  syncLinks();
  syncWelcome();
  return label ?? `${cardCount} match${cardCount === 1 ? '' : 'es'}`;
}

/** Show the cards for what's typed; `fresh` after a change to the pages themselves. */
async function search({ fresh = false, keepPage = false } = {}) {
  clearTimeout(timer);
  if (scope && !auth.signedIn) {
    clearPersonal();
    if (prompt) prompt.hidden = false;
    results.setAttribute('aria-busy', 'false');
    return;
  }
  const request = reading.start();
  const q = box.value.trim();
  if (!keepPage) page = '';
  syncSort(q);
  syncUrl();
  if (fresh) clearCache();
  const key = fragmentUrl(q);
  results.setAttribute('aria-busy', 'true');
  try {
    let html = cache.get(key)?.html;
    if (html == null) {
      const r = await (personal ? auth.request : fetch)(key, { signal: request.signal });
      if (!r.ok || r.redirected) throw Object.assign(new Error(), { status: r.status });
      html = await r.text();
      if (!request.current) return;
    }
    count.textContent = show(html);
    if (!cache.has(key)) remember(key, html);
  } catch (e) {
    if (!request.current) return;
    if (personal) {
      clearPersonal();
      count.hidden = false;
      count.textContent = e.status === 401 ? 'Sign in again to view these pages.' : 'Could not load these pages. Press Enter to retry.';
      if (prompt) prompt.hidden = e.status !== 401;
    } else count.textContent = 'Search failed. Showing previous results. Press Enter to retry.';
  } finally {
    if (request.current) results.setAttribute('aria-busy', 'false');
    request.finish();
  }
}

remember(fragmentUrl(), results.innerHTML); // what's on show now
observeThumbnails();
// Fragments hold the server's heart counts. After a successful click, discard
// older counts and restart any in-flight read that could bring them back.
document.addEventListener('heart-changed', () => {
  clearCache();
  if (reading.pending) search({ keepPage: true });
});
// Cached results show at once; otherwise wait for a pause in typing, but only a short one.
box.addEventListener('input', () => {
  clearTimeout(timer); reading.cancel(); results.setAttribute('aria-busy', 'false'); page = '';
  syncLinks();
  if (cache.has(fragmentUrl())) search(); else timer = setTimeout(search, 60);
});
box.form.addEventListener('submit', (e) => { e.preventDefault(); search(); });
for (const t of toggles) t.addEventListener('click', (e) => {
  if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
  e.preventDefault();
  setView(t.dataset.view);
});
if (view !== results.className) setView(view); else syncLinks();

// Sorting: re-fetch the cards in the new order, and remember the choice in this browser.
sortSel?.addEventListener('change', () => {
  const q = box.value.trim();
  sort = sortSel.value === (q ? 'relevance' : 'updated') ? '' : sortSel.value;
  try { localStorage.setItem(SORT_PREF, sort); } catch { /* not remembered */ }
  search();
});
sortSel?.form.addEventListener('submit', (e) => e.preventDefault());
// A sort in the URL wins (it's a shared link); otherwise this browser's last choice.
if (sortSel && !url.get('sort')) {
  let saved = null;
  try { saved = localStorage.getItem(SORT_PREF); } catch { /* none */ }
  if (saved && saved !== 'relevance' && [...sortSel.options].some((o) => o.value === saved)) { sort = saved; search({ keepPage: true }); }
}

// --- select mode: tag, untag, feature or unfeature many pages at once ---------------
// Use the current browser session or saved token, just like the review page.
const selectBtn = document.getElementById('select');
const bulk = document.getElementById('bulk');
if (selectBtn && bulk) {
  const picked = new Set();
  const msg = document.getElementById('bulk-msg');
  const tagBox = document.getElementById('bulk-tag');
  const signIn = document.getElementById('bulk-signin');
  const tokenInput = signIn.querySelector('input');
  const roleRead = latestRequest();
  const pinButtons = bulk.querySelectorAll('[data-act="pin"], [data-act="unpin"]');
  const showPinButtons = (show) => { for (const button of pinButtons) button.hidden = !show; };
  const writing = singleAction((pending) => {
    bulk.setAttribute('aria-busy', String(pending));
    bulk.querySelectorAll('button, input').forEach((el) => { el.disabled = pending; });
    selectBtn.disabled = pending;
  });

  const say = (text, isError = false) => { msg.textContent = text; msg.classList.toggle('err', isError); };
  const sync = () => {
    if (scope) {
      for (const card of results.querySelectorAll('.card:not([data-role="editor"])')) picked.delete(card.dataset.slug);
      selectBtn.hidden = bulk.hidden && !results.querySelector('.pick');
      bulk.querySelector('[data-act="move"]').hidden = true;
    }
    document.getElementById('bulk-count').textContent = `${picked.size} selected`;
    for (const card of results.querySelectorAll('.card[data-slug]')) {
      const on = picked.has(card.dataset.slug);
      card.classList.toggle('picked', on);
      const box = card.querySelector('.pick input');
      if (box) box.checked = on;
    }
  };
  const setSelecting = (on) => {
    document.body.classList.toggle('selecting', on);
    bulk.hidden = !on;
    selectBtn.setAttribute('aria-pressed', String(on));
    selectBtn.querySelector('span').textContent = on ? 'Cancel' : 'Select';
    if (!on) { picked.clear(); say(''); signIn.reset(); }
    refreshActions();
    sync();
  };
  selectBtn.addEventListener('click', () => setSelecting(!document.body.classList.contains('selecting')));
  // Delegated, because live search adds cards; the selection survives it.
  results.addEventListener('change', (e) => {
    const box = e.target.closest('.pick input');
    if (!box) return;
    box.checked ? picked.add(box.value) : picked.delete(box.value);
    sync();
  });
  new MutationObserver(sync).observe(results, { childList: true, subtree: true });

  // The top bar can use a cached name. Check the current role when Select opens
  // or the credential changes, and leave pinning hidden until it's confirmed.
  async function refreshActions() {
    roleRead.cancel();
    showPinButtons(false);
    signIn.hidden = auth.signedIn;
    if (scope || bulk.hidden || !auth.signedIn) return;
    const request = roleRead.start();
    try {
      const r = await auth.request('/api/me', { signal: request.signal });
      const me = r.ok ? await r.json() : null;
      if (!request.current) return;
      if (r.status === 401) return askToken();
      showPinButtons(me?.is_admin === true);
    } catch { /* other actions still work if the role check fails */ }
    finally { request.finish(); }
  }
  auth.subscribe(() => scope ? setSelecting(false) : refreshActions());
  if (scope) sync();

  async function call(method, path, body) {
    const r = await auth.request(path, {
      method, body: body && JSON.stringify(body),
      headers: body ? { 'Content-Type': 'application/json' } : {},
    });
    const data = await r.json().catch(() => null);
    if (!r.ok) throw Object.assign(new Error(data?.error || r.statusText), { status: r.status });
    return data;
  }

  function askToken() {
    roleRead.cancel();
    showPinButtons(false);
    if (auth.session) return say('Your session expired. Reload to sign in again.', true);
    signIn.hidden = false;
  }
  signIn.addEventListener('submit', (e) => {
    e.preventDefault();
    const token = tokenInput.value.trim();
    if (!token || writing.pending) return;
    signIn.reset();
    say('');
    if (token === auth.token) refreshActions();
    else auth.save(token);
  });

  bulk.addEventListener('click', async (e) => {
    const act = e.target.dataset?.act;
    if (!act || writing.pending) return;
    if (act === 'done') return setSelecting(false);
    if (!picked.size) return say('Select some artifacts first.', true);
    if (act === 'move') return openMove([...picked], () => location.reload());
    if (!signIn.hidden) return tokenInput.focus();
    if (!auth.signedIn) return askToken();
    if ((act === 'add' || act === 'remove') && !tagBox.value.trim()) { tagBox.focus(); return say('Type a tag first.', true); }
    const pages = [...picked];
    await writing.run(async () => {
      try {
        let failures = [];
        if (act === 'add' || act === 'remove') {
          const tag = tagBox.value.trim();
          const { results: out } = await call('POST', '/api/tags', { pages, [act]: [tag] });
          failures = out.filter((r) => r.error).map((r) => `${r.slug}: ${r.error}`);
          say(`${act === 'add' ? 'Tagged' : 'Untagged'} ${out.length - failures.length} of ${out.length}.`);
        } else if (act === 'pin' || act === 'unpin') {
          for (let i = 0; i < pages.length; i += 100) {
            const { results } = await call('POST', '/api/pins', { pages: pages.slice(i, i + 100), pinned: act === 'pin' });
            for (const r of results) if (r.error) failures.push(`${r.slug}: ${r.error}`);
          }
          say(`${act === 'pin' ? 'Featured' : 'Unfeatured'} ${pages.length - failures.length} of ${pages.length}.`);
        }
        if (failures.length) say(`${msg.textContent} Not changed: ${failures.join('; ')}`, true);
      } catch (err) {
        if (err.status === 401) return askToken();
        if (err.status === 403 && (act === 'pin' || act === 'unpin')) showPinButtons(false);
        say(err.message, true);
      } finally { await search({ fresh: true, keepPage: true }); } // include partial successes before a 401
    });
  });
}

if (personal) {
  function refresh() {
    reading.cancel();
    clearPersonal();
    search({ fresh: true, keepPage: true });
  }
  prompt?.querySelector('button').addEventListener('click', (event) => {
    event.stopPropagation();
    if (auth.token) auth.save(''); // the server rejected this token
    const menu = document.querySelector('[data-user-menu]');
    if (menu.querySelector('.user-menu-panel').hidden) menu.querySelector('.user-menu-btn').click();
    menu.querySelector('[data-token-form] input').focus();
  });
  auth.subscribe(refresh);
  addEventListener('pageshow', (event) => { if (event.persisted) refresh(); });
  if (auth.token) refresh();
}

// --- upload: the Upload button, or files dropped anywhere on the page -----------------
// Pages go to this folder (on a folder's page) unless the dialog says otherwise.
function syncWelcome() {
  const hint = results.querySelector('[data-publish-signin]');
  if (hint) hint.hidden = browserSignIn().signedIn;
}
document.getElementById('new-instruction')?.addEventListener('click', async () => {
  const { editSource } = await import('./run-forms.js');
  const { folder, maxBytes } = document.getElementById('upload').dataset;
  editSource({ kind, folder, maxBytes: Number(maxBytes) });
});
const open = bindUpload(() => search({ fresh: true }), kind);
if (open) {
  syncWelcome();
  browserSignIn().subscribe(syncWelcome);
  results.addEventListener('click', (e) => { if (e.target.closest('[data-first-upload]')) open(); });
}
