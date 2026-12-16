// Injected into an HTML page that says it keeps data (<meta name="html-server-data">) or
// its live room (<meta name="html-server-room">): the page's half, window.htmlServer. The
// page is sandboxed and can't call the API or know who is reading, so it asks the site's
// page around it (public/data-bridge.js), which answers for this page only, as the viewer.
//   await htmlServer.data.set('vote', 'pizza', { scope: 'each' })
//   await htmlServer.data.get('vote', { scope: 'each' })   // every reader's: [{ value, by, mine, rev, ... }]
// Scopes: 'mine' (the default: this reader's alone), 'each' (one per reader, read by all),
// 'shared' (one value everyone reads and writes; { ifRev } refuses if it changed since).
// htmlServer.data.setMany([{ key, value, ifRev }, { key, delete: true }], { scope }) writes several at once, all or none.
// htmlServer.room (a page with the room meta): who else has the page open, right now.
//   htmlServer.room.on('presence', ({ from, data }) => ...)   // what others send(): cursors, selections
//   htmlServer.room.on('data', ({ scope, items }) => ...)     // page data as anyone writes it
//   htmlServer.room.on('peers', (peers) => ...)               // who is here: [{ id, name, editor }]
//   htmlServer.room.send({ x, y })                            // to everyone else here; relayed, never stored
// htmlServer.viewer() (any of the three metas, or <meta name="html-server-viewer"> alone): who is reading, as { name, owner, editor }, or null.
// htmlServer.data.available / room.available are false where there is nobody to ask (?raw=1,
// a share link, an embed on another site): every call then rejects, and the page should say so.
(() => {
  const script = document.currentScript;
  const available = script?.dataset.htmlServerData === '1' && parent !== window;
  const roomAvailable = available && script?.dataset.htmlServerRoom === '1';
  // A page that asks only who is reading it (<meta name="html-server-viewer">) keeps no data.
  const dataAvailable = available && script?.dataset.htmlServerOnly !== 'viewer';
  const waiting = new Map();
  // Ids are this load's own, so the bridge can tell a question asked twice from a new one.
  const load = Math.random().toString(36).slice(2);
  let next = 1;
  const listeners = new Map(); // room event type -> Set of functions
  let me = null, peers = new Map(), roomAsked = false;
  const emit = (type, value) => { for (const fn of listeners.get(type) ?? []) { try { fn(value); } catch (err) { setTimeout(() => { throw err; }); } } };
  const peerList = () => [...peers.values()];
  function onRoom(msg) {
    if (msg?.t === 'welcome') { me = msg.you; peers = new Map(msg.peers.map((p) => [p.id, p])); emit('open', me); emit('peers', peerList()); }
    else if (msg?.t === 'join') { peers.set(msg.peer.id, msg.peer); emit('peers', peerList()); }
    else if (msg?.t === 'leave') { peers.delete(msg.id); emit('leave', msg.id); emit('peers', peerList()); }
    else if (msg?.t === 'presence') emit('presence', { from: msg.from, data: msg.data });
    else if (msg?.t === 'data') emit('data', { scope: msg.scope, items: msg.items ?? [], cleared: !!msg.cleared });
    else if (msg?.t === 'closed') { peers = new Map(); emit('peers', []); emit('closed', { code: msg.code, reason: msg.reason, final: msg.final }); }
  }
  let bridge = null;
  function connectBridge() {
    if (!available || bridge) return;
    const { port1, port2 } = new MessageChannel();
    port1.onmessage = ({ data }) => {
      if (data?.htmlServer === 'connected') {
        bridge = port1;
        for (const w of waiting.values()) bridge.postMessage(w.message);
        if (roomAsked) bridge.postMessage({ htmlServer: 'room', op: 'open' });
      } else if (port1 === bridge) receive(data);
    };
    parent.postMessage({ htmlServer: 'connect', load }, '*', [port2]);
  }
  addEventListener('message', (e) => {
    if (e.source === parent && e.data?.htmlServer === 'data-ready') connectBridge();
  });
  addEventListener('pagehide', (event) => {
    if (event.persisted) return;
    bridge?.postMessage({ htmlServer: 'disconnect' });
    bridge?.close();
  });
  function receive(d) {
    if (d?.htmlServer === 'room-event') return onRoom(d.msg);
    if (d?.htmlServer !== 'data-result' || !waiting.has(d.id)) return;
    const { resolve, reject, timer } = waiting.get(d.id);
    waiting.delete(d.id); clearTimeout(timer);
    if (d.ok) resolve(d.result); else reject(Object.assign(new Error(d.error), { status: d.status }));
  }
  const ask = (op, args = {}) => new Promise((resolve, reject) => {
    if (op !== 'viewer' && !dataAvailable) return reject(Object.assign(new Error('this page keeps no data: give it <meta name="html-server-data" content="">'), { status: 0 }));
    if (!available) return reject(Object.assign(new Error('page data is not available here: open the page on its server'), { status: 0 }));
    const id = `${load}:${next++}`, message = { htmlServer: 'data', id, op, ...args };
    const timer = setTimeout(() => { waiting.delete(id); reject(Object.assign(new Error('page data did not answer'), { status: 0 })); }, 15000);
    waiting.set(id, { resolve, reject, timer, message });
    bridge?.postMessage(message);
  });
  const openRoom = () => {
    if (!roomAvailable || roomAsked) return;
    roomAsked = true;
    bridge?.postMessage({ htmlServer: 'room', op: 'open' });
  };
  connectBridge();
  window.htmlServer = Object.freeze({
    data: Object.freeze({
      available: dataAvailable,
      get: (key, { scope } = {}) => ask('get', { key, scope }),
      list: ({ scope } = {}) => ask('list', { scope }),
      sharedSnapshot: () => ask('snapshot', { scope: 'shared' }),
      initializeShared: (items) => ask('initialize', { scope: 'shared', items }),
      set: (key, value, { scope, ifRev } = {}) => ask('set', { key, value, scope, ifRev }),
      setMany: (items, { scope } = {}) => ask('setMany', { items, scope }),
      delete: (key, { scope } = {}) => ask('delete', { key, scope }),
    }),
    room: Object.freeze({
      available: roomAvailable,
      /** Listen for 'open' (you), 'peers', 'presence', 'data', 'leave' or 'closed'; returns a function that stops listening. */
      on(type, fn) {
        if (!listeners.has(type)) listeners.set(type, new Set());
        listeners.get(type).add(fn);
        openRoom();
        return () => listeners.get(type).delete(fn);
      },
      /** Send presence (any JSON, at most 4 KB, about 30 a second) to everyone else in the room. */
      send(data) {
        if (!roomAvailable) return false;
        openRoom();
        bridge?.postMessage({ htmlServer: 'room', op: 'send', data });
        return true;
      },
      peers: () => peerList(),
      /** { id, name, editor } of this viewer in the room, once it has opened. */
      me: () => me,
    }),
    /**
     * Who is reading the page: { name, owner, editor } of the signed-in reader (owner: it is
     * theirs; editor: they may publish its next version), or null: not signed in, or nobody
     * to ask (?raw=1, a share link, an embed on another site).
     */
    viewer: () => (available ? ask('viewer') : Promise.resolve(null)),
  });
})();
