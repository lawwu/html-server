// An iframe navigation cannot send a saved bearer token. Fetch the rendered
// document from this site, then give only its HTML to an opaque frame. srcdoc
// doesn't carry response headers, so reapply the server's sandbox explicitly.
export async function privateFrame(frame, path, { auth, signal, slug, hash = '' }) {
  const url = new URL(path, location.origin);
  if (url.origin !== location.origin) throw new Error('Invalid preview address');
  url.searchParams.set('srcdoc', '1');
  const response = await auth.request(url.href, { signal, cache: 'no-store', redirect: 'error' });
  const csp = response.headers.get('Content-Security-Policy') || '';
  const preview = url.searchParams.has('preview');
  if (!response.ok || (preview ? csp !== 'sandbox allow-scripts' : !csp.startsWith('sandbox '))) {
    throw new Error('Couldn’t open this page. Check your access and reload.');
  }
  const html = await response.text();
  if (signal.aborted) return;
  const bridge = response.headers.get('X-HTML-Server-Bridge');
  if (!preview && slug && bridge) {
    const { bindPageData } = await import('./data-bridge.js');
    if (signal.aborted) return;
    const stop = bindPageData(frame, slug, Number(url.searchParams.get('v')), bridge === 'room');
    signal.addEventListener('abort', stop, { once: true });
  }
  const tokens = csp.split(';')[0].split(/\s+/).filter((s) => s.startsWith('allow-') && s !== 'allow-same-origin');
  frame.setAttribute('sandbox', tokens.join(' '));
  frame.referrerPolicy = 'no-referrer';
  // A srcdoc has no address to carry the #place: set it before the page's own scripts run
  // (at the first script the server put in the page, public/in-page-history.js).
  const place = JSON.stringify(hash).replaceAll('<', '\\u003c');
  frame.srcdoc = hash ? html.replace('<script data-html-server-history>', (first) => `<script>location.hash=${place}</script>${first}`) : html;
}
