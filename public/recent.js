// Recent pages: what you viewed, the newest pages, your own newest and your pins, all from
// /api/recent as whoever is signed in in this browser. session.js uses these for the menu
// at the top right; as a page's own script, this fills every [data-recent-full] section:
// the lists on /account/recent, and "Pinned by you" on the home page.
import { browserSignIn } from './signin.js';
const auth = browserSignIn();

function ago(t) {
  const s = Math.max(Date.now() / 1000 - t, 0);
  if (s < 3600) return `${Math.max(Math.round(s / 60), 1)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  if (s < 30 * 86400) return `${Math.round(s / 86400)} d ago`;
  return new Date(t * 1000).toLocaleDateString('en-US', { year: 'numeric', month: 'short', day: 'numeric' });
}

/** The small print beside a page, by the list it's in. */
const META = {
  viewed: (p) => (p.viewed_at ? ago(p.viewed_at) : p.slug), // a list from before the cookie kept times
  added: (p) => `${p.owner} · ${ago(p.created_at)}`,
  added_by_you: (p) => ago(p.created_at),
  pinned: (p) => p.slug,
};

/** { viewed, added, added_by_you, pinned }: up to `limit` of each, as this browser's viewer. */
export async function recent(limit, signal) {
  const r = await auth.request(`/api/recent?limit=${limit}`, { signal });
  if (!r.ok) throw new Error(r.statusText);
  return r.json();
}

/** Put `pages` in a <ul>, a link and its small print each. */
export function fill(list, pages, kind) {
  list.replaceChildren(...pages.map((p) => {
    const li = document.createElement('li');
    // A normal link cannot send a saved bearer token. Review authenticates on
    // behalf of the viewer and keeps both user and share tokens out of this list.
    const restricted = p.visibility !== 'public' && !auth.session;
    const href = restricted ? `/review/${p.slug.split('/').map(encodeURIComponent).join('/')}`
      : /\.(md|markdown|ipynb)$/i.test(p.slug) ? p.url : `${p.url}?bar=1`;
    const a = Object.assign(document.createElement('a'), { href, textContent: p.title || p.slug });
    a.target = '_top';
    li.append(a, Object.assign(document.createElement('span'), { className: 'meta', textContent: META[kind](p) }));
    return li;
  }));
}

const sections = [...document.querySelectorAll('[data-recent-full]')];
const box = document.getElementById('q');
let asked = 0, data = null;

function sync() {
  for (const s of sections) {
    const n = s.querySelector('ul').children.length;
    const empty = s.querySelector('.empty');
    if (empty) empty.hidden = !data || n > 0;
    if ('hideEmpty' in s.dataset) s.hidden = !n || ('hideSearching' in s.dataset && !!box?.value.trim());
  }
}

async function load() {
  const mine = ++asked;
  let next;
  try { next = await recent(Number(document.body.dataset.recentLimit) || 50); } catch { return; }
  if (mine !== asked) return;
  data = next;
  for (const s of sections) fill(s.querySelector('ul'), data[s.dataset.recentFull] ?? [], s.dataset.recentFull);
  sync();
}

if (sections.length) {
  box?.addEventListener('input', sync);
  auth.subscribe(() => {
    data = null;
    for (const s of sections) s.querySelector('ul').replaceChildren();
    sync();
    load();
  });
  // Back from a page (the browser may show this one as it was): that page is now the most recent.
  addEventListener('pageshow', (e) => { if (e.persisted) load(); });
  document.addEventListener('click', async (e) => {
    if (!e.target.closest('[data-clear-recent]')) return;
    if (!confirm('Forget the pages you viewed?')) return;
    await auth.request('/api/recent', { method: 'DELETE' });
    load();
  });
  load();
}
