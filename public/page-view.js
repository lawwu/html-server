// The frame can describe a view, never choose the URL, version or clipboard action.
import { copyText } from './clipboard.js';

function viewHash(spec, hash) {
  if (typeof spec !== 'string' || typeof hash !== 'string' || !hash.startsWith('#') || hash.length > 2048) return '';
  if (spec === 'anchor') return /^#[\w.-]{1,160}$/.test(hash) ? hash : '';
  if (!/^[a-z][\w-]{0,39}(?:,[a-z][\w-]{0,39}){0,15}$/i.test(spec)) return '';
  const params = new URLSearchParams(hash.slice(1)), result = new URLSearchParams();
  for (const key of spec.split(',')) {
    const values = params.getAll(key);
    if (values.length === 1 && /^[\w.-]{1,160}$/.test(values[0])) result.set(key, values[0]);
  }
  return result.size ? '#' + result : '';
}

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

const button = document.getElementById('copy-view');
function connect(frame, path, spec, restore) {
  function apply() {
    if (frame.isConnected) frame.contentWindow.postMessage({ htmlServer: 'set-view', hash: viewHash(spec, location.hash) }, '*');
  }
  if (restore) addEventListener('hashchange', apply);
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
  return apply;
}

// Review can switch versions and load from a token-authenticated srcdoc. Ask
// each new document whether it opts in. #comments belongs to Review itself.
export function reviewView(frame, path, standalone) {
  frame.addEventListener('load', async () => {
    const answer = await readView(frame);
    if (!frame.isConnected || !answer?.spec || typeof answer.spec !== 'string') return;
    const apply = connect(frame, path, answer.spec, standalone);
    if (standalone && location.hash) apply();
  });
}

const frame = document.querySelector('iframe.page-frame[data-src]');
if (frame && button) {
  const { path, view } = button.dataset;
  connect(frame, path, view, true);
  frame.src = frame.dataset.src + viewHash(view, location.hash);
}
