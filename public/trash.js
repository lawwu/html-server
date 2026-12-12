// Only the signed-in owner receives their trash. A previous tab or request
// cannot restore a newer deletion at the same address.
import { browserSignIn } from './signin.js';
import { latestRequest, singleAction } from './async-state.js';

const auth = browserSignIn();
const $ = (id) => document.getElementById('trash-' + id);
const list = $('list'), notice = $('notice'), status = $('status');
const pager = document.querySelector('.trash-page .pager');
const reads = latestRequest(), writes = singleAction(sync);
const size = 25;
let offset = 0, more = false, generation = 0;
const element = (tag, textContent, className = '') => Object.assign(document.createElement(tag), { textContent, className });

function sync() {
  const busy = reads.pending || writes.pending;
  list.setAttribute('aria-busy', String(busy));
  for (const b of document.querySelectorAll('.trash-page button')) b.disabled = busy;
  $('prev').disabled = busy || !offset;
  $('next').disabled = busy || !more;
}
async function api(url, options) {
  const r = await auth.request(url, options);
  const result = await r.json().catch(() => null);
  if (!r.ok) throw new Error(result?.error || r.statusText || 'Could not reach the server.');
  return result;
}
function marker() {
  try { return sessionStorage.getItem('last-trash'); } catch { return null; }
}
function matches(item) {
  return marker() === JSON.stringify([item.slug, item.updated_at]);
}
function showRestored(item) {
  notice.replaceChildren(element('span', 'Restored “' + item.title + '”.'));
  const link = element('a', 'Open page');
  link.href = item.visibility !== 'public' && !auth.session
    ? '/review/' + item.slug.split('/').map(encodeURIComponent).join('/') : item.url;
  notice.append(link);
  link.focus();
}
function restoreButton(item, label) {
  const button = element('button', label);
  button.setAttribute('aria-label', label + ' ' + item.slug);
  button.onclick = () => writes.run(async () => {
    const current = generation;
    try {
      const url = '/api/artifacts/' + encodeURIComponent(item.slug) + '/restore?trashed_at=' + item.updated_at;
      const page = await api(url, { method: 'POST' });
      if (current !== generation) return;
      if (matches(item)) try { sessionStorage.removeItem('last-trash'); } catch { /* no storage */ }
      showRestored(page);
      await load(offset);
    } catch (e) {
      if (current !== generation) return;
      status.textContent = 'Could not restore ' + item.slug + '. ' + e.message;
      $('retry').hidden = false;
      status.scrollIntoView({ block: 'nearest' });
    }
  });
  return button;
}
function row(item) {
  const li = document.createElement('li');
  const info = element('div', '');
  const audience = item.visibility === 'team' ? 'Team ' + item.team : item.visibility === 'private' ? 'Private' : 'Public';
  info.append(element('strong', item.title || item.slug), element('div', item.slug + ' · v' + item.latest_version + ' · ' + audience, 'meta'));
  li.append(info, restoreButton(item, 'Restore'));
  return li;
}
async function load(start) {
  const request = reads.start();
  status.textContent = 'Loading your trash…';
  $('retry').hidden = true;
  sync();
  try {
    const items = await api('/api/artifacts?state=trashed&limit=' + (size + 1) + '&offset=' + start, { signal: request.signal });
    if (!request.current) return;
    if (start && !items.length) return load(Math.max(0, start - size));
    offset = start;
    more = items.length > size;
    const last = items.find(matches);
    if (last) notice.replaceChildren(element('span', 'Moved “' + last.title + '” to Trash.'), restoreButton(last, 'Undo'));
    list.replaceChildren(...items.slice(0, size).map(row));
    status.textContent = items.length ? '' : 'Trash is empty.';
    pager.hidden = !offset && !more;
    $('page').textContent = 'Page ' + (offset / size + 1);
  } catch (e) {
    if (!request.current) return;
    status.textContent = 'Could not load Trash. ' + e.message;
    $('retry').hidden = false;
  } finally { request.finish(); sync(); }
}
function reset() {
  generation++;
  reads.cancel();
  list.replaceChildren();
  notice.replaceChildren();
  $('retry').hidden = pager.hidden = true;
  offset = 0;
  if (auth.signedIn) load(0);
  else status.textContent = 'Sign in from your menu to see and restore your pages.';
}
$('retry').onclick = () => { notice.replaceChildren(); load(offset); };
$('next').onclick = () => load(offset + size);
$('prev').onclick = () => load(Math.max(0, offset - size));
auth.subscribe(reset);
addEventListener('pageshow', (e) => { if (e.persisted) reset(); });
addEventListener('storage', (e) => { if (e.key === 'artifact_token' || !e.key) reset(); });
reset();
