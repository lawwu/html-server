// The menu at the top right of trusted site pages: who is signed in, the pages they viewed
// last, the newest pages and their own pins, then signing in or out. The top bar is a
// caller of sign-in, just like upload, review and stats.
import { browserSignIn } from './signin.js';
import { fill, recent } from './recent.js';
const auth = browserSignIn();
const SHOWN = 5;
let revision = 0;

async function refresh() {
  const asked = ++revision;
  const menus = [...document.querySelectorAll('[data-user-menu]')];
  for (const menu of menus) {
    menu.classList.toggle('signed-in', auth.signedIn);
    menu.querySelectorAll('[data-session]').forEach((el) => { el.hidden = !auth.signedIn; });
    menu.querySelectorAll('[data-signed-out]').forEach((el) => { el.hidden = auth.signedIn; });
    menu.querySelectorAll('[data-session-account]').forEach((el) => { el.hidden = !auth.session; });
    // Single sign-on when the server has it; otherwise a token, pasted once and kept in this browser.
    const sso = 'sso' in document.body.dataset;
    const link = menu.querySelector('[data-sign-in]');
    link.hidden = !sso;
    link.href = `/api/oidc/login?next=${encodeURIComponent(location.pathname + location.search)}`;
    menu.querySelector('[data-token-form]').hidden = sso;
    if (!auth.signedIn) {
      menu.querySelector('[data-session-as]').textContent = '';
      menu.querySelector('[data-session-who]').textContent = 'Not signed in';
    }
    if (!menu.querySelector('.user-menu-panel').hidden) lists(menu);
  }
  if (!auth.signedIn || !menus.length) return;
  try {
    const user = await auth.identity();
    if (asked !== revision || !user) return;
    for (const menu of menus) {
      menu.querySelector('[data-session-as]').textContent = 'Signed in as ';
      const who = menu.querySelector('[data-session-who]');
      who.textContent = user.name;
      menu.querySelector('.user-menu-btn').title = `Signed in as ${user.name}`;
    }
  } catch (e) {
    if (asked !== revision || e.status !== 401) return;
    for (const menu of menus) menu.querySelector('[data-session-who]').textContent = 'Token not accepted';
  }
}

/** Fill the open menu's lists; a list with nothing in it stays hidden. */
async function lists(menu) {
  let data;
  try { data = await recent(SHOWN); } catch { return; }
  for (const section of menu.querySelectorAll('[data-recent]')) {
    const pages = (data[section.dataset.recent] ?? []).slice(0, SHOWN);
    fill(section.querySelector('ul'), pages, section.dataset.recent);
    section.hidden = !pages.length;
  }
}

function open(menu, on) {
  const panel = menu.querySelector('.user-menu-panel'), btn = menu.querySelector('.user-menu-btn');
  panel.hidden = !on;
  btn.setAttribute('aria-expanded', String(on));
  if (on) lists(menu);
}

document.addEventListener('click', (e) => {
  if (e.target.closest('[data-sign-out]')) return auth.signOut();
  const btn = e.target.closest('.user-menu-btn');
  for (const menu of document.querySelectorAll('[data-user-menu]')) {
    const panel = menu.querySelector('.user-menu-panel');
    if (btn && menu.contains(btn)) open(menu, panel.hidden);
    else if (!panel.hidden && !menu.contains(e.target)) open(menu, false);
  }
});
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape') return;
  for (const menu of document.querySelectorAll('[data-user-menu]')) {
    if (menu.querySelector('.user-menu-panel').hidden) continue;
    open(menu, false);
    menu.querySelector('.user-menu-btn').focus();
  }
});
// A click in a page's own frame never reaches this document: losing focus to it closes the menu.
addEventListener('blur', () => { for (const menu of document.querySelectorAll('[data-user-menu]')) open(menu, false); });
document.addEventListener('submit', async (e) => {
  const form = e.target.closest('[data-token-form]');
  if (!form) return;
  e.preventDefault();
  const err = form.querySelector('.err'), token = form.elements.token.value.trim();
  if (!token) return;
  // Checked before it's kept, so a mistyped token doesn't replace a working sign-in.
  const r = await auth.request('/api/me', { token });
  if (!r.ok) { err.textContent = 'That token isn\'t accepted.'; return; }
  err.textContent = '';
  form.reset();
  auth.save(token);
});
auth.subscribe(refresh);
refresh();
