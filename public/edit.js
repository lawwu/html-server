// The editor for a Markdown note (/review/<name>?edit=1): its source on the left, the note
// as the server renders it on the right, saved as a new version. The preview is shown
// sandboxed with no scripts; the token stays with this page.
import { browserSignIn } from './signin.js';
import { latestRequest, singleAction } from './async-state.js';

const auth = browserSignIn();
const SLUG = document.body.dataset.slug;
const $ = (id) => document.getElementById(id);
const api = (slug) => `/api/artifacts/${encodeURIComponent(slug)}`;
const DRAFT = `edit:${SLUG}`;
const loading = latestRequest(), previewing = latestRequest();
const saving = singleAction((pending) => { sync(); $('source').readOnly = pending; $('save').textContent = pending ? 'Saving…' : 'Save as new version'; });
let meta = null, baseVersion, original = '', timer;

const dirty = () => meta != null && $('source').value !== original;
function sync() { $('save').disabled = saving.pending || !dirty(); }
function problem(text, action) {
  const p = $('problem');
  p.hidden = !text;
  p.textContent = text || '';
  if (text && action) { const b = Object.assign(document.createElement('button'), { type: 'button', textContent: action.label }); b.onclick = action.run; p.append(' ', b); }
}
const say = (text) => { $('status').textContent = text; };
const draft = {
  read() { try { return JSON.parse(sessionStorage.getItem(DRAFT)); } catch { return null; } },
  write() { try { if (dirty()) sessionStorage.setItem(DRAFT, JSON.stringify({ base: baseVersion, text: $('source').value })); else sessionStorage.removeItem(DRAFT); } catch { /* this tab only */ } },
  clear() { try { sessionStorage.removeItem(DRAFT); } catch { /* nothing kept */ } },
};

async function json(r) {
  const data = r.headers.get('Content-Type')?.includes('json') ? await r.json() : null;
  if (!r.ok) throw Object.assign(new Error(data?.error || r.statusText), { status: r.status });
  return data;
}

async function preview() {
  const request = previewing.start();
  try {
    const r = await auth.request(`${api(meta.slug)}/preview`, { method: 'POST', body: $('source').value, signal: request.signal });
    const html = r.ok ? await r.text() : null;
    if (!request.current) return;
    if (html == null) { say('Preview unavailable'); return; }
    $('preview').srcdoc = html;
  } catch { /* a newer preview replaced this one, or the network dropped: the next edit tries again */ }
  finally { request.finish(); }
}

function readingUrl(page) {
  return page.visibility !== 'public' && page.share_url && !auth.session ? page.share_url : page.url;
}

function conflict(message) {
  problem(`${message}. Your text is still here: copy what you changed, then load the current version.`, {
    label: 'Load the current version',
    run: () => { if (confirm('Replace your text with the current version? Copy anything you want to keep first.')) { draft.clear(); say(''); load(); } },
  });
}

/** Load the note as it is now. `keep`: an unsaved draft with its original base version. */
async function load({ keep = null } = {}) {
  const request = loading.start();
  problem('');
  $('signin').hidden = auth.signedIn;
  try {
    const next = await json(await auth.request(api(SLUG), { signal: request.signal }));
    const r = await auth.request(`${api(next.slug)}/versions/${next.latest_version}`, { signal: request.signal });
    if (!r.ok) throw new Error(r.statusText);
    const text = await r.text();
    if (!request.current) return;
    meta = next; original = text; baseVersion = next.latest_version;
    document.title = `Edit: ${meta.title}`;
    $('title').textContent = meta.title;
    $('cancel').href = readingUrl(meta);
    const stop = !/\.(md|markdown)$/i.test(meta.slug) ? 'Only Markdown notes are edited here. Upload a new version of this page instead.'
      : meta.synced ? 'This note is kept in step with a folder by sync: edit the file there, or the next sync replaces what you save here.'
        : !auth.signedIn ? 'Sign in to edit this note.' : !meta.can_edit ? `Only ${meta.owner} can edit this note.` : '';
    $('source').value = text;
    $('source').disabled = !!stop;
    if (stop) { problem(stop); $('preview').srcdoc = ''; meta = stop.startsWith('Sign in') ? meta : null; return; }
    const saved = keep ?? draft.read();
    if (saved?.text != null && saved.text !== text) {
      $('source').value = saved.text;
      baseVersion = saved.base;
      if (baseVersion === meta.latest_version) say('Unsaved changes from before were put back');
      else conflict(`Your draft started from v${baseVersion}. The note is now at v${meta.latest_version}`);
    }
    say($('status').textContent || `v${meta.latest_version}`);
    sync(); preview();
    $('source').focus();
  } catch (e) { if (request.current) problem(e.status === 404 ? 'No such note, or it is private: sign in as its owner.' : e.message); }
  finally { request.finish(); }
}

$('source').addEventListener('input', () => {
  sync(); draft.write(); say('Unsaved changes');
  previewing.cancel();
  clearTimeout(timer);
  timer = setTimeout(preview, 400);
});
$('save').onclick = () => saving.run(async () => {
  if (!dirty()) return;
  const text = $('source').value, q = new URLSearchParams({ base: String(baseVersion) });
  if ($('note').value.trim()) q.set('note', $('note').value.trim());
  try {
    const next = await json(await auth.request(`${api(meta.slug)}?${q}`, { method: 'PUT', body: text }));
    draft.clear(); original = text; // nothing unsaved: leaving is fine
    location.href = readingUrl(next);
  } catch (e) {
    if (e.status !== 409) return problem(e.message);
    // Someone saved while this was being edited. Their version is never overwritten, and this text is never dropped.
    conflict(e.message);
  }
});
// ⌘S / Ctrl+S saves, as an editor does.
addEventListener('keydown', (e) => { if ((e.metaKey || e.ctrlKey) && e.key === 's') { e.preventDefault(); $('save').click(); } });
addEventListener('beforeunload', (e) => { if (dirty() && !saving.pending) e.preventDefault(); });
$('save-token').onclick = () => { auth.save($('tok').value); $('tok').value = ''; };
auth.subscribe(() => load({ keep: dirty() ? { base: baseVersion, text: $('source').value } : null }));
load();
