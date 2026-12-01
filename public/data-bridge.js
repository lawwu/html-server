// The trusted half of page data: on the site's own pages that show an HTML page in a frame
// (the page bar, the site's frame). The page inside is sandboxed and holds no credential; it
// asks here (public/page-data.js), and this asks the API as the viewer, for that page only.
import { browserSignIn } from './signin.js';

const auth = browserSignIn();
const frame = document.querySelector('iframe.page-frame[data-keeps-data]');
const READER = 'page_data_reader';

/** A browser that isn't signed in keeps an id of its own, so its "mine" values are its own. */
function readerId() {
  try {
    let id = localStorage.getItem(READER);
    if (!id) { id = crypto.randomUUID().replace(/-/g, ''); localStorage.setItem(READER, id); }
    return id;
  } catch { return null; }
}

async function call(slug, { op, scope = 'mine', key, value, ifRev }) {
  const path = `/api/artifacts/${encodeURIComponent(slug)}/data`;
  const reader = auth.signedIn ? null : readerId();
  const send = async (url, options = {}) => {
    const r = await auth.request(url, { ...options, headers: { ...(options.body ? { 'Content-Type': 'application/json' } : {}), ...(reader ? { 'X-Reader': reader } : {}) } });
    const data = await r.json().catch(() => null);
    if (!r.ok) throw Object.assign(new Error(data?.error || r.statusText), { status: r.status });
    return data;
  };
  if (['get', 'delete'].includes(op) && (typeof key !== 'string' || !key.length)) throw new Error('give a key');
  const q = new URLSearchParams({ scope });
  if (key != null) q.set('key', String(key));
  if (op === 'viewer') { const me = await auth.identity().catch(() => null); return me ? { name: me.name } : null; }
  if (op === 'list') return (await send(`${path}?${q}`)).items;
  // One key: its item in 'mine' and 'shared' (null if unset); in 'each', every reader's.
  if (op === 'get') { const { items } = await send(`${path}?${q}`); return scope === 'each' ? items : items[0] ?? null; }
  if (op === 'set') return send(path, { method: 'PUT', body: JSON.stringify({ scope, key, value, ...(ifRev != null ? { if_rev: ifRev } : {}) }) });
  if (op === 'delete') return (await send(`${path}?${q}`, { method: 'DELETE' })).deleted > 0;
  throw new Error(`unknown operation: ${op}`);
}

if (frame) {
  const slug = frame.dataset.keepsData;
  const heard = new Set(); // a question the page repeats (see below) is answered once
  addEventListener('message', async (e) => {
    // Only our own frame, and only while it holds a sandboxed page (origin "null"): had the
    // page sent its frame to another site, that site gets nothing of the viewer's.
    const d = e.data;
    if (e.source !== frame.contentWindow || e.origin !== 'null' || d?.htmlServer !== 'data' || typeof d.id !== 'string' || heard.has(d.id)) return;
    heard.add(d.id);
    let reply;
    try { reply = { ok: true, result: await call(slug, d) }; } catch (err) { reply = { ok: false, error: err.message, status: err.status ?? 0 }; }
    // An opaque origin can only be addressed as "*"; the window is the one that asked.
    e.source.postMessage({ htmlServer: 'data-result', id: d.id, ...reply }, '*');
  });
  // The page may have loaded, and asked, before this script ran: tell it to ask again.
  frame.contentWindow?.postMessage({ htmlServer: 'data-ready' }, '*');
}
