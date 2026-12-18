// The review page: the artifact full width on top, its comments underneath.
// The commenting token lives in this origin's localStorage; artifacts can't read
// it because they render sandboxed (opaque origin).
import { sortableTables } from './tables.js';
import { openMove } from './move.js';
import { browserSignIn, readingPath } from './signin.js';
import { latestRequest, singleAction } from './async-state.js';
import { commentForms, commentList, esc, openFeedback, when } from './comments.js';
import { freshnessStrip } from './freshness.js';
import { openMaintenance, proposalPanel, proposalTabs } from './maintenance.js';
const auth = browserSignIn();
const SLUG = document.body.dataset.slug;
const S = encodeURIComponent(SLUG); // for the API
const P = SLUG.split('/').map(encodeURIComponent).join('/'); // for links: research/report.html
const $ = (id) => document.getElementById(id);
const kb = (n) => (n < 1024 ? `${n} B` : `${(n / 1024).toFixed(1)} KB`);

let meta, cur, proposal, view = 'page';
let requestedProposal = new URLSearchParams(location.search).get('proposal');
const loading = latestRequest(), diffs = latestRequest(), comments = latestRequest(), identity = latestRequest();
const writing = singleAction(syncControls);
const discussion = commentForms(auth, api, act, { frame: () => $('frame') }), feedback = latestRequest();
function syncControls() {
  const busy = loading.pending || writing.pending;
  $('ver').disabled = writing.pending;
  $('save').disabled = $('tok').disabled = writing.pending;
  $('move-page').disabled = busy || !meta;
  $('maintain').disabled = busy || !meta;
  for (const el of document.querySelectorAll('#proposal button, #update-banner button')) el.disabled = busy || !meta;
  $('restore').disabled = $('show-feedback').disabled = busy || !meta;
  $('changes').disabled = busy || !meta || cur === 1;
  for (const el of document.querySelectorAll('#new button, #new textarea, #list button, #list textarea, #history button, #history select, #history input')) el.disabled = busy || !meta;
  $('new').setAttribute('aria-busy', String(writing.pending));
}

async function api(path, opts = {}) {
  const r = await auth.request(path, { ...opts, headers: opts.body ? { 'Content-Type': 'application/json' } : {} });
  const data = r.headers.get('Content-Type')?.includes('json') ? await r.json() : null;
  if (!r.ok) throw new Error(data?.error || r.statusText);
  return data;
}

async function whoami() {
  const request = identity.start();
  if (!auth.signedIn) { $('signin').hidden = false; $('who').textContent = 'Reading as a guest.'; request.finish(); return; }
  try {
    const me = await api('/api/me', { signal: request.signal }); // verify access here; the top bar may use a cached name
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
  const f = document.createElement('iframe');
  f.id = 'frame';
  f.title = title;
  if (html != null) {
    f.setAttribute('sandbox', '');
    f.srcdoc = html;
  } else f.src = url;
  $('frame').replaceWith(f);
}
// The rendered page has an opaque origin; only our current frame, after an actual
// user gesture, may request HTTP(S) navigation. Never trust a message's claimed origin.
addEventListener('message', (e) => {
  if (e.source !== $('frame')?.contentWindow || e.data?.htmlServer !== 'go' || navigator.userActivation?.isActive !== true) return;
  let url;
  try { url = new URL(e.data.href); } catch { return; }
  if (/^https?:$/.test(url.protocol)) location.assign(url.href);
});
function selectMode(mode) {
  view = mode;
  for (const button of document.querySelectorAll('#update-banner [data-mode]')) {
    button.setAttribute('aria-pressed', String(button.dataset.mode === mode));
  }
  if ($('proposal-hint')) $('proposal-hint').textContent = mode === 'preview' ? 'Scripts and remote files disabled' : '';
}
function showPage() { diffs.cancel(); selectMode('page'); $('changes').textContent = 'Show changes'; setFrame({ url: `${readingPath(meta, auth.session)}?v=${cur}&embed=1` }); }
/**
 * What changed between two versions (by default, into the one on show). The changes page is
 * fetched with the saved token, so a private page's show too; a frame pointed at it would
 * go without one.
 */
async function showDiff({ from = cur - 1, to = cur, source = false, mode = 'diff' } = {}) {
  if (!meta || loading.pending) return;
  selectMode(mode);
  const proposed = mode !== 'diff';
  $('changes').textContent = proposed ? 'Show changes' : 'Show page';
  const request = diffs.start();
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
      html = r.ok ? await r.text() : say((await r.json().catch(() => null))?.error || r.statusText);
    }
  } catch (e) { html = say(e.message); }
  if (request.current) setFrame({ html, title: proposed ? (mode === 'preview' ? 'Proposed page' : 'Proposed changes') : 'Page' });
  request.finish();
}

function maintenance(plan, message) {
  const latest = cur === meta.latest_version;
  const p = latest && plan?.pending;
  const mismatch = requestedProposal && requestedProposal !== p?.id;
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
      const result = await api('/api/maintenance/decisions/' + encodeURIComponent(current.slug), {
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
${vs.length > 1 ? `<form class="compare">Compare <select name="from" aria-label="From version">${opts(meta.latest_version - 1)}</select>
  with <select name="to" aria-label="To version">${opts(meta.latest_version)}</select>
  <label><input type="checkbox" name="source"> HTML source</label> <button>Show changes</button></form>` : ''}
<div class="scroll"><table class="versions" aria-label="Version history"><thead><tr><th>Version</th><th>Uploaded</th><th>By</th><th>Note</th><th class="num">Size</th><th>Changes</th></tr></thead>
<tbody>${rows}</tbody></table></div>
${meta.moves?.length ? `<h3>Moves</h3><ul>${meta.moves.map((m) => `<li>${esc(when(m.created_at))}: ${esc(m.old_path)} → ${esc(m.new_path)}</li>`).join('')}</ul>` : ''}`;
  sortableTables($('history'));
}

async function load(n, { diff = false, message = '' } = {}) {
  const request = loading.start();
  diffs.cancel(); comments.cancel(); hideFeedback();
  syncControls();
  $('err').textContent = '';
  $('ctitle').textContent = 'Loading comments…';
  $('list').replaceChildren();
  let next, plan;
  try {
    next = await api(`/api/artifacts/${S}`, { signal: request.signal });
  } catch (e) {
    if (request.current) {
      if (meta && view !== 'page') showPage(); // the cancelled comparison can no longer finish
      if (requestedProposal) $('update-result').textContent = 'Sign in as the owner to review this proposal.';
      $('err').textContent = e.message;
      $('ctitle').textContent = 'Comments unavailable. Try selecting a version again.';
      if (cur) $('ver').value = String(cur);
      request.finish(); syncControls();
    }
    return;
  }
  if (request.current && next.can_move && next.freshness) {
    try {
      plan = await api('/api/maintenance/pages/' + encodeURIComponent(next.slug), { signal: request.signal });
      if (plan.base_version !== next.latest_version) throw new Error('A newer version is available.');
    } catch (e) {
      plan = null;
      message = `Maintenance unavailable. ${e.message} Reload to try again.`;
    }
  }
  if (!request.current) return;
  const anchor = (!meta || n === cur) && /^#comment-\d+$/.test(location.hash) ? location.hash : '';
  meta = next;
  cur = Number.isSafeInteger(n) && n > 0 && n <= meta.latest_version ? n : meta.latest_version;
  discussion.context(meta, cur);
  document.title = `Review: ${meta.title}`;
  $('title').textContent = meta.title;
  $('ver').innerHTML = meta.versions.slice().reverse().map((v) =>
    `<option value=${v.n} ${v.n === cur ? 'selected' : ''}>v${v.n}${v.n === meta.latest_version ? ' (current)' : ''} · ${esc(v.author)}${v.note ? ` · ${esc(v.note)}` : ''}</option>`).join('');
  $('move-page').hidden = !meta.can_move;
  $('share-links').hidden = !meta.can_move;
  $('share-links').onclick = async () => (await import('./share-links.js')).openShareLinks({ slug: meta.slug, title: meta.title, version: cur, api });
  $('move-page').onclick = () => openMove([meta.slug], (out) => { location.href = `/review/${out[0].slug.split('/').map(encodeURIComponent).join('/')}`; });
  const openMoveOnLoad = meta.can_move && new URLSearchParams(location.search).get('move');
  const openPlanOnLoad = meta.can_move && new URLSearchParams(location.search).get('maintenance');
  $('restore').hidden = cur === meta.latest_version || !meta.can_edit;
  maintenance(plan, message);
  if (!$('history').hidden) showHistory();
  // Through the share link, like the frame: a private page's own address needs a token a
  // new tab doesn't send, so it would 404 there.
  $('open').href = `${readingPath(meta, auth.session)}?v=${cur}`;
  history.replaceState(null, '', `?v=${cur}${requestedProposal ? '&proposal=' + encodeURIComponent(requestedProposal) : ''}${anchor}`);
  request.finish(); syncControls();
  if (openMoveOnLoad) $('move-page').click();
  else if (openPlanOnLoad) $('maintain').click();
  if (diff) showDiff();
  else if (proposal && !anchor) showDiff({ mode: 'preview' });
  else showPage();
  loadComments(anchor);
}

async function loadComments(anchor) {
  const request = comments.start(), version = cur;
  try {
    const all = await api(`/api/artifacts/${S}/comments?version=${version}`, { signal: request.signal });
    if (!request.current) return;
    const { total, open, html } = commentList(all, auth.signedIn);
    const label = `Comments on v${version}${total ? ` (${total}${open < total ? `, ${open} open` : ''})` : ''}`;
    $('ctitle').textContent = label;
    $('jump').textContent = total ? `Comments (${total})` : 'Comments';
    $('list').innerHTML = total ? html : '<p class="meta">No comments on this version yet.</p>';
    discussion.restore(); discussion.mark(all);
    syncControls();
    if (anchor && location.hash === anchor) {
      const target = $(anchor.slice(1));
      if (target) { target.focus({ preventScroll: true }); target.scrollIntoView({ block: 'center' }); }
      else $('err').textContent = 'This comment is no longer available.';
    }
  } catch (e) { if (request.current) { $('ctitle').textContent = `Comments on v${version}`; $('err').textContent = e.message; } }
  finally { request.finish(); }
}

async function act(fn, id) {
  if (loading.pending || !meta) return;
  const current = meta;
  await writing.run(async () => {
    hideFeedback();
    try { await fn(); if (current === meta) await loadComments(); }
    catch (e) { if (current === meta) discussion.error(e.message, id); }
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
$('changes').onclick = () => (view === 'diff' ? showPage() : showDiff());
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
  showDiff({ from: Number(f.from.value), to: Number(f.to.value), source: f.source.checked });
};
$('restore').onclick = () => act(async () => {
  if (!confirm(`Make v${cur} the current version? This adds a new version; nothing is deleted.`)) return;
  // By the page's exact name: the URL may say /review/plan for plan.html, and writes never guess.
  const current = meta;
  const m = await api(`/api/artifacts/${encodeURIComponent(meta.slug)}/versions/${cur}/restore`, { method: 'POST' });
  if (meta === current) await load(m.latest_version);
});
function refreshIdentity() {
  meta = null;
  proposal = null;
  $('maintain').onclick = null;
  document.querySelector('.maintenance-dialog')?.close();
  $('maintain').hidden = $('proposal').hidden = true;
  for (const id of ['proposal', 'update-banner', 'update-result']) $(id).replaceChildren();
  discussion.context(null);
  $('history').replaceChildren();
  $('title').textContent = '';
  $('open').removeAttribute('href');
  $('ver').replaceChildren();
  $('move-page').hidden = $('restore').hidden = true;
  document.title = 'Review';
  setFrame({ html: '' });
  whoami();
  load(cur);
}
auth.subscribe(refreshIdentity);
$('save').onclick = () => {
  const previous = auth.token;
  auth.save($('tok').value);
  $('tok').value = '';
  if (auth.token === previous) refreshIdentity();
};

whoami();
load(Number(new URLSearchParams(location.search).get('v')) || 0);
