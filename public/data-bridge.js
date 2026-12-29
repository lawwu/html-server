// The trusted half of page data and live rooms: on the site's own pages that show an HTML
// page in a frame (the page bar, the site's frame). The page inside is sandboxed and holds no
// credential; it asks here (public/page-data.js), and this asks the API as the viewer, for
// that page only. For a page with a room, this opens the room's WebSocket (src/rooms.js) and
// passes what it hears into the frame, and the page's presence out.
import { browserSignIn } from './signin.js';

const auth = browserSignIn();
const READER = 'page_data_reader';

/** A browser that isn't signed in keeps an id of its own, so its "mine" values are its own. */
function readerId() {
  try {
    let id = localStorage.getItem(READER);
    if (!id) { id = crypto.randomUUID().replace(/-/g, ''); localStorage.setItem(READER, id); }
    return id;
  } catch { return null; }
}

/** One page data operation on a page, as the viewer. Site code uses it too (public/saved-data.js). */
export async function pageDataCall(slug, version, { op, scope = 'mine', key, value, ifRev, items }) {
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
  if (op === 'viewer') {
    const me = await auth.identity().catch(() => null);
    if (!me) return null;
    // Owner and editor as the API says for this reader; the page never learns their id or token.
    const page = await send(`/api/artifacts/${encodeURIComponent(slug)}?summary=1`).catch(() => null);
    return { name: me.name, owner: !!page && page.owner === me.name, editor: !!page?.can_edit };
  }
  if (op === 'snapshot') return send(`${path}?scope=shared&snapshot=1`);
  if (op === 'list') return (await send(`${path}?${q}`)).items;
  // One key: its item in 'mine' and 'shared' (null if unset); in 'each', every reader's.
  if (op === 'get') { const { items } = await send(`${path}?${q}`); return scope === 'each' ? items : items[0] ?? null; }
  if (op === 'set') return send(path, { method: 'PUT', body: JSON.stringify({ scope, key, value, ...(ifRev != null ? { if_rev: ifRev } : {}) }) });
  if (op === 'setMany' || op === 'initialize') {
    if (!Array.isArray(items)) throw new Error('give a list of items');
    const list = items.map((i) => ({ key: i?.key, ...(i?.delete ? { delete: true } : { value: i?.value }), ...(i?.ifRev != null ? { if_rev: i.ifRev } : {}) }));
    const initialize = op === 'initialize' ? version : undefined;
    return (await send(path, { method: 'PUT', body: JSON.stringify({ scope, items: list, initialize }) })).items;
  }
  if (op === 'delete') return (await send(`${path}?${q}`, { method: 'DELETE' })).deleted > 0;
  throw new Error(`unknown operation: ${op}`);
}

/**
 * The page's live room: opened when the page first asks, with a ticket asked for as the
 * viewer, and opened again (with a new ticket) if it drops, unless the viewer may no longer
 * read the page. What it hears goes into the frame as it is.
 */
function liveRoom(slug, toPage) {
  let socket = null, wanted = false, tries = 0, timer = null;
  const FINAL = new Set([4403, 4404]); // no longer theirs to read, or gone: don't knock again
  let attempt = 0, opening = false;
  async function open() {
    clearTimeout(timer);
    if (!wanted || socket || opening) return;
    opening = true;
    const current = ++attempt;
    let ticket;
    try {
      const reader = auth.signedIn ? null : readerId();
      const r = await auth.request(`/api/artifacts/${encodeURIComponent(slug)}/room-ticket`, { method: 'POST', headers: reader ? { 'X-Reader': reader } : {} });
      ticket = await r.json();
      if (!r.ok) throw Object.assign(new Error(ticket?.error || r.statusText), { status: r.status });
    } catch (err) {
      if (current !== attempt) return;
      opening = false;
      toPage({ t: 'closed', code: err.status ?? 0, reason: err.message, final: [401, 403, 404].includes(err.status) });
      if (![401, 403, 404].includes(err.status)) retry();
      return;
    }
    if (current !== attempt) return;
    opening = false;
    const ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}${ticket.url}?ticket=${encodeURIComponent(ticket.ticket)}`);
    socket = ws;
    ws.onopen = () => { tries = 0; };
    ws.onmessage = (e) => { if (typeof e.data === 'string') { try { toPage(JSON.parse(e.data)); } catch { /* not ours */ } } };
    ws.onclose = (e) => {
      if (socket !== ws) return;
      socket = null;
      const final = FINAL.has(e.code);
      toPage({ t: 'closed', code: e.code, reason: e.reason, final });
      if (!final) retry();
    };
  }
  // Back off: 1 s, 2 s, 4 s ... up to 30 s between tries.
  const retry = () => { clearTimeout(timer); timer = setTimeout(open, Math.min(30000, 1000 * 2 ** tries++)); };
  // Another sign-in is another viewer: their own room.
  function disconnect() {
    attempt++; opening = false;
    clearTimeout(timer);
    const old = socket;
    socket = null;
    if (old) { old.onmessage = null; old.close(); }
  }
  const unsubscribe = auth.subscribe(() => { disconnect(); open(); });
  return {
    close() { wanted = false; unsubscribe(); disconnect(); },
    open() { wanted = true; open(); },
    send(data) {
      if (socket?.readyState !== WebSocket.OPEN) return;
      const text = JSON.stringify({ t: 'presence', data });
      if (text.length <= 4096) socket.send(text);
    },
  };
}

// Each frame gets its own listener and port. A review may replace the frame
// when the reader changes version, account or view.
export function bindPageData(frame, slug, version, keepsRoom) {
  // A WindowProxy survives navigation. A transferred port belongs to the document
  // that offered it. Bind once so a later document cannot take over this page's bridge.
  let documentId = null, closeBridge = null;
  function connect(e) {
    const port = e.ports[0];
    if (e.source !== frame.contentWindow || e.origin !== 'null' || e.data?.htmlServer !== 'connect' || typeof e.data.load !== 'string' || !port) return;
    if (documentId !== null) {
      port.close();
      if (documentId !== e.data.load) {
        // A reloaded iframe needs a new bridge. Reopen the original embed in a fresh
        // browsing context before granting one to the document that loads there.
        closeBridge();
        const embed = frame.cloneNode(false);
        frame.replaceWith(embed);
        frame = embed;
        documentId = null;
      }
      return;
    }
    documentId = e.data.load;
    const room = keepsRoom ? liveRoom(slug, (msg) => port.postMessage({ htmlServer: 'room-event', msg })) : null;
    const close = closeBridge = () => { port.onclose = null; room?.close(); port.close(); };
    port.onclose = close;
    port.onmessage = async ({ data: d }) => {
      if (d?.htmlServer === 'disconnect') return close();
      if (d?.htmlServer === 'room' && room) {
        if (d.op === 'open') room.open();
        else if (d.op === 'send') room.send(d.data);
        return;
      }
      if (d?.htmlServer !== 'data' || typeof d.id !== 'string') return;
      let reply;
      try { reply = { ok: true, result: await pageDataCall(slug, version, d) }; } catch (err) { reply = { ok: false, error: err.message, status: err.status ?? 0 }; }
      port.postMessage({ htmlServer: 'data-result', id: d.id, ...reply });
    };
    port.postMessage({ htmlServer: 'connected' });
  }
  addEventListener('message', connect);
  frame.contentWindow?.postMessage({ htmlServer: 'data-ready' }, '*');
  return () => { removeEventListener('message', connect); closeBridge?.(); };
}

const page = document.querySelector('iframe.page-frame[data-keeps-data]');
if (page) bindPageData(page, page.dataset.keepsData, Number(new URL(page.src).searchParams.get('v')), page.dataset.keepsRoom);
