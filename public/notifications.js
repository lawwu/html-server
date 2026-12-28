// The bell in the top bar and the page bar: what others did that concerns whoever is signed
// in here, read or unread. The count is asked for as a page opens and when its tab is
// returned to, the list each time the menu opens. Following one marks it read.
import { browserSignIn } from './signin.js';
import { latestRequest } from './async-state.js';

const auth = browserSignIn();
const RECHECK_MS = 30_000;
const root = document.querySelector('[data-notices]');

const ago = (t) => {
  const s = Math.max(Date.now() / 1000 - t, 0);
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  if (s < 30 * 86400) return `${Math.floor(s / 86400)} d ago`;
  return new Date(t * 1000).toLocaleDateString('en-US', { year: 'numeric', month: 'short', day: 'numeric' });
};
const a = (role) => `${role === 'editor' ? 'an' : 'a'} ${role}`;
/** What happened: the words between who did it and the page's title. */
const SAYS = {
  'page.invited': (n) => `invited you as ${a(n.role)} to`,
  'page.role': (n) => `made you ${a(n.role)} of`,
  'page.published': (n) => `published v${n.version} of`,
  'comment.added': () => 'commented on',
  'comment.replied': () => 'replied on',
  'comment.resolved': () => 'resolved your comment on',
  'team.added': () => 'added you to the team',
  'team.role': (n) => `made you ${a(n.role)} of the team`,
};
const el = (tag, props = {}, ...children) => {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children);
  return node;
};

function start() {
  const $ = (s) => root.querySelector(s);
  const btn = $('.notice-btn'), panel = $('.notice-panel'), badge = $('.notice-count'), list = $('ul');
  const status = $('.notice-status'), more = $('.notice-more'), readAll = $('[data-read-all]');
  const reads = latestRequest();
  let items = [], next = null, only = false, checked = 0;

  async function api(path, options) {
    const r = await auth.request(`/api/notifications${path}`, options);
    if (!r.ok) throw Object.assign(new Error(r.statusText), { status: r.status });
    return r.json();
  }

  function count(n) {
    badge.hidden = !n;
    badge.textContent = n > 99 ? '99+' : String(n);
    btn.setAttribute('aria-label', n ? `Notifications, ${n} unread` : 'Notifications');
    btn.title = n ? `${n} unread` : 'Notifications';
    readAll.hidden = !n;
  }

  function row(n) {
    const who = el('strong', { textContent: n.actor ?? 'Someone' });
    const what = el('strong', { textContent: n.page?.title ?? n.team });
    const line = el('span', { className: 'notice-text' });
    if (n.type === 'update.proposed') line.append('An update to ', what, n.read ? ' was proposed' : ' is ready for your review');
    else line.append(who, ` ${SAYS[n.type]?.(n) ?? 'did something on'} `, what);
    const link = el('a', { href: n.url, target: '_top' }, line);
    if (n.comment && n.type !== 'comment.resolved') link.append(el('span', { className: 'notice-quote', textContent: n.comment.excerpt }));
    link.append(el('time', { dateTime: new Date(n.at * 1000).toISOString(), title: new Date(n.at * 1000).toLocaleString(), textContent: ago(n.at) }));
    if (!n.read) link.prepend(el('span', { className: 'sr-only', textContent: 'Unread: ' }));
    const label = n.read ? 'Mark as unread' : 'Mark as read';
    const toggle = el('button', { type: 'button', className: 'notice-dot', title: label });
    toggle.setAttribute('aria-label', `${label}: ${line.textContent}`);
    toggle.dataset.toggle = n.id;
    const li = el('li', { className: n.read ? '' : 'unread' }, link, toggle);
    li.dataset.id = n.id;
    return li;
  }

  function draw() {
    list.replaceChildren(...items.map(row));
    more.hidden = next == null;
    status.textContent = items.length ? '' : only ? 'You’re all caught up.' : 'Nothing yet. You’ll hear when someone invites you to a page, comments, or publishes a new version of your page.';
  }

  /** The count alone, or with the menu open the list from its top, or `older` ones after it. */
  async function load({ older = false } = {}) {
    if (!auth.signedIn) return;
    const request = reads.start(), open = !panel.hidden;
    checked = Date.now();
    const query = open ? `?limit=20${only ? '&unread=1' : ''}${older ? `&before=${next}` : ''}` : '?limit=0';
    try {
      const data = await api(query, { signal: request.signal });
      if (!request.current) return;
      root.hidden = false;
      count(data.unread);
      if (!open) return;
      const first = data.notifications[0]?.id;
      items = older ? [...items, ...data.notifications] : data.notifications;
      next = data.next_before;
      draw();
      if (older && first) list.querySelector(`[data-id="${first}"] a`)?.focus();
    } catch (e) {
      if (!request.current) return;
      if (e.status === 401) { show(false); root.hidden = true; } // a token that no longer works: nobody is signed in
      else if (open) status.textContent = 'Could not load notifications. Open this menu again to retry.';
    } finally { request.finish(); }
  }

  /** Mark some read or unread, here at once and then on the server; if that fails, show what it has. */
  async function mark(body, changed, { later = false } = {}) {
    reads.cancel(); // an answer from before this would undo it on screen
    const { read = true } = body;
    for (const n of items) if (changed(n)) n.read = read;
    if (later) setTimeout(draw); else draw();
    const request = reads.start();
    try {
      const data = await api('/read', { method: 'POST', body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' }, keepalive: true });
      if (request.current) count(data.unread);
    } catch {
      if (!request.current) return;
      await load();
      status.textContent = 'Could not save that. Try again.';
    } finally { request.finish(); }
  }

  function show(on) {
    if (panel.hidden === !on) return;
    panel.hidden = !on;
    btn.setAttribute('aria-expanded', String(on));
    if (!on) return;
    if (!items.length) status.textContent = 'Loading…';
    load();
  }

  root.addEventListener('click', (e) => {
    if (e.target.closest('.notice-btn')) return show(panel.hidden);
    const toggle = e.target.closest('[data-toggle]');
    if (toggle) {
      const id = Number(toggle.dataset.toggle), n = items.find((x) => x.id === id);
      mark({ ids: [id], read: !n.read }, (x) => x.id === id);
      return list.querySelector(`[data-toggle="${id}"]`).focus();
    }
    const filter = e.target.closest('[data-show]');
    if (filter) {
      only = filter.dataset.show === 'unread';
      for (const b of root.querySelectorAll('[data-show]')) b.setAttribute('aria-pressed', String(b === filter));
      return load();
    }
    if (e.target.closest('[data-read-all]')) {
      // Only as far as this list knows: one that arrives meanwhile stays unread.
      const through = items[0]?.id;
      if (through) { mark({ through }, () => true); btn.focus(); }
      return;
    }
    if (e.target.closest('.notice-more')) return load({ older: true });
    const link = e.target.closest('li a');
    if (link) follow(link, e);
  });
  root.addEventListener('auxclick', (e) => { const link = e.button === 1 && e.target.closest('li a'); if (link) follow(link, e); });
  function follow(link, e) {
    const id = Number(link.closest('li').dataset.id);
    const here = link.pathname === location.pathname && link.search === location.search;
    const leaving = !e.button && !e.metaKey && !e.ctrlKey && !e.shiftKey;
    // Sent now, before the page goes; drawn after, so the link stays put while it is followed.
    if (!items.find((n) => n.id === id)?.read) mark({ ids: [id] }, (n) => n.id === id, { later: true });
    if (leaving) setTimeout(() => {
      show(false);
      if (here) location.reload(); // already on this page, which may be from before the news
    });
  }

  document.addEventListener('click', (e) => { if (!e.composedPath().includes(root)) show(false); });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !panel.hidden) { show(false); btn.focus(); } });
  root.addEventListener('focusout', (e) => { if (e.relatedTarget && !root.contains(e.relatedTarget)) show(false); });
  addEventListener('blur', () => show(false)); // a click in a page's own frame
  addEventListener('pageshow', (e) => { if (e.persisted) load(); });
  document.addEventListener('visibilitychange', () => { if (!document.hidden && Date.now() - checked > RECHECK_MS) load(); });
  auth.subscribe(() => {
    reads.cancel();
    show(false);
    items = []; next = null;
    count(0); draw();
    root.hidden = true;
    load();
  });
  load();
}

if (root) start();
