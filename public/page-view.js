// The frame can describe a view, never choose the URL, version or clipboard action. Of the
// address it moves only its #place and its own part of the query (see follow).
import { copyText } from './clipboard.js';
import { pageHash, pageQuery, validViewSpec, viewHash, withPageQuery } from './view-spec.js';

function readView(frame) {
  return new Promise(resolve => {
    const { port1, port2 } = new MessageChannel();
    function done(value) {
      clearTimeout(timer);
      port1.close();
      resolve(frame.isConnected ? value : null);
    }
    const timer = setTimeout(() => done(null), 1500);
    port1.onmessage = e => done(e.data);
    frame.contentWindow.postMessage({ htmlServer: 'read-view' }, '*', [port2]);
  });
}

// A report's evidence panel opens at the top of its frame, which may
// have scrolled out of view while the reader was inspecting a long chart.
addEventListener('message', event => {
  if (event.data?.htmlServer !== 'evidence-opened' || !navigator.userActivation?.isActive) return;
  const frame = document.querySelector('.page-frame, #frame');
  if (!frame || event.source !== frame.contentWindow) return;
  const { top, bottom } = frame.getBoundingClientRect();
  if (top < 0 || bottom > innerHeight) frame.scrollIntoView({ block: 'start', behavior: 'instant' });
});

// The page on show, the view it declared, and where it was last known to be: its #place, and
// its part of the ?query (null where the address's query isn't the page's: in Review, and
// for a page with a declared view, which gets none).
let shown = null;
/** Keep the address and the page's own the same, whichever changes. */
function follow(frame, spec = '', ownQuery = false) {
  shown = { frame, spec, hash: pageHash(location.hash, spec), query: ownQuery ? pageQuery(location.search) : null };
}
function sendPlace() {
  if (!shown?.frame.isConnected) return;
  const hash = pageHash(location.hash, shown.spec);
  if (!hash && location.hash) return; // #comments and the like, or nothing this page declared
  shown.hash = hash;
  shown.frame.contentWindow.postMessage({ htmlServer: 'set-view', hash }, '*');
}
function pageMoved({ hash, search }) {
  if (typeof hash !== 'string') return;
  let next = location.hash, query = location.search;
  if (hash !== shown.hash) next = pageHash(shown.hash = hash, shown.spec);
  if (shown.query != null && pageQuery(search) !== shown.query) query = withPageQuery(query, shown.query = pageQuery(search));
  if (next === location.hash && query === location.search) return;
  try { history.replaceState(history.state, '', location.pathname + query + next); } catch { /* too many at once: the next one is kept */ }
}
addEventListener('hashchange', sendPlace);
addEventListener('message', (event) => {
  if (event.data?.htmlServer === 'place' && shown?.frame.isConnected && event.source === shown.frame.contentWindow) pageMoved(event.data);
});

const button = document.getElementById('copy-view');
function connect(frame, path, spec) {
  button.hidden = false;
  const label = button.querySelector('span');
  label.textContent = 'Copy this view';
  button.onclick = async () => {
    const answer = await readView(frame);
    if (!frame.isConnected) return;
    const hash = viewHash(spec, answer?.hash);
    if (!answer || answer.spec !== spec || (answer.hash && !hash)) label.textContent = 'View unavailable';
    else {
      const url = new URL(path, location.origin);
      url.hash = hash;
      if (await copyText(url.href)) label.textContent = 'Copied';
      else window.prompt('Copy this view', url.href);
    }
    clearTimeout(button.timer);
    button.timer = setTimeout(() => { label.textContent = 'Copy this view'; }, 1800);
  };
}

// Review can switch versions and load from a token-authenticated srcdoc. Ask
// each new document whether it opts in. #comments belongs to Review itself.
export function reviewView(frame, path) {
  follow(frame);
  frame.addEventListener('load', async () => {
    const answer = await readView(frame);
    if (!frame.isConnected || !answer) return;
    if (validViewSpec(answer.spec)) {
      shown.spec = answer.spec;
      connect(frame, path, answer.spec);
      sendPlace(); // only what it declared
    }
    pageMoved(answer);
  });
}

const frame = document.querySelector('iframe.page-frame');
if (frame) {
  const { path, view = '' } = button?.dataset ?? {};
  follow(frame, view, !view);
  if (view && frame.dataset.src) {
    connect(frame, path, view);
    frame.src = frame.dataset.src + shown.hash;
  } else readView(frame).then((answer) => { if (answer) pageMoved(answer); }); // it may have moved before this ran
}
