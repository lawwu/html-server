// The home page's "Recently viewed" and "Recently added by you": two short lists above the
// cards. The server knows what this browser opened from its `recent` cookie, and whose
// pages are yours from the sign-in, so one request brings both. Shown only on the plain
// home page: a search hides them.
import { browserSignIn } from './signin.js';
const section = document.getElementById('recent');
const box = document.getElementById('q');
const auth = browserSignIn();
let asked = 0;

function ago(t) {
  const s = Math.max(Date.now() / 1000 - t, 0);
  if (s < 3600) return `${Math.max(Math.round(s / 60), 1)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  if (s < 30 * 86400) return `${Math.round(s / 86400)} d ago`;
  return new Date(t * 1000).toLocaleDateString('en-US', { year: 'numeric', month: 'short', day: 'numeric' });
}

function group(title, pages, meta) {
  const el = document.createElement('div');
  el.className = 'recent-group';
  const h = Object.assign(document.createElement('h2'), { className: 'section-title', textContent: title });
  const list = document.createElement('ul');
  for (const p of pages) {
    const li = document.createElement('li');
    // As a card opens it: an HTML page on its own under the page bar, a note in the site's view.
    const a = Object.assign(document.createElement('a'), { href: /\.(md|ipynb)$/i.test(p.slug) ? p.url : `${p.url}?bar=1`, textContent: p.title || p.slug });
    li.append(a, Object.assign(document.createElement('span'), { className: 'meta', textContent: meta(p) }));
    list.append(li);
  }
  el.append(h, list);
  return el;
}

async function load() {
  const mine = ++asked;
  let data;
  try {
    const r = await auth.request('/api/recent');
    if (!r.ok) return;
    data = await r.json();
  } catch { return; }
  if (mine !== asked) return;
  section.replaceChildren(
    ...(data.viewed.length ? [group('Recently viewed', data.viewed, (p) => p.slug)] : []),
    ...(data.added.length ? [group('Recently added by you', data.added, (p) => ago(p.created_at))] : []),
  );
  sync();
}

function sync() { section.hidden = !section.children.length || !!box?.value.trim(); }

if (section) {
  box?.addEventListener('input', sync);
  auth.subscribe(load);
  // Back from a page (the browser may show this one as it was): that page is now the most recent.
  addEventListener('pageshow', (e) => { if (e.persisted) load(); });
  load();
}
