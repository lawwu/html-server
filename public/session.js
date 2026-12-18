// Account controls on trusted site pages. History and pins load on their own pages.
import { browserSignIn } from './signin.js';
import { latestRequest } from './async-state.js';
const auth = browserSignIn();
const checks = latestRequest();
let revision = 0;

function clearMenu(menu) {
  menu.querySelector('[data-token-form] .err').textContent = '';
}

async function refresh() {
  checks.cancel();
  const asked = ++revision;
  const menus = [...document.querySelectorAll('[data-user-menu]')];
  for (const menu of menus) {
    clearMenu(menu);
    menu.querySelector('[data-session-as]').textContent = '';
    menu.querySelector('[data-session-who]').textContent = auth.signedIn ? 'Checking sign-in…' : 'Not signed in';
    menu.querySelector('.user-menu-btn').title = 'Your menu';
    menu.classList.toggle('signed-in', auth.signedIn);
    menu.querySelectorAll('[data-session]').forEach((el) => { el.hidden = !auth.signedIn; });
    menu.querySelectorAll('[data-signed-out]').forEach((el) => { el.hidden = auth.signedIn; });
    menu.querySelectorAll('[data-session-account]').forEach((el) => { el.hidden = !auth.session; });
    // Single sign-on when the server has it; otherwise a token, pasted once and kept in this browser.
    const sso = 'sso' in document.body.dataset;
    const link = menu.querySelector('[data-sign-in]');
    link.hidden = !sso;
    if (sso) link.href = `/api/oidc/login?next=${encodeURIComponent(location.pathname + location.search)}`;
    menu.querySelector('[data-token-form]').hidden = sso;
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
    if (asked !== revision) return;
    for (const menu of menus) menu.querySelector('[data-session-who]').textContent = e.status === 401 ? 'Token not accepted' : 'Could not verify sign-in';
  }
}

function open(menu, on) {
  const panel = menu.querySelector('.user-menu-panel'), btn = menu.querySelector('.user-menu-btn');
  panel.hidden = !on;
  btn.setAttribute('aria-expanded', String(on));
  if (!on) { checks.cancel(); clearMenu(menu); }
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
  checks.cancel();
  err.textContent = '';
  if (!token) return;
  // Checked before it's kept, so a mistyped token doesn't replace a working sign-in.
  const request = checks.start();
  try {
    const r = await auth.request('/api/me', { token, signal: request.signal });
    if (!request.current) return;
    if (!r.ok) {
      err.textContent = r.status === 401 ? "That token isn't accepted." : 'Could not check this token. Try again.';
      return;
    }
    form.reset();
    auth.save(token);
  } catch {
    if (request.current) err.textContent = 'Could not check this token. Try again.';
  } finally { request.finish(); }
});
document.addEventListener('input', (e) => {
  const form = e.target.closest('[data-token-form]');
  if (form) { checks.cancel(); form.querySelector('.err').textContent = ''; }
});
auth.subscribe(refresh);
// Review verifies the account on every visit. Let its module start that
// check before the menu looks up the display name, even on fast loopback.
if (document.body.classList.contains('review-body')) addEventListener('DOMContentLoaded', refresh, { once: true });
else refresh();
