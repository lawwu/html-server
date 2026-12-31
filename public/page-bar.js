// The page bar: what a browser tab shows over an HTML page opened on its own. The page is
// in the iframe under it, sandboxed in an origin of its own, so nothing here (the saved
// token, the menu's actions, the comments) is in its reach.
import { showOrigins } from './run-origins.js';
import { openMove } from './move.js';
import { rememberTrashed } from './last-trash.js';
import { editingAddress } from './page-address.js';
import { browserSignIn, linkToSend } from './signin.js';
import { pageHash, pageQuery } from './view-spec.js';
import { latestRequest, singleAction } from './async-state.js';
import { commentForms, commentList } from './comments.js';

const auth = browserSignIn();
const { slug: SLUG, version, latest } = document.body.dataset;
const N = Number(version), S = encodeURIComponent(SLUG);
const pageUrl = (slug) => `/pages/${slug.split('/').map(encodeURIComponent).join('/')}`;
const $ = (id) => document.getElementById(id);
const status = document.querySelector('.page-bar-status');
const menu = $('page-menu'), menuBtn = $('page-menu-btn'), panel = $('page-comments'), panelBtn = $('page-comments-btn');
const describing = latestRequest(), comments = latestRequest(), identity = latestRequest();
const discussion = commentForms(auth, api, act, { frame: () => document.querySelector('.page-frame') });
function syncControls() {
  for (const el of document.querySelectorAll('#page-menu button, #page-comments button, #page-comments textarea')) {
    el.disabled = writing.pending || (!meta && !!el.closest('#list, #new'));
  }
}
const writing = singleAction(syncControls);
let meta = null, timer;

function say(msg) {
  status.textContent = msg;
  clearTimeout(timer);
  timer = setTimeout(() => { status.textContent = ''; }, 4000);
}

async function api(path, opts = {}) {
  const r = await auth.request(path, { ...opts, headers: opts.body ? { 'Content-Type': 'application/json' } : {} });
  const data = r.headers.get('Content-Type')?.includes('json') ? await r.json() : null;
  if (!r.ok) throw new Error(data?.error || r.statusText);
  return data;
}

// --- the menu ---------------------------------------------------------------------
const show = (act, on) => { const el = menu.querySelector(`[data-act="${act}"]`); if (el) el.hidden = !on; };
/** What this viewer may do, from the API as them: the bar is drawn before anyone has said who they are. */
async function describe() {
  const request = describing.start();
  try {
    const next = await api(`/api/artifacts/${S}?summary=version&v=${N}`, { signal: request.signal });
    if (!request.current) return;
    meta = next;
  } catch { if (request.current) meta = null; }
  if (!request.current) return;
  request.finish();
  $('new').hidden = auth.signedIn && !meta?.can_comment;
  discussion.context(meta, N);
  showOrigins(meta?.produced_by_run ? meta.slug : null, N);
  syncControls();
  const owner = !!meta?.can_move;
  show('pin', meta?.can_feature);
  show('mypin', auth.signedIn && !!meta);
  show('move', owner);
  show('reviewed', meta?.needs_review && N === meta.latest_version);
  show('maintenance', owner);
  $('pending-update')?.remove();
  if (owner && meta.pending_review_url && N === meta.latest_version) {
    const link = document.createElement('a');
    link.id = 'pending-update';
    link.href = meta.pending_review_url;
    link.textContent = 'Review proposed update';
    document.querySelector('.freshness')?.append(link);
  }
  if ($('page-edit-btn')) $('page-edit-btn').hidden = !meta?.can_edit || N !== meta.latest_version;
  show('links', !!meta?.share_url && !!meta?.can_move);
  show('trash', owner);
  show('duplicate', auth.signedIn && !!meta);
  menu.querySelector('[data-owner]').hidden = !owner;
  const pin = menu.querySelector('[data-act="pin"]');
  if (pin && meta) pin.textContent = meta.pinned ? 'Stop featuring' : 'Feature';
  const mine = menu.querySelector('[data-act="mypin"]');
  if (mine && meta) mine.textContent = meta.pinned_by_you ? 'Unpin for me' : 'Pin for me';
}

function openMenu(open) {
  menu.hidden = !open;
  menuBtn.setAttribute('aria-expanded', String(open));
  if (open) menu.querySelector('[role="menuitem"]:not([hidden])')?.focus();
}
menu.addEventListener('click', e => {
  if (e.target.closest('#remix, [data-saved-data], [data-activity]')) openMenu(false);
});
menuBtn.onclick = () => openMenu(menu.hidden);
document.addEventListener('click', (e) => { if (!menu.hidden && !e.target.closest('.page-bar-menu')) openMenu(false); });
// A click in the page lands in its frame, never here: losing focus to it closes the menu.
addEventListener('blur', () => { if (!menu.hidden) openMenu(false); });
menu.addEventListener('keydown', (e) => {
  const items = [...menu.querySelectorAll('[role="menuitem"]')].filter((el) => !el.hidden);
  const at = items.indexOf(document.activeElement);
  if (e.key === 'Escape') { openMenu(false); menuBtn.focus(); }
  else if (e.key === 'ArrowDown') { e.preventDefault(); items[(at + 1) % items.length]?.focus(); }
  else if (e.key === 'ArrowUp') { e.preventDefault(); items[(at - 1 + items.length) % items.length]?.focus(); }
  else if (e.key === 'Home') { e.preventDefault(); items[0]?.focus(); }
  else if (e.key === 'End') { e.preventDefault(); items.at(-1)?.focus(); }
});

async function copyLink(page = meta) {
  const pinned = N !== Number(latest) || new URLSearchParams(location.search).has('v');
  const url = linkToSend(page || { visibility: 'public', url: pageUrl(SLUG) }, pinned ? N : null, { query: pageQuery(location.search), hash: pageHash(location.hash) });
  try { await navigator.clipboard.writeText(url); say('Link copied'); return true; } catch { prompt('Copy this link', url); return false; }
}

// A deck: present it full screen, from here because the page itself, sandboxed in its frame,
// may not ask. The deck hides its own controls when told (types/slides.html).
const frame = () => document.querySelector('.page-frame');
const tellDeck = (on) => frame()?.contentWindow?.postMessage({ htmlServer: 'present', on }, '*');
document.addEventListener('fullscreenchange', () => {
  const on = !!document.fullscreenElement && document.fullscreenElement === frame();
  tellDeck(on);
  if (!on) $('page-present-btn')?.focus();
});
addEventListener('message', (e) => {
  if (e.source === frame()?.contentWindow && e.data?.htmlServer === 'present-end' && document.fullscreenElement === frame()) document.exitFullscreen();
});

/** The page as an Office file, made by the server. */
async function office(format, app) {
  say(`Making the ${app} file…`);
  const r = await auth.request(`/api/artifacts/${S}/content?format=${format}&v=${N}`);
  if (!r.ok) throw new Error((await r.json().catch(() => null))?.error || r.statusText);
  const a = document.createElement('a');
  a.href = URL.createObjectURL(await r.blob());
  a.download = `${SLUG.split('/').at(-1).replace(/\.html?$/i, '')}.${format}`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 60000);
  say(`${app} file downloaded`);
}
const app = document.querySelector('[data-app]')?.dataset; // the file a built-in type can be downloaded as
const ACTIONS = {
  ...(app && { [app.act]: () => office(app.act, app.app) }),
  edit: () => { location.href = editingAddress(SLUG, 'slides'); },
  present: async () => {
    await frame().requestFullscreen();
    frame().focus();
  },
  copy: () => copyLink(),
  share: async () => (await import('./share.js')).openShare({
    slug: meta?.slug || SLUG, title: document.querySelector('.page-bar-title').textContent, version: N, api, copy: copyLink, changed: describe,
  }),
  reviewed: () => writing.run(async () => {
    await api(`/api/artifacts/${S}/reviewed`, { method: 'POST', body: JSON.stringify({ version: N }) });
    say(`Marked v${N} reviewed`);
    await describe();
  }),
  links: async () => (await import('./share-links.js')).openShareLinks({ slug: meta.slug, title: meta.title, version: N, api }),
  mypin: () => writing.run(async () => {
    await api(`/api/artifacts/${S}/my-pin`, { method: meta.pinned_by_you ? 'DELETE' : 'POST' });
    say(meta.pinned_by_you ? 'Unpinned' : 'Pinned for you in Artifacts and History');
    await describe();
  }),
  pin: () => writing.run(async () => {
    await api(`/api/artifacts/${S}/pin`, { method: meta.pinned ? 'DELETE' : 'POST' });
    say(meta.pinned ? 'No longer featured' : 'Featured on the home page');
    await describe();
  }),
  move: () => openMove([meta.slug], (out) => { location.href = `${pageUrl(out[0].slug)}?bar=1`; }),
  duplicate: () => {
    const at = meta.slug.lastIndexOf('.');
    const to = prompt('Name for your copy', at > 0 ? `${meta.slug.slice(0, at)}-copy${meta.slug.slice(at)}` : `${meta.slug}-copy`);
    if (!to) return null;
    return writing.run(async () => {
      const copy = await api(`/api/artifacts/${S}/duplicate?summary=1`, { method: 'POST', body: JSON.stringify({ to: to.trim() }) });
      location.href = auth.session ? `${pageUrl(copy.slug)}?bar=1` : copy.share_url;
    });
  },
  trash: () => {
    if (!confirm(`Move “${meta.title}” to the trash? You can restore it from there.`)) return null;
    return writing.run(async () => {
      const page = await api(`/api/artifacts/${S}`, { method: 'DELETE' });
      rememberTrashed(page);
      location.replace('/account/trash');
    });
  },
};
document.addEventListener('click', async (e) => {
  const act = e.target.closest('[data-act]')?.dataset.act;
  if (!act || !ACTIONS[act]) return;
  openMenu(false);
  try { await ACTIONS[act](); } catch (err) { say(err.message); }
});

$('list').addEventListener('click', e => {
  const id = e.target.dataset.filter;
  if (id) location.assign('/review/' + SLUG.split('/').map(encodeURIComponent).join('/') + '?v=' + N + '&claim=' + encodeURIComponent(id));
});

// --- comments ---------------------------------------------------------------------
async function whoami() {
  const request = identity.start();
  if (!auth.signedIn) { $('who').textContent = 'Reading as a guest.'; $('signin').hidden = false; request.finish(); return; }
  try {
    const me = await auth.identity();
    if (!request.current) return;
    $('who').textContent = me ? `Signed in as ${me.name}` : 'Reading as a guest.';
    $('signin').hidden = !!me;
  } catch {
    if (!request.current) return;
    $('who').textContent = 'Could not verify sign-in. Try your token again.'; $('signin').hidden = false;
  } finally { request.finish(); }
}

async function loadComments() {
  const request = comments.start();
  try {
    const [all] = await Promise.all([
      api(`/api/artifacts/${S}/comments?version=${N}`, { signal: request.signal }),
      permissions,
    ]);
    if (!request.current) return;
    const { total, open, html } = commentList(all, meta?.can_comment);
    panelBtn.querySelector('span').textContent = open ? `Comments (${open})` : 'Comments';
    $('ctitle').textContent = `Comments on v${N}${total ? ` (${total}${open < total ? `, ${open} open` : ''})` : ''}`;
    $('list').innerHTML = total ? html : '<p class="meta">No comments on this version yet.</p>';
    discussion.restore(); discussion.mark(all);
    syncControls();
  } catch (e) { if (request.current) $('err').textContent = e.message; }
  finally { request.finish(); }
}

async function act(fn, id) {
  const current = meta;
  await writing.run(async () => {
    try {
      await fn();
      if (current !== meta) return;
      if (meta?.visibility === 'private') permissions = describe();
      await loadComments();
    }
    catch (e) { if (current === meta) discussion.error(e.message, id); }
  });
}

function openPanel(open) {
  panel.hidden = !open;
  panelBtn.setAttribute('aria-expanded', String(open));
  try { sessionStorage.setItem('page-comments', open ? 'open' : ''); } catch { /* this visit only */ }
  if (open) { whoami(); loadComments(); }
}
document.addEventListener('comment-shown', () => { if (panel.hidden) { openAbout(false, false); openPanel(true); } });
panelBtn.onclick = () => { if (panel.hidden) openAbout(false, false); openPanel(panel.hidden); };
// (a page nobody described has neither the button nor the panel)

// Prompt: the page's title, who made it, the prompt it was made from, and Make it my own.
// One side panel at a time. Closing it is remembered, so it stays out of the way.
const about = $('page-about'), aboutBtn = $('page-about-btn');
function openAbout(open, remember = true) {
  if (!about) return;
  about.hidden = !open;
  aboutBtn.setAttribute('aria-expanded', String(open));
  if (remember) try { localStorage.setItem('page-about', open ? 'open' : 'closed'); } catch { /* this visit only */ }
}
if (aboutBtn) aboutBtn.onclick = () => { if (about.hidden) openPanel(false); openAbout(about.hidden); };
$('save').onclick = () => { auth.save($('tok').value); $('tok').value = ''; };

// An earlier account's content and controls must disappear before another read.
auth.subscribe(() => {
  showOrigins(null);
  meta = null;
  for (const dialog of document.querySelectorAll('dialog.link-dialog, dialog.share-dialog, dialog.ask-dialog')) dialog.close();
  for (const action of ['pin', 'links', 'reviewed', 'move', 'trash']) show(action, false);
  discussion.context(null);
  comments.cancel();
  $('list').replaceChildren();
  $('err').textContent = '';
  syncControls();
  permissions = describe();
  if (!panel.hidden) whoami();
  loadComments();
});
syncControls();
let permissions = describe();
let reopen = false;
try { reopen = sessionStorage.getItem('page-comments') === 'open'; } catch { /* closed */ }
if (reopen || location.hash === '#comments') openPanel(true); else loadComments();
// A page whose publisher gave its prompt opens with About showing, where there is room,
// until the reader closes it; they can also ask for it on every page by opening it once.
let aboutPref = '';
try { aboutPref = localStorage.getItem('page-about') || ''; } catch { /* closed */ }
if (about && panel.hidden && innerWidth >= 1100 && (aboutPref === 'open' || (aboutPref !== 'closed' && 'made' in document.body.dataset))) openAbout(true, false);
