// /stats: the reader's own pages and their teams', API usage for admins, the tabs they're in, and hover:
// every chart mark carries data-tip; show it in one floating tooltip that follows the
// pointer (and keyboard focus, for the linked rows).
import { browserSignIn } from './signin.js';
import { latestRequest } from './async-state.js';
import { sortableTables } from './tables.js';
const tip = document.getElementById('tip');
const show = (mark, x, y) => {
  tip.textContent = mark.dataset.tip;
  tip.hidden = false;
  const r = tip.getBoundingClientRect();
  tip.style.left = `${Math.max(8, Math.min(x + 12, innerWidth - r.width - 8))}px`;
  tip.style.top = `${Math.max(y - r.height - 10, 8)}px`;
};
let current = null;
document.addEventListener('pointermove', (e) => {
  const mark = e.target.closest?.('.mark');
  if (current && current !== mark) current.classList.remove('hover');
  current = mark;
  if (!mark) { tip.hidden = true; return; }
  mark.classList.add('hover');
  show(mark, e.clientX, e.clientY);
});
document.addEventListener('focusin', (e) => {
  const mark = e.target.closest?.('.mark');
  if (!mark) return;
  const r = mark.getBoundingClientRect();
  show(mark, r.left + r.width / 2, r.top);
});
document.addEventListener('focusout', () => { tip.hidden = true; });
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') tip.hidden = true;
});

// API & MCP usage, for admins: fetched with the token this browser saved (the review
// page's "Sign in to comment" and the home page's Select both save it), or one pasted
// here. The server checks it's an admin's; nobody else gets the numbers.
const usageBody = document.getElementById('usage-body');
const form = document.getElementById('usage-signin');
const msg = document.getElementById('usage-msg');
const auth = browserSignIn();
const saved = () => auth.token;
const usageRead = latestRequest(), personRead = latestRequest(), popularRead = latestRequest();
let cohortInterval = null, usageDays = null;
function usageProblem(message) {
  if (!form.isConnected) usageBody.prepend(form);
  form.hidden = false;
  msg.textContent = message;
}

// Cancelling the read also closes its presentation; no response can finish it.
function closePerson({ restoreFocus = false } = {}) {
  personRead.cancel();
  const panel = document.getElementById('person-detail');
  if (panel) panel.hidden = true;
  const open = usageBody?.querySelector('.person-link[aria-expanded="true"]');
  open?.setAttribute('aria-expanded', 'false');
  if (restoreFocus) open?.focus();
}

async function loadUsage(token, { fromForm = false, days = new URLSearchParams(location.search).get('days') || '' } = {}) {
  usageRead.cancel(); closePerson();
  usageDays = days;
  if (!token && !auth.signedIn) {
    usageBody.setAttribute('aria-busy', 'false');
    form.hidden = false;
    return;
  }
  const request = usageRead.start();
  usageBody.setAttribute('aria-busy', 'true');
  try {
    const r = await auth.request(`/stats/usage${days ? `?days=${encodeURIComponent(days)}` : ''}`, { token, signal: request.signal });
    const html = r.ok ? await r.text() : '';
    if (!request.current) return;
    if (r.ok) {
      if (fromForm && token) auth.save(token);
      usageBody.innerHTML = html;
      sortableTables(usageBody);
      for (const table of usageBody.querySelectorAll('#cohorts table')) table.querySelector('td.mark').tabIndex = 0;
      if (cohortInterval) showCohorts(cohortInterval);
      if (days && currentTab().id === 'usage') history.replaceState(null, '', addressWith({ days }, 'usage'));
      return;
    }
    usageProblem(r.status === 403 ? 'That token isn’t an admin’s.' : r.status === 401 && fromForm ? 'That token isn’t valid here.' : 'Couldn’t load usage. Try again.');
  } catch { if (request.current) usageProblem('Couldn’t reach the server.'); }
  finally { if (request.current) usageBody.setAttribute('aria-busy', 'false'); request.finish(); }
}

form?.addEventListener('submit', (e) => {
  e.preventDefault();
  loadUsage(document.getElementById('usage-token').value.trim(), { fromForm: true });
});

// Keep an explicit interval across range changes. Until then use the server's default.
function showCohorts(unit) {
  tip.hidden = true;
  for (const radio of usageBody.querySelectorAll('#cohorts input')) radio.checked = radio.value === unit;
  for (const view of usageBody.querySelectorAll('#cohorts [data-interval]')) view.hidden = view.dataset.interval !== unit;
}
usageBody?.addEventListener('change', (e) => {
  if (!e.target.matches('#cohorts input[name="cohort"]')) return;
  cohortInterval = e.target.value;
  showCohorts(cohortInterval);
});

// One Tab stop in the grid body. After sorting, unfinished periods can be between observed cells.
usageBody?.addEventListener('focusin', (e) => {
  const cell = e.target.closest('#cohorts td.mark');
  if (!cell || cell.tabIndex === 0) return;
  cell.closest('table').querySelector('[tabindex="0"]').tabIndex = -1;
  cell.tabIndex = 0;
});
usageBody?.addEventListener('keydown', (e) => {
  const cell = e.target.closest('#cohorts td.mark');
  if (!cell) return;
  const step = { ArrowLeft: [0, -1], ArrowRight: [0, 1], ArrowUp: [-1, 0], ArrowDown: [1, 0] }[e.key];
  if (!step) return;
  e.preventDefault();
  const row = cell.parentElement;
  let i = row.sectionRowIndex, j = cell.cellIndex, next;
  do {
    i += step[0];
    j += step[1];
    next = row.parentElement.rows[i]?.cells[j];
  } while (next?.classList.contains('pending'));
  if (!next?.classList.contains('mark')) return;
  next.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  next.focus({ preventScroll: true });
});

// The usage section's period (30 days, 90 days, 1 year, all time): reload just that section.
usageBody?.addEventListener('click', (e) => {
  const a = e.target.closest('.range-picker a');
  if (!a) return;
  e.preventDefault();
  loadUsage(saved() || document.getElementById('usage-token')?.value.trim(), { days: a.dataset.days });
});

// People: a name opens that person's activity, for the period shown, under the table.
usageBody?.addEventListener('click', async (e) => {
  const close = e.target.closest('.person-close');
  const panel = document.getElementById('person-detail');
  if (close && panel) {
    closePerson({ restoreFocus: true });
    return;
  }
  const link = e.target.closest('.person-link');
  if (!link || !panel || usageRead.pending) return;
  const request = personRead.start();
  const token = saved() || document.getElementById('usage-token')?.value.trim();
  const days = usageBody.querySelector('.range-picker a.on')?.dataset.days || '';
  for (const other of usageBody.querySelectorAll('.person-link')) other.setAttribute('aria-expanded', String(other === link));
  panel.hidden = false;
  panel.innerHTML = '<p class="meta">Loading…</p>';
  try {
    const r = await auth.request(`/stats/usage/people/${encodeURIComponent(link.dataset.person)}${days ? `?days=${encodeURIComponent(days)}` : ''}`, { token, signal: request.signal });
    const html = r.ok ? await r.text() : `<p class="meta">Couldn’t load it (HTTP ${r.status}).</p>`;
    if (request.current) {
      panel.innerHTML = html;
      sortableTables(panel);
    }
  } catch { if (request.current) panel.innerHTML = '<p class="meta">Couldn’t reach the server.</p>'; }
  if (request.current) panel.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  request.finish();
});

// The Popular list's period: swap in that period's list (from this page at ?weeks=) and keep
// the choice in the address. Without scripts, the form's Show button loads the page so.
document.addEventListener('change', async (e) => {
  if (!e.target.matches?.('#popular select')) return;
  const url = `/stats?weeks=${encodeURIComponent(e.target.value)}`;
  const request = popularRead.start();
  try {
    const r = await fetch(url + '&fragment=popular', { signal: request.signal });
    const next = new DOMParser().parseFromString(await r.text(), 'text/html').getElementById('popular');
    if (!r.ok || !next) throw new Error(`HTTP ${r.status}`);
    if (!request.current) return;
    document.getElementById('popular').replaceWith(next);
    sortableTables(next);
    next.querySelector('select').focus(); // arrow keys keep choosing
    history.replaceState(null, '', `${url}#popular`);
  } catch { if (request.current) location.href = `${url}#popular`; }
  finally { request.finish(); }
});

// Your pages and your teams: what happened to them, fetched with the reader's sign-in like the usage above.
const picked = (key) => new URLSearchParams(location.search).get(key) || '';
/** The address with these choices changed, so that one tab's choice doesn't drop another's. */
function addressWith(changes, tab) {
  const query = new URLSearchParams(location.search);
  for (const [key, value] of Object.entries(changes)) query.set(key, value);
  return `?${query}#${tab}`;
}
/** A tab whose section the server renders at `path` for the choices named in `keys`. */
function reportTab({ tab, body, path, keys, failed }) {
  const read = latestRequest(), signedOut = body.innerHTML;
  const query = () => new URLSearchParams(keys.map((key) => [key, picked(key)]).filter(([, value]) => value)).toString();
  let shown = null;
  async function load() {
    read.cancel();
    const wanted = shown = query();
    if (!auth.signedIn) {
      body.innerHTML = signedOut;
      body.setAttribute('aria-busy', 'false');
      body.querySelector('[data-signin]').hidden = false;
      return;
    }
    const request = read.start();
    const problem = (text) => {
      body.innerHTML = signedOut;
      body.querySelector('[data-msg]').textContent = text;
    };
    if (!body.querySelector('.outcomes')) problem('Loading…');
    body.setAttribute('aria-busy', 'true');
    try {
      const r = await auth.request(`${path}${wanted ? `?${wanted}` : ''}`, { signal: request.signal });
      const html = r.ok ? await r.text() : '';
      if (!request.current) return;
      if (r.ok) {
        const refocus = body.contains(document.activeElement) && document.activeElement.matches('select');
        body.innerHTML = html;
        sortableTables(body);
        if (refocus) body.querySelector('select')?.focus(); // arrow keys keep choosing
        // Someone who isn't an admin has nothing to see in the usage tab.
        usageTab.hidden = body.querySelector('.outcomes')?.dataset.admin === 'false' && currentTab().id !== 'usage';
      } else {
        problem(r.status === 401 ? 'Your sign-in isn’t valid here any more. Sign in again.' : failed(r.status));
        body.querySelector('[data-signin]').hidden = r.status !== 401;
      }
    } catch { if (request.current) problem('Couldn’t reach the server. Reload to try again.'); }
    finally { if (request.current) body.setAttribute('aria-busy', 'false'); request.finish(); }
  }
  const choose = (changes) => {
    history.replaceState(null, '', addressWith(changes, tab));
    load();
  };
  body.addEventListener('click', (e) => {
    if (e.target.closest('[data-signin] button')) {
      e.stopPropagation(); // the menu closes on a click outside it
      history.replaceState(null, '', `#${tab}`); // stay on this tab, signed out or in
      if (auth.token) auth.save(''); // the server rejected this token
      const menu = document.querySelector('[data-user-menu]');
      if (menu.querySelector('.user-menu-panel').hidden) menu.querySelector('.user-menu-btn').click();
      menu.querySelector('[data-token-form] input')?.focus();
      return;
    }
    const a = e.target.closest('.range-picker a');
    if (!a) return;
    e.preventDefault();
    choose({ days: a.dataset.days });
  });
  body.addEventListener('change', (e) => { if (e.target.matches('.team-picker select')) choose({ team: e.target.value }); });
  return {
    show() { if (shown !== query()) load(); },
    clear() { read.cancel(); body.replaceChildren(); shown = null; },
  };
}
const reports = {
  'your-pages': reportTab({ tab: 'your-pages', body: document.getElementById('outcomes-body'), path: '/stats/pages', keys: ['days'],
    failed: () => 'Couldn’t load your pages. Reload to try again.' }),
  'your-teams': reportTab({ tab: 'your-teams', body: document.getElementById('teams-body'), path: '/stats/teams', keys: ['team', 'days'],
    failed: (status) => (status === 404 ? 'There’s no such team, or you aren’t in it.' : 'Couldn’t load your teams. Reload to try again.') }),
};

// Tabs. An address names one (#usage), or something in one (#popular); without either, readers
// who are signed in start with their own pages and everyone else with the site. Each tab's
// report is fetched when it is first opened, and again if the period changed in another.
const tabs = [...document.querySelectorAll('.stats > [data-tab]')];
const usageTab = document.querySelector('.stats-tabs a[href="#usage"]');
function currentTab() {
  const named = location.hash.length > 1 && document.getElementById(location.hash.slice(1))?.closest('[data-tab]');
  return named || tabs.find((tab) => tab.id === (auth.signedIn ? 'your-pages' : 'site'));
}
function showTab() {
  const open = currentTab();
  tip.hidden = true;
  for (const tab of tabs) tab.hidden = tab !== open;
  for (const a of document.querySelectorAll('.stats-tabs a')) {
    if (a.hash === `#${open.id}`) a.setAttribute('aria-current', 'true'); else a.removeAttribute('aria-current');
  }
  reports[open.id]?.show();
  if (open.id === 'usage' && usageDays !== picked('days')) loadUsage(saved());
}
document.querySelector('.stats-tabs').addEventListener('click', (e) => {
  const a = e.target.closest('a');
  if (!a || e.metaKey || e.ctrlKey || e.shiftKey) return;
  e.preventDefault(); // keep the tabs in view rather than jump to the section
  history.pushState(null, '', a.hash);
  showTab();
});
addEventListener('hashchange', showTab);
addEventListener('popstate', showTab);
// Another account's pages must not stay on show.
auth.subscribe(() => { for (const report of Object.values(reports)) report.clear(); usageTab.hidden = false; showTab(); });
showTab();
