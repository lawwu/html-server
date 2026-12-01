// Injected into an HTML page that says it keeps data (<meta name="html-server-data">): the
// page's half of page data, window.htmlServer. The page is sandboxed and can't call the API
// or know who is reading, so it asks the site's page around it (public/data-bridge.js),
// which answers for this page only, as the viewer.
//   await htmlServer.data.set('vote', 'pizza', { scope: 'each' })
//   await htmlServer.data.get('vote', { scope: 'each' })   // every reader's: [{ value, by, mine, rev, ... }]
// Scopes: 'mine' (the default: this reader's alone), 'each' (one per reader, read by all),
// 'shared' (one value everyone reads and writes; { ifRev } refuses if it changed since).
// htmlServer.data.available is false where there is nobody to ask (?raw=1, a share link, an
// embed on another site): every call then rejects, and the page should say so.
(() => {
  const available = document.currentScript?.dataset.htmlServerData === '1' && parent !== window;
  const waiting = new Map();
  // Ids are this load's own, so the bridge can tell a question asked twice from a new one.
  const load = Math.random().toString(36).slice(2);
  let next = 1;
  addEventListener('message', (e) => {
    const d = e.data;
    if (e.source !== parent) return;
    // The bridge has just started listening: what was asked before then may have gone unheard.
    if (d?.htmlServer === 'data-ready') { for (const w of waiting.values()) parent.postMessage(w.message, '*'); return; }
    if (d?.htmlServer !== 'data-result' || !waiting.has(d.id)) return;
    const { resolve, reject, timer } = waiting.get(d.id);
    waiting.delete(d.id); clearTimeout(timer);
    if (d.ok) resolve(d.result); else reject(Object.assign(new Error(d.error), { status: d.status }));
  });
  const ask = (op, args = {}) => new Promise((resolve, reject) => {
    if (!available) return reject(Object.assign(new Error('page data is not available here: open the page on its server'), { status: 0 }));
    const id = `${load}:${next++}`, message = { htmlServer: 'data', id, op, ...args };
    const timer = setTimeout(() => { waiting.delete(id); reject(Object.assign(new Error('page data did not answer'), { status: 0 })); }, 15000);
    waiting.set(id, { resolve, reject, timer, message });
    parent.postMessage(message, '*');
  });
  window.htmlServer = Object.freeze({
    data: Object.freeze({
      available,
      get: (key, { scope } = {}) => ask('get', { key, scope }),
      list: ({ scope } = {}) => ask('list', { scope }),
      set: (key, value, { scope, ifRev } = {}) => ask('set', { key, value, scope, ifRev }),
      delete: (key, { scope } = {}) => ask('delete', { key, scope }),
    }),
    /** { name } of the signed-in reader, or null. */
    viewer: () => (available ? ask('viewer') : Promise.resolve(null)),
  });
})();
