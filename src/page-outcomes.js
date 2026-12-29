// What happened to a person's own pages, or to a team's: did anyone else open them, come back
// or comment, and which ones need something done. /stats has both, and /api/stats/pages and
// /api/stats/teams/<team> have them as JSON. Counts only: nobody learns who opened a page.
import { API_CALL_RETENTION_DAYS } from './config.js';
import { heroTile } from './charts.js';
import { ACTIVE } from './lifecycle.js';
import { encodePath, pageUrl } from './paths.js';
import { displayName } from './permissions.js';
import { ApiError, escapeHtml as esc } from './text.js';

/** The period the report covers unless ?days= says otherwise. */
export const OUTCOME_DAYS = 90;
/** A page this new isn't called unopened yet. */
const GRACE_DAYS = 3;
/** A page with this many visits in the period is worth keeping current… */
const POPULAR_VISITS = 5;
/** …and this long without a new version, or a check that it still holds, is a while. */
const STALE_DAYS = 90;
const PAGE_LIMIT = 100, ITEM_LIMIT = 20, SEARCH_LIMIT = 10;
const DAY = 86400;

const midnight = (back) => { const d = new Date(); d.setHours(0, 0, 0, 0); d.setDate(d.getDate() - back); return d.getTime() / 1000; };
const reviewUrl = (slug, query = '') => `/review/${encodePath(slug)}${query}`;

/**
 * What happened to the pages that `mine` (SQL over artifacts `a`, with its arguments `me`)
 * picks, over the last `days` (null: all time), as `viewerId` may be told it.
 * A visit is one visitor on one page on one day, as in Popular. Views known to be the page
 * owner's are left out; an anonymous view can't be told apart, so it counts as someone else's.
 */
function measure(store, viewerId, mine, me, days) {
  const since = days == null ? 0 : midnight(days - 1);
  const before = days == null ? 0 : midnight(2 * days - 1);
  const others = '(x.viewer_id IS NULL OR x.viewer_id <> a.owner_id)';
  const views = 'FROM views x JOIN artifacts a ON a.id = x.artifact_id';

  const pages = store.all(`SELECT a.id, a.slug, a.title, a.kind, a.visibility, a.latest_version, a.created_at, u.name AS owner, v.created_at AS published_at,
    (SELECT MAX(c.verified_at) FROM version_verifications c WHERE c.artifact_id = a.id) AS verified_at,
    (SELECT COUNT(*) FROM collaborators g WHERE g.artifact_id = a.id) AS invited
    FROM artifacts a JOIN users u ON u.id = a.owner_id JOIN versions v ON v.artifact_id = a.id AND v.n = a.latest_version WHERE ${mine}`, ...me);
  const byPage = (rows) => new Map(rows.map((r) => [r.id, r]));
  const visits = byPage(store.all(`SELECT a.id,
    COUNT(DISTINCT CASE WHEN ${others} AND x.at >= ? THEN x.visitor END) AS visits,
    COUNT(DISTINCT CASE WHEN ${others} AND x.at >= ? AND x.at < ? THEN x.visitor END) AS previous,
    COUNT(DISTINCT CASE WHEN x.viewer_id = a.owner_id AND x.at >= ? THEN x.visitor END) AS own,
    COUNT(DISTINCT CASE WHEN ${others} AND x.n = a.latest_version THEN x.visitor END) AS latest,
    MAX(CASE WHEN ${others} THEN x.at END) AS last
    ${views} WHERE ${mine} GROUP BY a.id`, since, before, since, since, ...me));
  const comments = byPage(store.all(`SELECT a.id, COUNT(*) AS comments FROM comments c JOIN artifacts a ON a.id = c.artifact_id
    WHERE ${mine} AND c.author_id <> a.owner_id AND c.created_at >= ? GROUP BY a.id`, ...me, since));
  // A thread waits on the page's owner while someone else has the last word in it.
  const last = (column) => `(SELECT r.${column} FROM comments r WHERE r.parent_id = c.id ORDER BY r.id DESC LIMIT 1)`;
  const threads = store.all(`SELECT c.id AS thread, c.n, a.id, a.slug, a.title, a.owner_id, c.author_id, c.created_at, c.body,
    ${last('author_id')} AS reply_by, ${last('created_at')} AS replied_at, ${last('body')} AS reply
    FROM comments c JOIN artifacts a ON a.id = c.artifact_id WHERE ${mine} AND c.parent_id IS NULL AND c.resolved_at IS NULL`, ...me);
  const waiting = threads.map((t) => ({ ...t, by: t.reply_by ?? t.author_id, at: t.replied_at ?? t.created_at, text: t.reply ?? t.body }))
    .filter((t) => t.by !== t.owner_id).sort((x, y) => y.at - x.at || y.thread - x.thread);
  const open = new Map();
  for (const t of threads) open.set(t.id, (open.get(t.id) ?? 0) + 1);

  const now = Date.now() / 1000;
  const rows = pages.map((a) => {
    const v = visits.get(a.id);
    return {
      id: a.id, slug: a.slug, title: a.title, owner: displayName(a.owner, viewerId), url: pageUrl(a.slug), visibility: a.visibility, latest_version: a.latest_version,
      // Prompts and skills are mostly read by agents, which aren't page views.
      shared: v?.last != null || ((a.visibility !== 'private' || a.invited > 0) && !['prompt', 'skill'].includes(a.kind)),
      visits: v?.visits ?? 0, visits_previous: days == null ? null : v?.previous ?? 0, own_visits: v?.own ?? 0,
      latest_version_visits: v?.latest ?? 0, last_opened_at: v?.last ?? null,
      comments: comments.get(a.id)?.comments ?? 0, open_threads: open.get(a.id) ?? 0,
      published_at: a.published_at, checked_at: Math.max(a.published_at, a.verified_at ?? 0), created_at: a.created_at,
    };
  }).sort((x, y) => y.visits - x.visits || (y.last_opened_at ?? 0) - (x.last_opened_at ?? 0) || x.title.localeCompare(y.title) || (x.slug < y.slug ? -1 : 1));

  const attention = [];
  const group = (kind, items, item) => {
    if (items.length) attention.push({ kind, total: items.length, items: items.slice(0, ITEM_LIMIT).map(item) });
  };
  const names = new Map();
  const nameOf = (id) => {
    if (!names.has(id)) names.set(id, displayName(store.one('SELECT name FROM users WHERE id = ?', id).name, viewerId));
    return names.get(id);
  };
  group('unanswered', waiting, (t) => ({ title: t.title, url: reviewUrl(t.slug, `?v=${t.n}#comment-${t.thread}`), author: nameOf(t.by), text: t.text.slice(0, 200), at: t.at }));
  group('unopened', rows.filter((p) => p.shared && p.last_opened_at == null && p.created_at < now - GRACE_DAYS * DAY).sort((x, y) => y.created_at - x.created_at),
    (p) => ({ title: p.title, url: reviewUrl(p.slug, '?share=1'), visibility: p.visibility, at: p.created_at }));
  group('stale', rows.filter((p) => p.visits >= POPULAR_VISITS && p.checked_at < now - STALE_DAYS * DAY),
    (p) => ({ title: p.title, url: reviewUrl(p.slug), visits: p.visits, at: p.checked_at }));

  const sum = (key) => rows.reduce((n, p) => n + p[key], 0);
  const shared = rows.filter((p) => p.shared);
  return {
    since, rows, attention, group,
    totals: {
      pages: rows.length, pages_shared: shared.length, pages_opened: shared.filter((p) => p.visits).length,
      visits: sum('visits'), visits_previous: days == null ? null : sum('visits_previous'),
      comments: sum('comments'), open_threads: threads.length, unanswered: waiting.length,
    },
  };
}

/**
 * The report for one person's active pages. Only signed-in views can show that a reader came
 * back, on another day. `searches`: also list what was searched for and still isn't found (for admins).
 */
export function pageOutcomes(store, userId, { days = OUTCOME_DAYS, searches = false } = {}) {
  const mine = 'a.owner_id = ? AND a.state = ?', me = [userId, ACTIVE];
  const { since, rows, attention, group, totals } = measure(store, userId, mine, me, days);
  const readDays = (keys) => `SELECT ${keys}, COUNT(DISTINCT date(x.at, 'unixepoch', 'localtime')) AS days
    FROM views x JOIN artifacts a ON a.id = x.artifact_id WHERE ${mine} AND x.viewer_id <> a.owner_id AND x.at >= ? GROUP BY ${keys}`;
  const returned = 'COUNT(*) AS readers, COALESCE(SUM(CASE WHEN days > 1 THEN 1 ELSE 0 END), 0) AS returned';
  const readers = new Map(store.all(`SELECT id, ${returned} FROM (${readDays('a.id, x.viewer_id')}) AS r GROUP BY id`, ...me, since).map((r) => [r.id, r]));
  const allReaders = store.one(`SELECT ${returned} FROM (${readDays('x.viewer_id')}) AS r`, ...me, since);
  if (searches) {
    // Publishing the missing page takes its search off the list.
    const missing = store.searchStats({ days, top: SEARCH_LIMIT }).empty.filter((s) => !store.searchPages(userId, { q: s.query, limit: 1 }).total);
    group('searches', missing, (s) => ({ title: s.query, url: `/?q=${encodeURIComponent(s.query)}`, searches: s.empty }));
  }

  return {
    days,
    track_people: store.trackPeople,
    totals: { ...totals, own_visits: rows.reduce((n, p) => n + p.own_visits, 0), readers: allReaders.readers, readers_returned: allReaders.returned },
    attention,
    pages: rows.slice(0, PAGE_LIMIT).map(({ id, owner, checked_at, ...p }) => (
      { ...p, readers: readers.get(id)?.readers ?? 0, readers_returned: readers.get(id)?.returned ?? 0 })),
    more_pages: Math.max(rows.length - PAGE_LIMIT, 0),
  };
}

/** The teams `user` may see a report for: their own first, then for an admin the rest. */
export const reportTeams = (store, user) => store.listTeams(user).sort((x, y) => !x.role - !y.role);

/**
 * The report for one team's pages, the same for every member and admin. A private page is
 * left out even though it has the team: its members can't read it. In a small team a number
 * of readers, or of an owner's own visits, would say who they were, so neither is here.
 */
export function teamOutcomes(store, user, name, { days = OUTCOME_DAYS, teams = reportTeams(store, user) } = {}) {
  const team = teams.find((t) => t.name === String(name).trim().toLowerCase());
  if (!team) throw new ApiError(404, 'no such team');
  const { id } = store.one('SELECT id FROM teams WHERE name = ?', team.name);
  const ours = "a.team_id = ? AND a.state = ? AND a.visibility <> 'private'", us = [id, ACTIVE];
  const { since, rows, attention, totals } = measure(store, user.id, ours, us, days);
  // Who published is in each page's history already; this only counts the members who did.
  const work = store.one(`SELECT COUNT(*) AS versions, COUNT(DISTINCT m.user_id) AS publishers
    FROM versions v JOIN artifacts a ON a.id = v.artifact_id LEFT JOIN team_members m ON m.team_id = a.team_id AND m.user_id = v.author_id
    WHERE ${ours} AND v.created_at >= ?`, ...us, since);
  for (const g of attention) {
    // Only its owner can share a page, so the rest of the team is sent to the page itself.
    if (g.kind === 'unopened') g.items = g.items.map((i) => ({ ...i, url: i.url.replace('?share=1', '') }));
  }
  return {
    team: team.name,
    days,
    track_people: store.trackPeople,
    totals: { ...totals, versions: work.versions, members: team.members, members_publishing: work.publishers },
    attention,
    pages: rows.slice(0, PAGE_LIMIT).map(({ id: page, own_visits, checked_at, ...p }) => p),
    more_pages: Math.max(rows.length - PAGE_LIMIT, 0),
  };
}

const fmt = (n) => Number(n).toLocaleString('en-US');
const count = (n, one, many = `${one}s`) => `${fmt(n)} ${n === 1 ? one : many}`;
const RANGES = [[30, '30 days'], [90, '90 days'], [365, '1 year'], ['all', 'All time']];
const day = (ts) => new Date(ts * 1000).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });

const ATTENTION = {
  unanswered: { title: 'Comments waiting for your reply', detail: (i) => `${i.author} on ${day(i.at)}: ${i.text}`, action: 'Reply' },
  unopened: { title: 'Pages nobody else has opened', detail: (i) => `${{ public: 'Public', team: 'Team', private: 'Shared by invitation' }[i.visibility]}, added ${day(i.at)}`, action: 'Share' },
  stale: { title: 'Popular pages that may be out of date', detail: (i) => `${count(i.visits, 'visit')}, last updated ${day(i.at)}`, action: 'Review' },
  searches: { title: 'Searches that found nothing', detail: (i) => `Searched ${count(i.searches, 'time')}`, action: 'Search again' },
};

const TEAM_ATTENTION = {
  ...ATTENTION,
  unanswered: { ...ATTENTION.unanswered, title: 'Comments waiting for the page’s owner' },
  unopened: { ...ATTENTION.unopened, title: 'Pages nobody but their owner has opened', action: 'Open' },
};

function attentionList(groups, labels = ATTENTION) {
  if (!groups.length) return '<p class="empty all-clear">Nothing needs your attention.</p>';
  return `<div class="charts attention">${groups.map(({ kind, total, items }) => {
    const g = labels[kind];
    const row = (i) => `<li><div><a href="${esc(i.url)}"${kind === 'searches' ? ' dir="auto"' : ''}>${esc(i.title)}</a><span class="meta">${esc(g.detail(i))}</span></div>`
      + `<a class="attention-action" href="${esc(i.url)}" aria-label="${esc(`${g.action}: ${i.title}`)}">${g.action}</a></li>`;
    const more = items.slice(4), unlisted = total - items.length;
    return `<figure class="chart" data-attention="${kind}"><figcaption><span>${g.title}</span><b>${fmt(total)}</b></figcaption>
<ul class="attention-list">${items.slice(0, 4).map(row).join('')}</ul>${more.length ? `<details class="tview"><summary>Show ${fmt(more.length)} more</summary>
<ul class="attention-list">${more.map(row).join('')}</ul>${unlisted ? `<p class="meta">${fmt(unlisted)} more not listed.</p>` : ''}</details>` : ''}</figure>`;
  }).join('')}</div>`;
}

/** How far "others" can be trusted here: it rests on views that say who made them. */
function ownVisitsNote(o, sso) {
  if (!o.track_people) {
    return 'Your own visits are included, because this server doesn’t record who is signed in when a page opens. An admin can change that with <code>html-server config track-people on</code>.';
  }
  return sso ? 'Visits you made while signed in are left out. Anonymous visits count as someone else’s, even if they were yours.'
    : 'Your own visits are mostly included. This server signs people in with tokens, which a browser doesn’t send when it opens a page, so those visits are anonymous.';
}

const picker = (o, label, tab, query = '') => `<nav class="range-picker" aria-label="${label}">${RANGES.map(([v, text]) => {
  const on = (o.days ?? 'all') === v;
  return `<a href="?${query}days=${v}#${tab}" data-days="${v}"${on ? ' class="on" aria-current="true"' : ''}>${text}</a>`;
}).join('')}</nav>`;
const rangeOf = (o) => (o.days == null ? 'all time' : `last ${count(o.days, 'day')}`);
/** The tiles both reports start with: pages opened, and visits with the change from the period before. */
const openedTiles = ({ days, totals: t }, own = '') => {
  const range = rangeOf({ days });
  const change = t.visits_previous ? Math.round(((t.visits - t.visits_previous) / t.visits_previous) * 100) : null;
  return `${heroTile(`${fmt(t.pages_opened)} of ${fmt(t.pages_shared)}`, 'Shared pages opened', { sub: range })}
${heroTile(t.visits, 'Visits', { delta: change, vs: days == null ? '' : `previous ${count(days, 'day')}`, sub: own || (change == null ? range : '') })}`;
};
const commentCell = (p) => `<td class="num" data-sort="${p.comments}">${fmt(p.comments)}${p.open_threads ? ` <span class="meta">· ${fmt(p.open_threads)} open</span>` : ''}</td>`;
const versionCell = (p) => `<td data-sort="${p.latest_version_visits}">v${p.latest_version} <span class="meta">· ${p.latest_version_visits ? count(p.latest_version_visits, 'visit') : 'not opened yet'}</span></td>`;
const openedCell = (p) => `<td class="when" data-sort="${p.last_opened_at ?? ''}">${p.last_opened_at == null ? 'Never' : day(p.last_opened_at)}</td>`;

/** The report as the "Your pages" section of /stats (public/stats.js loads it with the reader's sign-in). */
export function outcomesSection(o, { admin = false, sso = false } = {}) {
  const t = o.totals;
  const wrap = (body) => `<div class="outcomes" data-admin="${admin}">${body}</div>`;
  if (!t.pages) {
    const groups = o.attention.length ? `<h3>Needs attention</h3>${attentionList(o.attention)}` : '';
    return wrap(`<p class="empty">You haven’t published a page yet. Once you do, this shows whether anyone opens it, comes back or comments.</p>${groups}`);
  }
  const rows = o.pages.map((p) => `<tr><th scope="row"><a href="${esc(p.url)}">${esc(p.title)}</a>${p.shared ? '' : ' <span class="meta">Private</span>'}</th>
<td class="num">${fmt(p.visits)}</td>
<td class="num" data-sort="${p.readers ? p.readers_returned : ''}">${p.readers ? `${fmt(p.readers_returned)} of ${fmt(p.readers)}` : '—'}</td>
${commentCell(p)}
${versionCell(p)}
${openedCell(p)}</tr>`).join('');
  return wrap(`${picker(o, 'Period for your pages', 'your-pages')}
<section class="hero" aria-label="Your pages at a glance">
${openedTiles(o, t.own_visits ? `plus ${fmt(t.own_visits)} of your own` : '')}
${heroTile(t.readers ? `${fmt(t.readers_returned)} of ${fmt(t.readers)}` : '—', 'Readers who came back', { sub: t.readers ? 'signed-in readers, on another day' : 'no signed-in readers recorded' })}
${heroTile(t.comments, 'Comments from others', { sub: t.unanswered ? `${count(t.unanswered, 'thread')} waiting for you` : 'none waiting for you' })}
</section>
<p class="meta">${ownVisitsNote(o, sso)}</p>
<h3>Needs attention</h3>
${attentionList(o.attention)}
<h3>Every page</h3>
<figure class="chart"><div class="scroll"><table class="people-table outcomes-table" aria-label="Your pages"><thead><tr><th scope="col">Page</th><th scope="col" class="num">Visits</th>
<th scope="col" class="num">Came back</th><th scope="col" class="num">Comments</th><th scope="col">Latest version</th><th scope="col">Last opened</th></tr></thead>
<tbody>${rows}</tbody></table></div>
<p class="meta">${o.more_pages ? `${count(o.more_pages, 'more page')} not listed. ` : ''}A visit counts each visitor once a day per page. <strong>Visits</strong>, <strong>Came back</strong> and new comments cover the ${o.days == null ? 'whole history' : rangeOf(o)}. <strong>Latest version</strong> and <strong>Last opened</strong> cover all time.</p></figure>`);
}

/** One team's report as the "Your teams" section of /stats, with a list to pick another of `teams`. `o` is null when there are none. */
export function teamSection(o, teams, { admin = false, sso = false } = {}) {
  const wrap = (body) => `<div class="outcomes" data-admin="${admin}">${body}</div>`;
  if (!o) {
    return wrap(`<p class="empty">${admin ? 'There are no teams on this server yet.' : 'You aren’t in a team yet.'} A team is a group of people who share pages. <a href="/docs/guide/teams">How teams work</a></p>`);
  }
  const t = o.totals;
  const choose = teams.length > 1 ? `<label class="team-picker">Team <select aria-label="Team">${teams.map((x) => (
    `<option value="${esc(x.name)}"${x.name === o.team ? ' selected' : ''}>${esc(x.name)}${x.role ? '' : ' (not a member)'}</option>`)).join('')}</select></label>` : '';
  const head = `<div class="team-head"><h3>${esc(o.team)}</h3>${choose}</div>`;
  if (!t.pages) return wrap(`${head}<p class="empty">This team has no pages its members can read yet. <a href="/docs/guide/teams">How to give a page to a team</a></p>`);
  // Signed in with a token, a browser can open a team's own page only in the review view.
  const open = (p) => (sso || p.visibility === 'public' ? p.url : reviewUrl(p.slug));
  const rows = o.pages.map((p) => `<tr><th scope="row"><a href="${esc(open(p))}">${esc(p.title)}</a>${p.visibility === 'public' ? ' <span class="meta">Public</span>' : ''}</th>
<td>${esc(p.owner)}</td>
<td class="num">${fmt(p.visits)}</td>
${commentCell(p)}
${versionCell(p)}
<td class="when" data-sort="${p.published_at}">${day(p.published_at)}</td>
${openedCell(p)}</tr>`).join('');
  return wrap(`${head}
${picker(o, 'Period for this team', 'your-teams', `team=${encodeURIComponent(o.team)}&amp;`)}
<section class="hero" aria-label="This team at a glance">
${openedTiles(o)}
${heroTile(t.versions, 'Versions published', { sub: `${fmt(t.members_publishing)} of ${count(t.members, 'member')} published` })}
${heroTile(t.comments, 'Comments from others', { sub: t.unanswered ? `${count(t.unanswered, 'thread')} waiting for an owner` : 'none waiting for an owner' })}
</section>
<p class="meta">Everyone in the team sees these same numbers, and so do admins. They never say who opened a page. ${o.track_people && sso
    ? 'Visits by a page’s own owner are left out when they were signed in.' : 'Visits by a page’s own owner are included, because this server can’t tell them apart.'}</p>
<h3>Needs attention</h3>
${attentionList(o.attention, TEAM_ATTENTION)}
<h3>Every page</h3>
<figure class="chart"><div class="scroll"><table class="people-table outcomes-table" aria-label="Team pages"><thead><tr><th scope="col">Page</th><th scope="col">Owner</th><th scope="col" class="num">Visits</th>
<th scope="col" class="num">Comments</th><th scope="col">Latest version</th><th scope="col">Updated</th><th scope="col">Last opened</th></tr></thead>
<tbody>${rows}</tbody></table></div>
<p class="meta">${o.more_pages ? `${count(o.more_pages, 'more page')} not listed. ` : ''}Pages set to private are left out. A visit counts each visitor once a day per page. <strong>Visits</strong> and new comments cover the ${o.days == null ? 'whole history' : rangeOf(o)}. The other columns cover all time.</p></figure>`);
}

export const TEAM_OUTCOMES_API = 'What happened to a team\'s pages over the last ' + OUTCOME_DAYS + ' days (`?days=365` or `?days=all`), the same for every member. '
  + '`totals` counts pages opened, visits, comments, versions published and the members who published them. `pages` has each page\'s owner, visits by others, comments and when it was last opened. '
  + '`attention` lists comments waiting for a page\'s owner (`unanswered`), pages nobody but their owner has opened (`unopened`) and popular pages without an update in ' + STALE_DAYS + ' days (`stale`). '
  + 'Private pages are left out. Never says who opened a page, or how many signed-in readers did';

// The report's searches reach back only as far as searches are kept.
export const OUTCOMES_API = 'What happened to your own pages over the last ' + OUTCOME_DAYS + ' days (`?days=365` or `?days=all`). '
  + '`pages` has each page\'s visits by others, signed-in readers and how many came back on another day, comments by others, visits to the latest version and when it was last opened. '
  + '`attention` lists comments waiting for your reply (`unanswered`), pages nobody else has opened (`unopened`), popular pages without an update in ' + STALE_DAYS + ' days (`stale`) and, for admins with `track-searches` on, '
  + 'searches that still find nothing (`searches`, kept ' + API_CALL_RETENTION_DAYS + ' days). Your own views are left out only where they were recorded as yours (`config track-people on`). Never names who opened a page';
