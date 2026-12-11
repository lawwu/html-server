// The heart on a page: a button (.heart, with data-slug) that gives the page the reader's
// heart or takes it back, beside how many the page has. Which pages the reader already
// gave one is asked once; cards that arrive later (live search) are filled in as they come.
import { browserSignIn } from './signin.js';

const auth = browserSignIn();
const buttons = (root = document) => root.querySelectorAll('button.heart[data-slug]');
let mine = null;

function paint(b, on, count) {
  b.setAttribute('aria-pressed', String(on));
  b.title = on ? 'Take your heart back' : 'Give this page a heart';
  if (count != null) b.querySelector('.heart-count').textContent = count || '';
}
const mark = () => { if (mine) for (const b of buttons()) paint(b, mine.has(b.dataset.slug)); };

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
  if (b.dataset.busy) return;
  b.dataset.busy = '1';
  const slug = b.dataset.slug, on = b.getAttribute('aria-pressed') !== 'true';
  try {
    const r = await auth.request(`/api/artifacts/${encodeURIComponent(slug)}/heart`, { method: on ? 'POST' : 'DELETE' });
    if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || 'That didn\'t work');
    const now = await r.json();
    mine ??= new Set();
    if (now.hearted_by_you) mine.add(slug); else mine.delete(slug);
    for (const x of buttons()) if (x.dataset.slug === slug) paint(x, now.hearted_by_you, now.hearts);
  } catch (err) { tell(b, err.message); } finally { delete b.dataset.busy; }
});

if (auth.signedIn && buttons().length) {
  auth.request('/api/hearts').then((r) => (r.ok ? r.json() : null)).then((got) => {
    if (!got) return;
    mine = new Set(got.pages);
    mark();
    new MutationObserver(mark).observe(document.body, { childList: true, subtree: true });
  }).catch(() => {});
}
