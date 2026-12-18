// The review page: the artifact full width on top, its comments underneath.
// The commenting token lives in this origin's localStorage; artifacts can't read
// it because they render sandboxed (opaque origin).
import { visualComparison } from './compare.js';
import { sortableTables } from './tables.js';
import { openMove } from './move.js';
import { browserSignIn, readingPath } from './signin.js';
import { latestRequest, singleAction } from './async-state.js';
import { commentForms, commentList, esc, openFeedback, when } from './comments.js';
const auth = browserSignIn();
const SLUG = document.body.dataset.slug;
const S = encodeURIComponent(SLUG); // for the API
const P = SLUG.split('/').map(encodeURIComponent).join('/'); // for links: research/report.html
const $ = (id) => document.getElementById(id);
const commentHint = $('body').placeholder;
const kb = (n) => (n < 1024 ? `${n} B` : `${(n / 1024).toFixed(1)} KB`);

let meta, cur, pair, view = 'page';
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
  $('move-page').disabled = $('share-links').disabled = $('hist').disabled = busy || !meta;
  $('restore').disabled = $('show-feedback').disabled = busy || !meta;
  $('changes').disabled = busy || !meta || (view === 'page' && cur === 1);
  $('visual').hidden = view === 'visual' || !meta || meta.versions.length < 2;
  $('visual').disabled = busy;
  for (const el of document.querySelectorAll('.compare-pair :is(select, button), [data-diff-type], #reload-comparison')) el.disabled = busy;
  for (const el of document.querySelectorAll('#new button, #new textarea, #list button, #list textarea, #history button, #history select, #history input')) el.disabled = busy || !meta;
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
function setFrame({ url, html }) {
  const f = document.createElement('iframe');
  f.id = 'frame';
  f.title = 'Page';
  if (html != null) {
    f.setAttribute('sandbox', '');
    f.srcdoc = html;
  } else f.src = url;
  $('frame-slot').replaceChildren(f);
}
// The rendered page has an opaque origin; only our current frame, after an actual
// user gesture, may request HTTP(S) navigation. Never trust a message's claimed origin.
addEventListener('message', (e) => {
  if (e.source !== $('frame')?.contentWindow || e.data?.htmlServer !== 'go' || navigator.userActivation?.isActive !== true) return;
  let url;
  try { url = new URL(e.data.href); } catch { return; }
  if (/^https?:$/.test(url.protocol)) location.assign(url.href);
});
function setView(next, versions, anchor = '') {
  diffs.cancel();
  $('compare-notice').hidden = true;
  if (view === 'visual' && next !== 'visual') comparison.close();
  view = next;
  pair = versions;
  $('changes').textContent = view === 'page' ? 'Show changes' : 'Show page';
  $('frame-slot').hidden = $('ver').hidden = view === 'visual';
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
  $('body').placeholder = view === 'visual' ? `Comment on v${cur} (After). Choose Show page to quote text.` : commentHint;
  if (!$('history').hidden) showHistory();
  $('restore').textContent = view === 'visual' ? `Make v${cur} current` : 'Make this version current';
  if (view !== 'visual') history.replaceState(null, '', `?v=${cur}${anchor}`);
  syncControls();
}

function showPage(anchor) {
  setView('page', null, anchor);
  setFrame({ url: `${readingPath(meta, auth.session)}?v=${cur}&embed=1` });
}

function showVisual({ from, to }) {
  if (!meta || loading.pending) return;
  if (![from, to].every((n) => meta.versions.some((v) => v.n === n))) {
    showPage();
    $('compare-notice').textContent = `That comparison is unavailable. Showing v${cur}. Choose two versions in History.`;
    $('compare-notice').hidden = false;
    return;
  }
  if (view !== 'visual') $('frame-slot').replaceChildren(); // unload the page, including its scripts
  setView('visual', { from, to });
  comparison.open(meta, pair);
}
/**
 * What changed between two versions (by default, into the one on show). The changes page is
 * fetched with the saved token, so a private page's show too; a frame pointed at it would
 * go without one.
 */
async function showDiff({ from = cur - 1, to = cur, source = false } = {}) {
  if (!meta || loading.pending) return;
  setView('diff', { from, to });
  const request = diffs.start();
  const say = (msg) => `<p style="font:14px/1.5 system-ui,sans-serif;padding:1rem">${esc(msg)}</p>`;
  setFrame({ html: say('Loading changes…') });
  let html;
  try {
    const r = await auth.request(`/review/${P}/changes?from=${from}&to=${to}${source ? '&of=source' : ''}`, { signal: request.signal });
    html = r.ok ? await r.text() : say((await r.json().catch(() => null))?.error || r.statusText);
  } catch (e) { html = say(e.message); }
  if (request.current) setFrame({ html });
  request.finish();
}

/** Every version, newest first, as on the History page; here, with the saved token, a private page's too. */
function showHistory() {
  const vs = meta.versions.slice().reverse();
  const opts = (sel) => vs.map((v) => `<option value="${v.n}"${v.n === sel ? ' selected' : ''}>v${v.n}</option>`).join('');
  const rows = vs.map((v) => `<tr><td class="vn" data-sort="${v.n}"><button data-view="${v.n}">v${v.n}</button>${v.n === meta.latest_version ? ' <span class="meta">current</span>' : ''}</td>
    <td class="nw" data-sort="${v.created_at}">${esc(when(v.created_at))}</td><td class="nw">${esc(v.author)}</td><td>${esc(v.note)}</td><td class="num" data-sort="${v.size}">${kb(v.size)}</td>
    <td class="acts">${v.n > 1 ? `<button data-diff="${v.n}">changes</button>` : '<span class="meta">first</span>'}</td></tr>`).join('');
  $('history').innerHTML = `<h2>History</h2>
<p class="meta">${esc(meta.slug)} · ${vs.length} version${vs.length === 1 ? '' : 's'} · owned by ${esc(meta.owner)}</p>
${vs.length > 1 ? `<form class="compare">From <select name="from" aria-label="From version">${opts(pair?.from ?? meta.latest_version - 1)}</select>
  to <select name="to" aria-label="To version">${opts(pair?.to ?? meta.latest_version)}</select>
  <button name="of" value="visual">Compare visually</button>
  <button name="of" value="text">Visible text</button><button name="of" value="source">Source</button></form>` : ''}
<div class="scroll"><table class="versions" aria-label="Version history"><thead><tr><th>Version</th><th>Uploaded</th><th>By</th><th>Note</th><th class="num">Size</th><th>Changes</th></tr></thead>
<tbody>${rows}</tbody></table></div>
${meta.moves?.length ? `<h3>Moves</h3><ul>${meta.moves.map((m) => `<li>${esc(when(m.created_at))}: ${esc(m.old_path)} → ${esc(m.new_path)}</li>`).join('')}</ul>` : ''}`;
  sortableTables($('history'));
}

async function load(n, { diff = false, visual = false, from } = {}) {
  const request = loading.start();
  diffs.cancel(); comments.cancel(); hideFeedback();
  if (view === 'visual') comparison.close();
  syncControls();
  $('err').textContent = '';
  $('ctitle').textContent = 'Loading comments…';
  $('list').replaceChildren();
  let next;
  try { next = await api(`/api/artifacts/${S}`, { signal: request.signal }); } catch (e) {
    if (request.current) {
      if ([401, 403, 404].includes(e.status)) {
        clearPage();
        if (visual) {
          $('compare-notice').textContent = 'This comparison is unavailable. Sign in or check your access to the page.';
          $('compare-notice').hidden = false;
          $('signin').querySelector('summary').textContent = 'Sign in to review';
        }
      } else if (meta && view !== 'page') showPage(); // the cancelled comparison can no longer finish
      $('err').textContent = e.message;
      $('ctitle').textContent = 'Comments unavailable. Try selecting a version again.';
      if (cur) $('ver').value = String(cur);
      request.finish(); syncControls();
    }
    return;
  }
  if (!request.current) return;
  const anchor = (!meta || n === cur) && /^#comment-\d+$/.test(location.hash) ? location.hash : '';
  meta = next;
  cur = Number.isSafeInteger(n) && n > 0 && n <= meta.latest_version ? n : meta.latest_version;
  showVersionDetails();
  const openMoveOnLoad = meta.can_move && new URLSearchParams(location.search).get('move');
  request.finish();
  if (visual) showVisual({ from: from ?? Math.max(cur - 1, 1), to: n ?? cur });
  else if (diff) showDiff();
  else showPage(anchor);
  if (openMoveOnLoad) $('move-page').click();
  loadComments(anchor);
}

function showVersionDetails() {
  discussion.context(meta, cur);
  $('signin').querySelector('summary').textContent = 'Sign in to comment';
  document.title = `Review: ${meta.title}`;
  $('title').textContent = meta.title;
  $('ver').innerHTML = meta.versions.slice().reverse().map((v) =>
    `<option value=${v.n} ${v.n === cur ? 'selected' : ''}>v${v.n}${v.n === meta.latest_version ? ' (current)' : ''} · ${esc(v.author)}${v.note ? ` · ${esc(v.note)}` : ''}</option>`).join('');
  $('move-page').hidden = !meta.can_move;
  $('share-links').hidden = !meta.can_move;
  $('share-links').onclick = async () => (await import('./share-links.js')).openShareLinks({ slug: meta.slug, title: meta.title, version: cur, api });
  $('move-page').onclick = () => openMove([meta.slug], (out) => { location.href = `/review/${out[0].slug.split('/').map(encodeURIComponent).join('/')}`; });
  $('restore').hidden = cur === meta.latest_version || !meta.can_edit;
  // Through the share link, like the frame: a private page's own address needs a token a
  // new tab doesn't send, so it would 404 there.
  $('open').href = `${readingPath(meta, auth.session)}?v=${cur}`;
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

$('ver').onchange = (e) => load(Number(e.target.value));
$('changes').onclick = () => (view === 'page' ? showDiff() : showPage());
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
  if (view || diff) load(Number(view || diff), { diff: !!diff });
};
$('history').onsubmit = (e) => {
  e.preventDefault();
  const f = e.target.elements;
  const versions = { from: Number(f.from.value), to: Number(f.to.value) };
  const of = e.submitter?.value;
  $('history').hidden = true;
  $('hist').setAttribute('aria-expanded', 'false');
  if (of === 'visual') showVisual(versions);
  else showDiff({ ...versions, source: of === 'source' });
  scrollTo(0, 0);
};
$('restore').onclick = () => act(async () => {
  if (!confirm(`Make v${cur} the current version? This adds a new version; nothing is deleted.`)) return;
  // By the page's exact name: the URL may say /review/plan for plan.html, and writes never guess.
  const current = meta;
  const m = await api(`/api/artifacts/${encodeURIComponent(meta.slug)}/versions/${cur}/restore`, { method: 'POST' });
  if (meta === current) await load(m.latest_version);
});
function clearPage() {
  meta = cur = pair = null;
  view = 'page';
  comparison.close();
  discussion.context(null);
  document.querySelector('dialog.link-dialog')?.close();
  $('history').replaceChildren();
  $('history').hidden = true;
  $('hist').setAttribute('aria-expanded', 'false');
  $('body').placeholder = commentHint;
  $('title').textContent = '';
  $('open').removeAttribute('href');
  $('ver').replaceChildren();
  $('move-page').hidden = $('share-links').hidden = $('restore').hidden = $('compare-notice').hidden = true;
  $('changes').textContent = 'Show changes';
  $('frame-slot').hidden = $('ver').hidden = true;
  $('jump').textContent = 'Comments';
  document.title = 'Review';
  $('frame-slot').replaceChildren();
}

function refreshIdentity() {
  clearPage();
  whoami();
  loadRequested();
}
auth.subscribe(refreshIdentity);
$('save').onclick = () => {
  const previous = auth.token;
  auth.save($('tok').value);
  $('tok').value = '';
  if (auth.token === previous) refreshIdentity();
};

function loadRequested() {
  const params = new URLSearchParams(location.search);
  const visual = params.get('of') === 'visual';
  const requested = params.get(visual ? 'to' : 'v');
  load(requested == null ? undefined : Number(requested), { visual, from: params.has('from') ? Number(params.get('from')) : undefined });
}
whoami();
loadRequested();
