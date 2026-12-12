// The heart on a page: a button (.heart, with data-slug) that gives the page the reader's
// heart or takes it back, beside how many the page has. Which pages the reader already
// gave one is asked once; cards that arrive later (live search) are filled in as they come.
import { browserSignIn } from './signin.js';

const auth = browserSignIn();
const buttons = (root = document) => root.querySelectorAll('button.heart[data-slug]');
// The initial list can arrive after a successful click. Retain completed changes
// per account until that read has finished. All copies share the same pending set.
let account;

function paint(b, on, count) {
  b.setAttribute('aria-pressed', String(on));
  b.title = on ? 'Take your heart back' : 'Give this page a heart';
  if (count != null) b.querySelector('.heart-count').textContent = count || '';
}
function mark(slug, count) {
  for (const b of buttons()) {
    const name = b.dataset.slug;
    if (slug && slug !== name) continue;
    b.disabled = account.pending.has(name);
    paint(b, account.mine.has(name), count);
  }
}

async function refresh() {
  const current = account = { mine: new Set(), pending: new Set(), changed: new Set() };
  mark();
  if (!auth.signedIn) return;
  try {
    const r = await auth.request('/api/hearts');
    if (!r.ok) return;
    const { pages } = await r.json();
    if (current !== account) return;
    for (const name of pages) if (!current.changed.has(name)) current.mine.add(name);
    mark();
  } catch { /* a click can still succeed */ }
}

function tell(b, msg) {
  const status = document.querySelector('.page-bar-status') || b.parentElement.querySelector('.heart-say')
    || b.insertAdjacentElement('afterend', Object.assign(document.createElement('span'), { className: 'heart-say meta' }));
  status.setAttribute('role', 'status');
  status.textContent = msg;
  clearTimeout(status.timer);
  status.timer = setTimeout(() => { status.textContent = ''; }, 4000);
}

document.addEventListener('click', async (e) => {
  const b = e.target.closest('button.heart[data-slug]');
  if (!b) return;
  e.preventDefault();
  if (!auth.signedIn) return tell(b, 'Sign in to give a heart');
  const slug = b.dataset.slug, current = account;
  if (current.pending.has(slug)) return;
  current.pending.add(slug);
  const on = !current.mine.has(slug);
  mark(slug);
  try {
    const r = await auth.request(`/api/artifacts/${encodeURIComponent(slug)}/heart`, { method: on ? 'POST' : 'DELETE' });
    if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || 'That didn\'t work');
    const now = await r.json();
    if (account !== current) return;
    current.changed.add(slug);
    if (now.hearted_by_you) current.mine.add(slug); else current.mine.delete(slug);
    mark(slug, now.hearts);
    document.dispatchEvent(new Event('heart-changed'));
  } catch (err) {
    if (current === account && b.isConnected) tell(b, err.message);
  } finally {
    current.pending.delete(slug);
    if (current === account) mark(slug);
  }
});

auth.subscribe(refresh);
refresh();
new MutationObserver((records) => {
  if (records.some((r) => [...r.addedNodes].some((n) => n.nodeType === 1 && (n.matches('button.heart') || n.querySelector('button.heart'))))) mark();
}).observe(document.body, { childList: true, subtree: true });
