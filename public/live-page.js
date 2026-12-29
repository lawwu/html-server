// A browser's side of a live page (src/live-pages.js): joins its room, keeps its copy in step
// with the server's, and sends this person's changes one batch at a time. What the content
// is, and how changes to it are made and moved over others', belongs to the page's editor.
//
// `editor` is what this needs of it:
//   rev                  the server's revision its copy has
//   pending()            changes the server hasn't confirmed: { client, steps }, or null
//   reset(msg)           start over from msg.doc at msg.rev; msg.can, msg.user, msg.people
//   read(doc)            show this to someone who may only read
//   receive(steps, clients)   take steps in after `rev`. Those whose client is this one's own
//                        confirm what was pending; what is still pending goes on top of the rest
// `on`: peers(map), presence(id, peer, data), allowed(msg), status(), state({base, unsaved}),
//   people(map), saved(msg), comments(), error(text), closed(code), and
//   lost(why): the server's copy is about to replace changes it hasn't taken. Keep them for the person.
const STEPS = 16; // src/live-pages.js
const SEND_MS = 200, MAX_BATCH = 900 * 1024;

export function livePage({ auth, editor, on }) {
  let ws = null, gen = null, synced = false, retry = 0, retryTimer, sendTimer, inFlight = false, refusal = '', epoch = 0, ticketPath = null;
  const peers = new Map();
  const send = (msg) => { if (ws?.readyState === WebSocket.OPEN) ws.send(msg instanceof Uint8Array ? msg : JSON.stringify(msg)); };

  function sendNow() {
    const batch = synced && !inFlight && ws?.readyState === WebSocket.OPEN && editor.pending();
    if (!batch) return;
    const body = new TextEncoder().encode(JSON.stringify({ gen, rev: editor.rev, client: batch.client, steps: batch.steps }));
    if (body.length > MAX_BATCH) { refusal = 'That was too much to send at once.'; synced = false; send({ t: 'sync' }); return; }
    const bytes = new Uint8Array(1 + body.length);
    bytes[0] = STEPS; bytes.set(body, 1);
    inFlight = true;
    send(bytes);
  }

  const HANDLERS = {
    welcome(m) { peers.clear(); for (const p of m.peers) peers.set(p.id, p); on.peers(peers); },
    join(m) { peers.set(m.peer.id, m.peer); on.peers(peers); },
    leave(m) { peers.delete(m.id); on.presence(m.id, null, null); on.peers(peers); },
    presence(m) { const p = peers.get(m.from); if (p) on.presence(m.from, p, m.data); },
    hello(m) { send(m.gen === gen ? { t: 'sync', gen, rev: editor.rev } : { t: 'sync' }); },
    doc(m) {
      if (gen && editor.pending()) on.lost(refusal);
      refusal = '';
      gen = m.gen; synced = true; inFlight = false;
      editor.reset(m);
      on.people(m.people); on.allowed(m);
    },
    read(m) { synced = true; editor.read(m.doc); on.allowed(m); },
    steps(m) {
      if (m.gen !== gen) return;
      const known = editor.rev - m.rev; // what this answers may have come another way already
      if (known < 0) { send({ t: 'sync', gen, rev: editor.rev }); return; }
      on.people(m.people);
      if (m.steps.length > known) editor.receive(m.steps.slice(known), m.clients.slice(known));
      synced = true; inFlight = false;
      sendNow();
      on.status();
    },
    refused(m) { refusal = m.error; },
    state(m) { on.state(m); },
    saved(m) { on.saved(m); },
    comments() { on.comments(); },
    error(m) { on.error(m.error); },
  };

  async function connect() {
    const mine = epoch;
    clearTimeout(retryTimer);
    const r = await auth.request(ticketPath, { method: 'POST' });
    if (mine !== epoch) return;
    if ([401, 403, 404].includes(r.status)) { on.closed(r.status); return; }
    if (!r.ok) throw new Error(r.statusText);
    const t = await r.json();
    if (mine !== epoch) return;
    const socket = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}${t.url}?ticket=${encodeURIComponent(t.ticket)}`);
    ws = socket;
    socket.onmessage = (e) => { if (ws !== socket) return; retry = 0; const m = JSON.parse(e.data); HANDLERS[m.t]?.(m); };
    socket.onclose = (e) => { if (ws === socket) dropped(e.code); };
    socket.onerror = () => {};
  }
  function dropped(code) {
    synced = false; inFlight = false;
    for (const id of peers.keys()) on.presence(id, null, null);
    peers.clear(); on.peers(peers);
    if (code === 4403 || code === 4404) { on.closed(code); return; }
    on.status();
    const mine = epoch;
    retryTimer = setTimeout(() => connect().catch(() => { if (mine === epoch) dropped(); }), Math.min(30000, 500 * 2 ** retry++));
  }

  return {
    get synced() { return synced; },
    /** How many times in a row the connection has failed. */
    get failures() { return retry; },
    peers,
    /** Join the page's room and stay in it. */
    open(slug) { ticketPath = `/api/artifacts/${encodeURIComponent(slug)}/room-ticket`; const mine = epoch; connect().catch(() => { if (mine === epoch) dropped(); }); },
    /** Leave it, and forget what it held. */
    close() {
      epoch++; clearTimeout(retryTimer); clearTimeout(sendTimer);
      const old = ws; ws = null; old?.close();
      if (gen && editor.pending()) on.lost('You can no longer change this.');
      gen = null; synced = false; inFlight = false; retry = 0; refusal = '';
      peers.clear(); on.peers(peers);
    },
    /** There are changes to send. */
    changed() { on.status(); clearTimeout(sendTimer); sendTimer = setTimeout(sendNow, SEND_MS); },
    presence(data) { send({ t: 'presence', data }); },
    /** Make a version of what is here, once what is still on its way has arrived. */
    save(note = '') {
      const until = Date.now() + 5000;
      const go = () => { if (editor.pending() && Date.now() < until) { sendNow(); setTimeout(go, 60); } else send({ t: 'save', note }); };
      go();
    },
  };
}
