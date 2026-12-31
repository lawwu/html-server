// The review page: the artifact full width on top, its comments underneath.
// The commenting token lives in this origin's localStorage; artifacts can't read
// it because they render sandboxed (opaque origin).
import { renderClaims } from './claim-diff.js';
import { openRemix } from './remix.js';
import { showOrigins } from './run-origins.js';
import { reviewView } from './page-view.js';
import { visualComparison } from './compare.js';
import { sortableTables } from './tables.js';
import { privateFrame } from './private-frame.js';
import { openMove } from './move.js';
import { editingAddress, encodePath, openingAddress, opensInEditor } from './page-address.js';
import { browserSignIn, linkToSend } from './signin.js';
import { pageHash } from './view-spec.js';
import { latestRequest, singleAction } from './async-state.js';
import { commentForms, commentList, esc, openFeedback, when } from './comments.js';
import { freshnessStrip } from './freshness.js';
import { openMaintenance, proposalPanel, proposalTabs } from './maintenance.js';
const auth = browserSignIn();
const SLUG = document.body.dataset.slug;
const S = encodeURIComponent(SLUG); // for the API
const P = encodePath(SLUG); // for links: research/report.html
const $ = (id) => document.getElementById(id);
const commentHint = $('body').placeholder;
const kb = (n) => (n < 1024 ? `${n} B` : `${(n / 1024).toFixed(1)} KB`);

const initial = new URLSearchParams(location.search), direct = document.body.dataset.direct;
const standalone = (direct === 'named' || initial.has('open')) && !['visual', 'claims'].includes(initial.get('of'));
const htmlPage = !/\.(md|markdown|ipynb)$/i.test(SLUG);
const isClaim = id => typeof id === 'string' && /^[a-zA-Z0-9][\w.-]{0,95}$/.test(id);
let claim = !standalone && isClaim(initial.get('claim')) ? initial.get('claim') : null;
let claimVersion = Number(initial.get('v'));
const frames = latestRequest();
let meta, cur, pair, plan, proposal, view = 'page';
let place = ''; // the page's own #place (its tab or section), kept while a comparison is on show
let requestedProposal = initial.get('proposal');
const comparison = visualComparison($('comparison'), {
  auth, onPair: showVisual, onDiff: showDiff,
  onReload: ({ from, to }) => load(to, { visual: true, from }),
});
const loading = latestRequest(), diffs = latestRequest(), comments = latestRequest(), identity = latestRequest();
const writing = singleAction(syncControls);
const discussion = commentForms(auth, api, act, { frame: () => $('frame') }), feedback = latestRequest();
function syncControls() {
  const busy = loading.pending || writing.pending;
  $('ver').disabled = writing.pending;
  $('save').disabled = $('tok').disabled = writing.pending;
  for (const id of ['copy-view', 'remix', 'share-page', 'move-page', 'share-links', 'activity', 'mark-reviewed', 'maintain', 'hist']) $(id).disabled = busy || !meta;
  $('mark-reviewed').hidden = !meta?.needs_review || cur !== meta.latest_version;
  for (const el of document.querySelectorAll('#proposal button, #update-banner button')) el.disabled = busy || !meta;
  $('restore').disabled = $('show-feedback').disabled = busy || !meta;
  $('changes').disabled = busy || !meta || (view === 'page' && cur === 1);
  $('visual').hidden = view === 'visual' || !meta || meta.versions.length < 2;
  $('visual').disabled = busy;
  $('claims').hidden = view !== 'page' || !htmlPage || !meta || meta.versions.length < 2;
  $('claims').disabled = busy;
  $('diff-types').querySelector('[data-kind="claims"]').hidden = !htmlPage;
  for (const el of document.querySelectorAll('.compare-pair :is(select, button), [data-diff-type], #reload-comparison')) el.disabled = busy;
  for (const el of document.querySelectorAll('#claim-filter button, #diff-types button, #new button, #new textarea, #list button, #list textarea, #history button, #history select, #history input')) el.disabled = busy || !meta;
  $('new').setAttribute('aria-busy', String(writing.pending));
}

async function api(path, opts = {}) {
  const r = await auth.request(path, { ...opts, headers: opts.body ? { 'Content-Type': 'application/json' } : {} });
  const data = r.headers.get('Content-Type')?.includes('json') ? await r.json() : null;
  if (!r.ok) throw Object.assign(new Error(data?.error || r.statusText), { status: r.status });
  return data;
}

async function whoami() {
  const request = identity.start();
  if (!auth.signedIn) { $('signin').hidden = false; $('who').textContent = 'Reading as a guest.'; request.finish(); return; }
  try {
    // Ignore a stale result without cancelling the top bar's shared request.
    const me = await auth.identity({ verify: true });
    if (!request.current) return;
    $('who').textContent = `Signed in as ${me.name}`; // Sign out is in the top bar
    $('signin').hidden = true;
  } catch { if (request.current) { $('who').textContent = 'Could not verify sign-in. Try your token again.'; $('signin').hidden = false; } }
  finally { request.finish(); }
}

// Swap in a new iframe rather than changing src: re-pointing a frame adds
// Back-button entries, and some embedded browsers block re-navigating a frame.
// `html` is shown sandboxed, as the server serves it: no scripts, and no way to this
// page's token.
function setFrame({ url, html, title = 'Page' }) {
  frames.cancel();
  const f = document.createElement('iframe');
  f.id = 'frame';
  f.title = title;
  if (url && !standalone) f.name = 'html-server-review';
  if (url) reviewView(f, meta.url + '?v=' + cur);
  if (html != null) {
    f.setAttribute('sandbox', '');
    f.srcdoc = html;
  } else if (meta.visibility === 'private') {
    const request = frames.start();
    // The signal also closes a live data bridge when this frame is replaced.
    privateFrame(f, url, { auth, signal: request.signal, slug: meta.slug, hash: place }).catch((e) => {
      if (!request.current) return;
      clearPage();
      $('err').textContent = e.message;
    });
  } else f.src = url + place;
  $('frame-slot').replaceChildren(f);
}
// The rendered page has an opaque origin; only our current frame, after an actual
// user gesture, may request HTTP(S) navigation. Never trust a message's claimed origin.
addEventListener('message', (e) => {
  if (e.source !== $('frame')?.contentWindow || navigator.userActivation?.isActive !== true) return;
  if (e.data?.htmlServer === 'review-claim') {
    // An artifact may select a claim, never read or submit comments.
    if (!standalone && view === 'page' && !loading.pending && !writing.pending && meta &&
        (e.data.claim === null || isClaim(e.data.claim))) selectClaim(e.data.claim);
    return;
  }
  if (e.data?.htmlServer !== 'go') return;
  let url;
  try { url = new URL(e.data.href); } catch { return; }
  if (/^https?:$/.test(url.protocol)) location.assign(url.href);
});
function selectClaim(id, jump = true) {
  if (!meta || standalone) return;
  claim = id;
  claimVersion = cur;
  discussion.context(meta, cur, claim);
  $('claim-filter').hidden = !id;
  $('claim-open').textContent = id ? `View evidence · ${id}` : '';
  $('body').placeholder = id ? `Comment on ${id}` : commentHint;
  for (const el of $('list').children) el.hidden = !!id && el.dataset.claim !== id;
  $('no-claim-comments').hidden = !id || !!$('list').querySelector('.c:not([hidden])');
  if (jump) {
    if (view === 'page' && !standalone) history.replaceState(null, '', `?v=${cur}${id ? '&claim=' + id : ''}${pageHash(location.hash)}`);
    $('comments').scrollIntoView();
    if (meta.can_comment) $('body').focus({ preventScroll: true });
  }
}
$('claim-clear').onclick = () => selectClaim(null);
$('claim-open').onclick = () => {
  if (!claim) return;
  const open = () => {
    $('frame').contentWindow.postMessage({ htmlServer: 'show-claim', claim }, '*');
    $('frame-slot').scrollIntoView({ block: 'center' });
  };
  if (view === 'page') open();
  else { showPage(); $('frame').addEventListener('load', open, { once: true }); }
};
$('list').addEventListener('click', e => {
  if (e.target.dataset.filter && !writing.pending && !loading.pending) selectClaim(e.target.dataset.filter);
});

function selectMode(mode) {
  for (const button of document.querySelectorAll('#update-banner [data-mode]')) {
    button.setAttribute('aria-pressed', String(button.dataset.mode === mode));
  }
  if ($('proposal-hint')) $('proposal-hint').textContent = mode === 'preview' ? 'Scripts and remote files disabled' : '';
}

function setView(next, versions, anchor = '') {
  diffs.cancel();
  $('compare-notice').hidden = true;
  if (view === 'visual' && next !== 'visual') comparison.close();
  if (view === 'page') place = pageHash(location.hash);
  const switching = !!pair !== !!versions;
  $('copy-view').hidden = true;
  view = next;
  pair = versions;
  $('changes').textContent = pair ? 'Show page' : 'Show changes';
  $('ver').hidden = view === 'visual';
  $('frame-slot').hidden = view === 'visual' || view === 'claims';
  $('diff-types').hidden = view !== 'diff' && view !== 'claims';
  $('claim-comparison').hidden = view !== 'claims';
  $('claim-comparison').replaceChildren();
  // Comments, drafts, restore and feedback belong to the After version.
  if (pair && cur !== pair.to) {
    cur = pair.to;
    hideFeedback();
    $('list').replaceChildren();
    $('ctitle').textContent = 'Loading comments…';
    $('err').textContent = '';
    showVersionDetails();
    loadComments();
  }
  // Never offer a pending update's approval controls beside published versions.
  if (switching) maintenance();
  selectMode(view);
  $('body').placeholder = claim ? 'Comment on ' + claim : view === 'visual' ? `Comment on v${cur} (After). Choose Show page to quote text.` : commentHint;
  if (!$('history').hidden) showHistory();
  $('restore').textContent = view === 'visual' ? `Make v${cur} current` : 'Make this version current';
  if (view === 'claims') history.replaceState(null, '', '?of=claims&from=' + pair.from + '&to=' + pair.to);
  else if (view !== 'visual') {
    const id = !pair && cur === meta.latest_version && requestedProposal;
    history.replaceState(null, '', `?v=${cur}${standalone && !direct ? '&open=1' : ''}${id ? '&proposal=' + encodeURIComponent(id) : ''}${claim ? '&claim=' + claim : ''}${anchor || (view === 'page' ? place : '')}`);
  }
  syncControls();
}

function showPage(anchor) {
  setView('page', null, anchor);
  // A private page's frame is fetched with the token (setFrame), so it can use the page's own address.
  setFrame({ url: openingAddress(meta, { session: auth.session || meta.visibility === 'private', version: cur, query: { embed: 1 } }) });
}

function showVisual({ from, to }) {
  if (!meta || loading.pending) return;
  if (![from, to].every((n) => meta.versions.some((v) => v.n === n))) {
    showPage();
    $('compare-notice').textContent = `That comparison is unavailable. Showing v${cur}. Choose two versions in History.`;
    $('compare-notice').hidden = false;
    return;
  }
  frames.cancel();
  $('frame-slot').replaceChildren(); // unload the page, including its scripts
  setView('visual', { from, to });
  comparison.open(meta, pair);
}
/**
 * What changed between two versions (by default, into the one on show). The changes page is
 * fetched with the saved token, so a private page's show too; a frame pointed at it would
 * go without one.
 */
async function showDiff({ from = cur - 1, to = cur, source = false, mode = 'diff', claims = false } = {}) {
  if (!meta || loading.pending || writing.pending) return;
  if (mode === 'diff' && ![from, to].every(n => meta.versions.some(v => v.n === n))) {
    showPage();
    $('err').textContent = 'Comparison unavailable. Choose two versions in History.';
    return;
  }
  const proposed = mode !== 'diff';
  setView(claims ? 'claims' : mode, proposed ? null : { from, to });
  const kind = claims ? 'claims' : source ? 'source' : 'text';
  $('diff-types').querySelector('strong').textContent = 'v' + from + ' → v' + to;
  for (const b of $('diff-types').querySelectorAll('button')) b.setAttribute('aria-pressed', String(b.dataset.kind === kind));
  const request = diffs.start();
  if (claims) {
    frames.cancel();
    $('frame-slot').replaceChildren();
    const host = $('claim-comparison');
    host.textContent = 'Comparing evidence…';
    try {
      const result = await api('/api/artifacts/' + S + '/diff?of=claims&from=' + from + '&to=' + to, { signal: request.signal });
      if (request.current) renderClaims(host, result, P);
    } catch (e) {
      if (!request.current) return;
      if ([401, 403, 404].includes(e.status)) {
        clearPage();
        $('err').textContent = 'This page is unavailable or your access has changed.';
      } else host.textContent = e.message;
    } finally { request.finish(); }
    return;
  }
  const say = (msg) => `<p style="font:14px/1.5 system-ui,sans-serif;padding:1rem">${esc(msg)}</p>`;
  setFrame({ html: say(mode === 'preview' ? 'Loading preview…' : 'Loading changes…') });
  let html;
  try {
    if (mode === 'preview') {
      const result = await api(`/api/maintenance/preview/${encodeURIComponent(meta.slug)}?proposal=${proposal.id}`, { signal: request.signal });
      // The sandbox removes scripts and same-origin access. The first meta
      // policy also blocks resource requests before the reviewer approves.
      html = `<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:; base-uri 'none'; form-action 'none'">` + result.html;
    } else {
      const query = proposed ? `proposal=${proposal.id}` : `from=${from}&to=${to}`;
      const path = proposed ? encodeURIComponent(meta.slug) : P;
      const r = await auth.request(`/review/${path}/changes?${query}${source ? '&of=source' : ''}`, { signal: request.signal });
      if (request.current && !proposed && [401, 403, 404].includes(r.status)) {
        clearPage();
        $('err').textContent = 'This page is unavailable or your access has changed.';
        return;
      }
      html = r.ok ? await r.text() : say((await r.json().catch(() => null))?.error || r.statusText);
    }
  } catch (e) { html = say(e.message); }
  if (request.current) setFrame({ html, title: proposed ? (mode === 'preview' ? 'Proposed page' : 'Proposed changes') : 'Page' });
  request.finish();
}

function maintenance(message) {
  const latest = !pair && cur === meta.latest_version;
  const p = latest && plan?.pending;
  const mismatch = latest && requestedProposal && requestedProposal !== p?.id;
  proposal = mismatch ? null : p;
  if (proposal) requestedProposal = proposal.id;
  $('maintain').hidden = !meta.can_move || (!!meta.freshness && !plan);
  $('maintain').onclick = $('maintain').hidden ? null : () => openMaintenance(meta, plan, api, () => load(cur));
  $('update-result').textContent = message || (mismatch
    ? (meta.can_move ? 'This proposal is no longer pending.' : 'Sign in as the owner to review the proposed update.')
    : '');
  if (mismatch && plan?.pending) {
    const link = document.createElement('a');
    link.href = plan.pending.review_url;
    link.textContent = 'Review the new proposal';
    $('update-result').append(' ', link);
  }
  $('visual').textContent = proposal ? 'Compare published versions' : 'Compare visually';
  $('changes').hidden = !!proposal;
  $('jump').href = proposal ? '#ctitle' : '#comments';
  $('proposal').hidden = !proposal;
  $('proposal').innerHTML = proposal ? proposalPanel(plan) : '';
  $('update-banner').innerHTML = proposal ? proposalTabs(p, plan.freshness.status)
    : latest ? freshnessStrip(meta.freshness, meta.slug, cur, { shared: meta.visibility !== 'public' && !auth.session }) : '';
}

$('update-banner').onclick = (e) => {
  const mode = e.target.dataset.mode;
  if (!proposal || !mode || loading.pending || writing.pending) return;
  if (mode === 'page') showPage();
  else showDiff({ mode, source: mode === 'source' });
};
$('proposal').onclick = (e) => {
  const decision = e.target.dataset.decision;
  if (!proposal || !decision || loading.pending || writing.pending) return;
  const current = meta, id = proposal.id;
  const prompt = decision === 'approve'
    ? `Publish this update as v${cur + 1} for the current audience (${meta.visibility})? The agent’s summary will be visible to readers.`
    : `Reject this proposal? v${cur} will stay live.`;
  if (!confirm(prompt)) return;
  writing.run(async () => {
    try {
      const result = await api('/api/maintenance/decisions/' + encodeURIComponent(current.slug) + '?summary=1', {
        method: 'POST', body: JSON.stringify({ decision, proposal_id: id }),
      });
      if (meta !== current) return;
      requestedProposal = null;
      await load(result.latest_version, { message: decision === 'approve'
        ? `Approved and published v${result.latest_version}. Readers now see this version.`
        : `Proposal rejected. v${result.latest_version} is still live.` });
    } catch (err) {
      if (meta === current) $('proposal').querySelector('[role=alert]').textContent = err.message;
    }
  });
};

/** Every version, newest first, as on the History page; here, with the saved token, a private page's too. */
function showHistory() {
  const vs = meta.versions.slice().reverse();
  const opts = (sel) => vs.map((v) => `<option value="${v.n}"${v.n === sel ? ' selected' : ''}>v${v.n}</option>`).join('');
  const rows = vs.map((v) => `<tr><td class="vn" data-sort="${v.n}"><button data-view="${v.n}">v${v.n}</button>${v.n === meta.latest_version ? ' <span class="meta">current</span>' : ''}</td>
    <td class="nw" data-sort="${v.created_at}">${esc(when(v.created_at))}${v.verified_at != null ? `<div class="meta">Verified ${esc(when(v.verified_at))}</div>` : ''}</td><td class="nw">${esc(v.author)}</td><td>${esc(v.note)}</td><td class="num" data-sort="${v.size}">${kb(v.size)}</td>
    <td class="acts">${v.n > 1 ? `<button data-diff="${v.n}">changes</button>` : '<span class="meta">first</span>'}</td></tr>`).join('');
  $('history').innerHTML = `<h2>History</h2>
<p class="meta">${esc(meta.slug)} · ${vs.length} version${vs.length === 1 ? '' : 's'} · owned by ${esc(meta.owner)}</p>
${vs.length > 1 ? `<form class="compare">From <select name="from" aria-label="From version">${opts(pair?.from ?? meta.latest_version - 1)}</select>
  to <select name="to" aria-label="To version">${opts(pair?.to ?? meta.latest_version)}</select>
  <button name="of" value="visual">Compare visually</button>
  ${htmlPage ? '<button name="of" value="claims">Claims</button>' : ''}
  <button name="of" value="text">Visible text</button><button name="of" value="source">Source</button></form>` : ''}
<div class="scroll"><table class="versions" aria-label="Version history"><thead><tr><th>Version</th><th>Uploaded</th><th>By</th><th>Note</th><th class="num">Size</th><th>Changes</th></tr></thead>
<tbody>${rows}</tbody></table></div>
${meta.moves?.length ? `<h3>Moves</h3><ul>${meta.moves.map((m) => `<li>${esc(when(m.created_at))}: ${esc(m.old_path)} → ${esc(m.new_path)}</li>`).join('')}</ul>` : ''}`;
  sortableTables($('history'));
}

async function load(n, { diff = false, visual = false, claims = false, from, message = '' } = {}) {
  const request = loading.start();
  diffs.cancel(); comments.cancel(); hideFeedback();
  if (view === 'visual') comparison.close();
  syncControls();
  $('err').textContent = '';
  $('ctitle').textContent = 'Loading comments…';
  $('list').replaceChildren();
  let next, nextPlan;
  try {
    next = await api(`/api/artifacts/${S}`, { signal: request.signal });
  } catch (e) {
    if (request.current) {
      if ([401, 403, 404].includes(e.status)) {
        clearPage();
        if (visual) {
          $('compare-notice').textContent = 'This comparison is unavailable. Sign in or check your access to the page.';
          $('compare-notice').hidden = false;
          $('signin').querySelector('summary').textContent = 'Sign in to review';
        }
      } else if (meta && view !== 'page') showPage(); // the cancelled comparison can no longer finish
      if (requestedProposal) $('update-result').textContent = 'Sign in as the owner to review this proposal.';
      $('err').textContent = e.message;
      $('ctitle').textContent = 'Comments unavailable. Try selecting a version again.';
      if (cur) $('ver').value = String(cur);
      request.finish(); syncControls();
    }
    return;
  }
  if (request.current && direct === 'named' && opensInEditor(next.kind) && !next.synced && !initial.has('v')) {
    location.replace(editingAddress(next.slug, next.kind) + location.hash);
    return;
  }
  if (request.current && direct === 'named' && ['skill', 'prompt'].includes(next.kind)) {
    const path = encodePath(next.slug);
    location.replace(`/review/${path}/runs${location.search}${location.hash}`);
    return;
  }
  if (request.current && !standalone && next.can_move && next.freshness) {
    try {
      nextPlan = await api('/api/maintenance/pages/' + encodeURIComponent(next.slug), { signal: request.signal });
      if (nextPlan.base_version !== next.latest_version) throw new Error('A newer version is available.');
    } catch (e) {
      nextPlan = null;
      message = `Maintenance unavailable. ${e.message} Reload to try again.`;
    }
  }
  if (!request.current) return;
  const anchor = !standalone && (!meta || n === cur) && /^#comment-\d+$/.test(location.hash) ? location.hash : '';
  meta = next;
  plan = nextPlan;
  pair = null;
  cur = Number.isSafeInteger(n) && n > 0 && n <= meta.latest_version ? n : meta.latest_version;
  showVersionDetails();
  maintenance(message);
  const params = new URLSearchParams(location.search);
  const openMoveOnLoad = meta.can_move && params.get('move');
  const openPlanOnLoad = meta.can_move && params.get('maintenance');
  const openShareOnLoad = meta.can_move && params.get('share');
  const openActivityOnLoad = params.get('activity');
  request.finish();
  if (visual) showVisual({ from: from ?? Math.max(cur - 1, 1), to: n ?? cur });
  else if (claims) showDiff({ claims, from: from ?? Math.max(cur - 1, 1), to: n ?? cur });
  else if (diff) showDiff();
  else if (proposal && !anchor && !claim) showDiff({ mode: 'preview' });
  else showPage(anchor);
  if (openMoveOnLoad) $('move-page').click();
  else if (openPlanOnLoad) $('maintain').click();
  else if (openShareOnLoad) $('share-page').click();
  else if (openActivityOnLoad) $('activity').click();
  if (standalone) document.body.classList.add('standalone');
  else {
    if ((direct === 'history' || initial.has('history')) && $('history').hidden) $('hist').click();
    initial.delete('history');
    loadComments(anchor);
  }
}

function showVersionDetails() {
  if (claim && claimVersion && claimVersion !== cur) claim = null;
  selectClaim(claim, false);
  const version = meta.versions.find(v => v.n === cur);
  $('review-runs').hidden = !['skill', 'prompt'].includes(meta.kind);
  $('review-runs').href = `/review/${P}/runs?v=${cur}`;
  showOrigins(version?.produced_by_run ? meta.slug : null, cur);
  $('remix').hidden = meta.role !== 'owner' || !/\.html?$/i.test(meta.slug) || !version || version.bundled;
  $('remix').onclick = () => openRemix({
    source: '/api/artifacts/' + S + '/versions/' + version.n, name: meta.slug,
    origin: meta.slug + ' v' + version.n, digest: version.sha256,
  });
  $('signin').querySelector('summary').textContent = 'Sign in to comment';
  document.title = `Review: ${meta.title}`;
  $('title').textContent = meta.title;
  $('ver').innerHTML = meta.versions.slice().reverse().map((v) =>
    `<option value=${v.n} ${v.n === cur ? 'selected' : ''}>v${v.n}${v.n === meta.latest_version ? ' (current)' : ''} · ${esc(v.author)}${v.note ? ` · ${esc(v.note)}` : ''}</option>`).join('');
  $('new').hidden = auth.signedIn && !meta.can_comment;
  $('role').hidden = !meta.role || meta.role === 'owner';
  $('role').textContent = meta.role || '';
  $('share-page').hidden = false;
  $('edit-note').hidden = !meta.can_edit || !(meta.kind === 'sheet' || /\.(md|markdown)$/i.test(meta.slug)) || meta.synced || cur !== meta.latest_version;
  $('edit-note').href = editingAddress(meta.slug, meta.kind);
  $('activity').hidden = false;
  Object.assign($('activity').dataset, { activity: meta.slug, title: meta.title });
  $('move-page').hidden = !meta.can_move;
  $('share-links').hidden = !meta.can_move;
  $('share-links').onclick = async () => (await import('./share-links.js')).openShareLinks({ slug: meta.slug, title: meta.title, version: cur, api });
  $('move-page').onclick = () => openMove([meta.slug], (out) => { location.href = `/review/${encodePath(out[0].slug)}`; });
  $('restore').hidden = cur === meta.latest_version || !meta.can_edit;
  $('open').href = openingAddress(meta, { session: auth.session, version: cur, alone: !!auth.token });
}

async function loadComments(anchor) {
  const request = comments.start(), version = cur;
  try {
    const all = await api(`/api/artifacts/${S}/comments?version=${version}`, { signal: request.signal });
    if (!request.current) return;
    const { total, open, html } = commentList(all, meta.can_comment);
    const label = `Comments on v${version}${total ? ` (${total}${open < total ? `, ${open} open` : ''})` : ''}`;
    $('ctitle').textContent = label;
    $('jump').textContent = total ? `Comments (${total})` : 'Comments';
    $('list').innerHTML = total ? html : '<p class="meta">No comments on this version yet.</p>';
    discussion.restore(); discussion.mark(all);
    selectClaim(claim, !!claim && !anchor && !writing.pending && view === 'page');
    syncControls();
    if (anchor && location.hash === anchor) {
      const target = $(anchor.slice(1));
      if (target) { target.focus({ preventScroll: true }); target.scrollIntoView({ block: 'center' }); }
      else $('err').textContent = 'This comment is no longer available.';
    }
  } catch (e) {
    if (!request.current) return;
    if ([401, 403, 404].includes(e.status)) clearPage();
    else $('ctitle').textContent = `Comments on v${version}`;
    $('err').textContent = e.message;
  }
  finally { request.finish(); }
}

async function act(fn, id) {
  if (loading.pending || !meta) return;
  const current = meta;
  await writing.run(async () => {
    hideFeedback();
    try {
      await fn();
      if (current !== meta) return;
      // Posting or removing a comment can move the page in or out of the review list.
      if (meta.visibility === 'private' && !meta.can_move) {
        const update = await api(`/api/artifacts/${S}?summary=1`);
        if (current !== meta) return;
        if (update.role !== meta.role || update.latest_version !== meta.latest_version) return load(cur);
        meta.needs_review = update.needs_review;
      }
      await loadComments();
    } catch (e) {
      if (current !== meta) return;
      if ([401, 403, 404].includes(e.status)) await load(cur);
      if (meta === current || !meta) discussion.error(e.message, id);
    }
  });
}

function hideFeedback() {
  feedback.cancel();
  $('feedback').hidden = true;
  $('show-feedback').setAttribute('aria-expanded', 'false');
  $('feedback-text').value = '';
  $('feedback-status').textContent = '';
}
$('hide-feedback').onclick = () => { hideFeedback(); $('show-feedback').focus(); };
$('show-feedback').onclick = async () => {
  if (!$('feedback').hidden) return hideFeedback();
  const request = feedback.start(), status = $('feedback-status'), text = $('feedback-text');
  $('show-feedback').setAttribute('aria-expanded', 'true');
  $('feedback').hidden = false;
  $('copy-feedback').hidden = text.hidden = true;
  status.textContent = 'Checking open threads…';
  try {
    const url = `/api/artifacts/${encodeURIComponent(meta.slug)}`;
    const [all, page] = await Promise.all(['/comments', '?summary=1'].map((path) => api(url + path, { signal: request.signal })));
    if (!request.current) return;
    if (meta.draft_key !== page.draft_key || meta.created_at !== page.created_at) throw new Error('Page or account changed. Reload to review the latest feedback.');
    text.value = openFeedback(page, cur, all);
    status.textContent = text.value ? '' : 'No open threads on any version.';
    $('copy-feedback').hidden = text.hidden = !text.value;
    if (text.value) {
      // Assigning the value puts the caret at the end. Start at the heading on every open.
      text.setSelectionRange(0, 0);
      text.focus();
      text.scrollTop = 0;
    }
  } catch (e) { if (request.current) status.textContent = e.message; }
  finally { request.finish(); }
};
$('copy-feedback').onclick = async () => {
  const text = $('feedback-text'), value = text.value;
  if (!value) return;
  try {
    await navigator.clipboard.writeText(value);
    if (value === text.value) $('feedback-status').textContent = 'Feedback copied.';
  } catch {
    if (value !== text.value) return;
    text.focus(); text.select();
    $('feedback-status').textContent = 'Press Ctrl+C or ⌘C to copy the selected feedback.';
  }
};

$('ver').onchange = (e) => { requestedProposal = null; load(Number(e.target.value)); };
$('changes').onclick = () => (view === 'page' ? showDiff() : showPage());
$('claims').onclick = () => showDiff({ claims: true, from: Math.max(1, cur - 1), to: Math.max(2, cur) });
$('diff-types').onclick = e => {
  const kind = e.target.dataset.kind;
  if (kind && pair) showDiff({ ...pair, claims: kind === 'claims', source: kind === 'source' });
};
$('visual').onclick = () => {
  showVisual(pair ?? { from: Math.max(1, cur - 1), to: Math.max(2, cur) });
  scrollTo(0, 0);
};
$('hist').onclick = () => {
  const h = $('history');
  h.hidden = !h.hidden;
  $('hist').setAttribute('aria-expanded', String(!h.hidden));
  if (!h.hidden && meta) { showHistory(); syncControls(); h.scrollIntoView({ block: 'nearest' }); }
};
$('history').onclick = (e) => {
  const { view, diff } = e.target.dataset;
  if (view || diff) { requestedProposal = null; load(Number(view || diff), { diff: !!diff }); }
};
$('history').onsubmit = (e) => {
  e.preventDefault();
  const f = e.target.elements;
  const versions = { from: Number(f.from.value), to: Number(f.to.value) };
  const of = e.submitter?.value;
  $('history').hidden = true;
  $('hist').setAttribute('aria-expanded', 'false');
  if (of === 'visual') showVisual(versions);
  else showDiff({ ...versions, source: of === 'source', claims: of === 'claims' });
  scrollTo(0, 0);
};
$('restore').onclick = () => act(async () => {
  if (!confirm(`Make v${cur} the current version? This adds a new version; nothing is deleted.`)) return;
  // By the page's exact name: the URL may say /review/plan for plan.html, and writes never guess.
  const current = meta;
  const m = await api(`/api/artifacts/${encodeURIComponent(meta.slug)}/versions/${cur}/restore?summary=1`, { method: 'POST' });
  if (meta === current) await load(m.latest_version);
});
$('share-page').onclick = async () => {
  const { openShare } = await import('./share.js');
  if (!meta) return;
  const version = cur, old = cur !== meta.latest_version;
  openShare({ slug: meta.slug, title: meta.title, version, api, copy: async (page) => {
    const url = linkToSend(page, old ? version : null, { hash: view === 'page' ? pageHash(location.hash) : '' });
    try { await navigator.clipboard.writeText(url); return true; } catch { prompt('Copy this link', url); return false; }
  }, changed: async () => {
    // Who may read it, and by which link, is new; the version and any draft on show stay.
    const current = meta;
    try {
      const next = await api(`/api/artifacts/${S}`);
      if (meta === current) { meta = next; showVersionDetails(); syncControls(); }
    } catch { /* the dialog says so */ }
  } });
};
$('mark-reviewed').onclick = () => act(() =>
  api(`/api/artifacts/${encodeURIComponent(meta.slug)}/reviewed`, { method: 'POST', body: JSON.stringify({ version: cur }) }));
function clearPage() {
  $('review-runs').hidden = true;
  showOrigins(null);
  frames.cancel(); diffs.cancel(); comments.cancel(); hideFeedback();
  document.body.classList.remove('standalone');
  meta = cur = pair = plan = proposal = null;
  view = 'page';
  comparison.close();
  $('claim-comparison').replaceChildren();
  $('claim-comparison').hidden = $('diff-types').hidden = $('claim-filter').hidden = $('no-claim-comments').hidden = true;
  $('copy-view').hidden = $('remix').hidden = true;
  $('remix').onclick = null;
  document.querySelector('.remix-dialog')?.close();
  $('maintain').onclick = null;
  document.querySelector('.maintenance-dialog')?.close();
  $('maintain').hidden = $('proposal').hidden = true;
  for (const id of ['proposal', 'update-banner', 'update-result']) $(id).replaceChildren();
  discussion.context(null);
  discussion.mark([]);
  $('list').replaceChildren();
  $('role').textContent = '';
  for (const id of ['role', 'edit-note', 'new']) $(id).hidden = true;
  $('edit-note').removeAttribute('href');
  for (const dialog of document.querySelectorAll('dialog.link-dialog, dialog.share-dialog, dialog.ask-dialog')) { dialog.close(); dialog.remove(); }
  $('history').replaceChildren();
  $('history').hidden = true;
  $('hist').setAttribute('aria-expanded', 'false');
  $('body').placeholder = commentHint;
  $('title').textContent = '';
  $('open').removeAttribute('href');
  $('ver').replaceChildren();
  $('share-page').hidden = $('move-page').hidden = $('share-links').hidden = $('activity').hidden = $('restore').hidden = $('compare-notice').hidden = true;
  $('changes').hidden = false;
  $('changes').textContent = 'Show changes';
  $('jump').href = '#comments';
  $('frame-slot').hidden = $('ver').hidden = true;
  $('jump').textContent = 'Comments';
  document.title = 'Review';
  $('frame-slot').replaceChildren();
  $('ctitle').textContent = 'Comments unavailable.';
  if (!auth.signedIn) {
    $('signin').querySelector('summary').textContent = 'Sign in to review';
    if (direct) $('signin').open = true;
  }
  syncControls();
}

function refreshIdentity() {
  // Keep an explicitly requested proposal, never one discovered under
  // another account. Remove it even when the next account can't read.
  if (requestedProposal && !initial.has('proposal')) {
    requestedProposal = null;
    const url = new URL(location.href);
    url.searchParams.delete('proposal');
    history.replaceState(null, '', url);
  }
  clearPage();
  whoami();
  loadRequested();
}
auth.subscribe(refreshIdentity);
addEventListener('pageshow', (event) => { if (event.persisted) refreshIdentity(); });
$('save').onclick = () => {
  const previous = auth.token;
  auth.save($('tok').value);
  $('tok').value = '';
  if (auth.token === previous) refreshIdentity();
};

function loadRequested() {
  const params = new URLSearchParams(location.search);
  const visual = !standalone && params.get('of') === 'visual';
  const claims = !standalone && params.get('of') === 'claims';
  const requested = params.get(visual || claims ? 'to' : 'v');
  load(requested == null ? undefined : Number(requested), { visual, claims, from: params.has('from') ? Number(params.get('from')) : undefined });
}
whoami();
loadRequested();
