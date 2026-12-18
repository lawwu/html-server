// Trusted controls around two independent, opaque live previews. Keep the frames
// mounted through layout, viewport and reveal changes so a prototype stays interactive.
import { latestRequest } from './async-state.js';
import './copy.js';

const presets = { desktop: [1440, 900], tablet: [768, 1024], mobile: [390, 844] };
const icon = (path) => `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="${path}"/></svg>`;
const markup = `
<div class="compare-bar">
  <div class="compare-pair">
    <label>Before <select id="before-version"></select></label>
    <button id="swap-versions" title="Swap versions" aria-label="Swap versions">${icon('M3 8h18l-4-4M21 16H3l4 4')}</button>
    <label>After <select id="after-version"></select></label>
  </div>
  <div class="segments" role="group" aria-label="Comparison mode">
    <button data-mode="side">${icon('M2 4h8v16H2zM14 4h8v16h-8z')}Side by side</button>
    <button data-mode="toggle">${icon('M8 4h13v13H8zM4 8H3v13h13v-1')}Toggle</button>
    <button data-mode="slider">${icon('M12 2v20M8 5H2v14h6M16 5h6v14h-6')}Slider</button>
  </div>
  <div class="segments" role="group" aria-label="Viewport">
    <button data-viewport="desktop">${icon('M2 4h20v13H2zM12 17v4M8 21h8')}Desktop</button>
    <button data-viewport="tablet">${icon('M5 2h14v20H5zM11 19h2')}Tablet</button>
    <button data-viewport="mobile">${icon('M7 2h10v20H7zM11 19h2')}Mobile</button>
  </div>
  <div class="compare-tools">
    <span id="comparison-link" hidden></span>
    <button id="copy-comparison" class="copy-source" data-copy-text="comparison-link" title="Copy comparison link">${icon('M9 9h12v12H9zM5 15H3V3h12v2')}<span aria-live="polite">Copy link</span></button>
    <button id="reload-comparison" title="Reload both previews" aria-label="Reload both previews">${icon('M20 5v6h-6M20 11a8 8 0 1 0-2 6')}</button>
  </div>
</div>
<div class="compare-canvas">
  <div class="compare-info">
    <span id="viewport-size"></span>
    <select id="compare-zoom" aria-label="Preview zoom"><option value="fit">Fit</option><option value="1">100%</option></select>
    <label><input id="sync-scroll" type="checkbox" checked> Sync scroll</label>
    <span class="compare-links"><a id="files-jump" href="#compare-files" hidden></a><button class="link-btn" data-diff-type="text">Visible text</button><button class="link-btn" data-diff-type="source">Source</button></span>
  </div>
  <div id="compare-scroll">
    <div id="compare-board">
      <div class="compare-labels">
        <div id="before-label"></div><div id="after-label"></div>
        <div id="flip" class="segments" role="group" aria-label="Show version">
          <button data-show="before"></button><button data-show="after"></button>
        </div>
      </div>
      <div id="compare-stage">
        <div class="compare-pane" id="before-pane"></div>
        <div class="compare-pane" id="after-pane"></div>
        <input type="range" id="reveal" min="0" max="100" value="50" aria-label="Before and after">
        <div class="compare-grip" aria-hidden="true"><span>${icon('M8 7l-5 5 5 5M16 7l5 5-5 5')}</span></div>
      </div>
    </div>
  </div>
</div>
<div id="compare-files" hidden></div>`;

export function visualComparison(root, { auth, onPair, onDiff, onReload }) {
  root.innerHTML = markup;
  const el = (id) => root.querySelector('#' + id);
  const before = el('before-pane'), after = el('after-pane'), slider = el('reveal');
  const reads = latestRequest(), fileRead = latestRequest();
  const params = new URLSearchParams(location.search);
  let mode = ['side', 'toggle', 'slider'].includes(params.get('mode')) ? params.get('mode') : 'side';
  let viewport = Object.hasOwn(presets, params.get('viewport')) ? params.get('viewport')
    : matchMedia('(max-width: 600px)').matches ? 'mobile' : 'desktop';
  let shown = params.get('show') === 'before' ? 'before' : 'after';
  if (params.has('split')) slider.value = params.get('split');
  let pair, page, path, lastScroll;

  function updateLink() {
    const query = new URLSearchParams({ of: 'visual', from: pair.from, to: pair.to, mode, viewport });
    if (mode === 'slider') query.set('split', slider.value);
    if (mode === 'toggle') query.set('show', shown);
    history.replaceState(null, '', `/review/${path}?${query}`);
    el('comparison-link').textContent = location.href;
  }

  function fit() {
    if (root.hidden) return;
    const [width, height] = presets[viewport];
    const room = el('compare-scroll').clientWidth;
    const available = mode === 'side' ? (room - 16) / 2 : room;
    const scale = Math.min(1, available / width, Math.max(400, innerHeight * .68) / height);
    const zoom = el('compare-zoom').value === 'fit' ? scale : 1;
    const style = el('compare-board').style;
    style.setProperty('--frame-w', width + 'px');
    style.setProperty('--frame-h', height + 'px');
    style.setProperty('--zoom', zoom);
    el('viewport-size').textContent = `${width} × ${height}`;
    el('compare-zoom').options[0].textContent = `Fit (${Math.round(scale * 100)}%)`;
  }

  function reveal() {
    root.style.setProperty('--split', slider.value + '%');
    slider.setAttribute('aria-valuetext', `${slider.value}% before, ${100 - slider.value}% after`);
  }

  function layout() {
    root.dataset.mode = mode;
    for (const key of ['mode', 'viewport', 'show']) {
      const active = { mode, viewport, show: shown }[key];
      for (const b of root.querySelectorAll(`button[data-${key}]`)) b.setAttribute('aria-pressed', String(b.dataset[key] === active));
    }
    before.inert = mode === 'toggle' && shown !== 'before';
    after.inert = mode === 'toggle' && shown !== 'after';
    reveal();
    fit();
    updateLink();
  }

  function selectPair() {
    onPair({ from: Number(el('before-version').value), to: Number(el('after-version').value) });
  }
  el('before-version').onchange = el('after-version').onchange = selectPair;
  el('swap-versions').onclick = () => onPair({ from: pair.to, to: pair.from });
  el('compare-zoom').onchange = fit;
  el('reload-comparison').onclick = () => onReload(pair);
  slider.oninput = reveal;
  slider.onchange = updateLink;
  for (const b of root.querySelectorAll('[data-mode]')) b.onclick = () => { mode = b.dataset.mode; layout(); };
  for (const b of root.querySelectorAll('[data-viewport]')) b.onclick = () => { viewport = b.dataset.viewport; layout(); };
  for (const b of root.querySelectorAll('[data-show]')) b.onclick = () => { shown = b.dataset.show; layout(); };
  for (const b of root.querySelectorAll('[data-diff-type]')) b.onclick = () => onDiff({ ...pair, source: b.dataset.diffType === 'source' });
  el('flip').onkeydown = (e) => {
    if (!['ArrowLeft', 'ArrowRight'].includes(e.key)) return;
    e.preventDefault();
    const button = el('flip').querySelector(`[data-show="${e.key === 'ArrowLeft' ? 'before' : 'after'}"]`);
    button.focus();
    button.click();
  };
  new ResizeObserver(fit).observe(el('compare-scroll'));
  addEventListener('resize', fit);

  // Accept only scroll offsets from the two mounted frames. No navigation,
  // page HTML, account information or URLs pass through this channel.
  function syncScroll() {
    if (!lastScroll || !el('sync-scroll').checked) return;
    lastScroll.peer.querySelector('iframe')?.contentWindow?.postMessage({ htmlServer: 'compare-scroll', y: lastScroll.y }, '*');
  }
  el('sync-scroll').onchange = syncScroll;
  addEventListener('message', ({ source, data, origin }) => {
    if (root.hidden || origin !== 'null' || data?.htmlServer !== 'compare-scroll' || !Number.isFinite(data.y)) return;
    const a = before.querySelector('iframe')?.contentWindow, b = after.querySelector('iframe')?.contentWindow;
    if (!source || (source !== a && source !== b)) return;
    lastScroll = { peer: source === a ? after : before, y: data.y };
    syncScroll();
  });

  async function preview(side, n, request) {
    const title = `${side === 'before' ? 'Before' : 'After'} · v${n}`;
    const version = page.versions.find((v) => v.n === n);
    const label = el(side + '-label');
    const note = document.createElement('span');
    const made = [version.made?.model, version.made?.tool].filter(Boolean).join(' · ');
    note.textContent = [version.note || version.author, made].filter(Boolean).join(' · ');
    label.replaceChildren(title, note);
    label.title = [title, version.author, version.note, made].filter(Boolean).join(' · ');
    root.querySelector(`[data-show="${side}"]`).textContent = title;
    const pane = el(side + '-pane');
    pane.textContent = `Loading v${n}…`;
    const frame = document.createElement('iframe');
    frame.title = title;
    frame.onload = () => { if (lastScroll?.peer === pane) syncScroll(); };
    frame.setAttribute('sandbox', 'allow-scripts');
    frame.referrerPolicy = 'no-referrer';
    const url = `${page.url}?v=${n}&preview=1&compare=1`;
    // A private iframe navigation can't carry a saved bearer token. Fetch
    // only the server's rendered preview, with its version-specific base URL.
    if (page.visibility !== 'public') {
      try {
        const address = new URL(url, location.origin);
        if (address.origin !== location.origin) throw new Error();
        address.searchParams.set('srcdoc', '1');
        const r = await auth.request(address.href, { signal: request.signal, cache: 'no-store', redirect: 'error' });
        // srcdoc does not carry the response's CSP. Require a preview and
        // keep the matching sandbox on the frame, including under SSO.
        if (!r.ok || r.headers.get('Content-Security-Policy') !== 'sandbox allow-scripts') throw new Error();
        const html = await r.text();
        if (!request.current) return;
        frame.srcdoc = html;
      } catch {
        if (request.current) pane.textContent = `Couldn’t load v${n}. Check your access and reload.`;
        return;
      }
    } else frame.src = url;
    pane.replaceChildren(frame);
  }

  function close() {
    reads.cancel();
    fileRead.cancel();
    root.hidden = true;
    before.replaceChildren();
    after.replaceChildren();
    for (const node of root.querySelectorAll('.compare-pair select, .compare-labels > div:not(#flip), [data-show], #files-jump, #comparison-link')) {
      node.replaceChildren();
      node.removeAttribute('title');
    }
    el('compare-files').replaceChildren();
    lastScroll = path = pair = page = null;
  }

  async function open(meta, versions) {
    page = meta;
    pair = versions;
    path = page.slug.split('/').map(encodeURIComponent).join('/');
    lastScroll = null;
    root.hidden = false;
    fileRead.cancel();
    const request = reads.start();
    for (const [id, n] of [['before-version', pair.from], ['after-version', pair.to]]) {
      const select = el(id);
      select.replaceChildren(...page.versions.slice().reverse().map((v) => new Option(`v${v.n}`, v.n, false, v.n === n)));
    }
    layout();
    const query = new URLSearchParams({ from: pair.from, to: pair.to });
    const files = el('compare-files');
    files.hidden = el('files-jump').hidden = true;
    files.replaceChildren();
    const loadFiles = async () => {
      try {
        const r = await auth.request(`/api/artifacts/${encodeURIComponent(page.slug)}/diff?${query}&of=files`, { signal: request.signal });
        if (!r.ok) throw new Error();
        const result = await r.json();
        if (!request.current || !result.bundled) return;
        files.hidden = el('files-jump').hidden = false;
        el('files-jump').textContent = `Changed files (${result.files.length})`;
        changedFiles(files, result.files, `/review/${path}/changes?${query}&of=source`, auth, fileRead);
      } catch {
        if (!request.current) return;
        files.hidden = false;
        files.textContent = 'Couldn’t load changed files. Reload to try again.';
      }
    };
    try { await Promise.all([preview('before', pair.from, request), preview('after', pair.to, request), loadFiles()]); }
    finally { request.finish(); }
  }

  return { open, close };
}

function changedFiles(container, files, url, auth, reads) {
  const header = document.createElement('header');
  const title = document.createElement('h2');
  title.textContent = files.length ? `Changed files (${files.length})` : 'No files changed';
  const counts = document.createElement('span');
  const totals = ['modified', 'added', 'removed'].map((status) => {
    const count = files.filter((f) => f.status === status).length;
    return count ? `${count} ${status}` : '';
  }).filter(Boolean).join(' · ');
  counts.textContent = totals;
  title.append(counts);
  header.append(title);
  container.append(header);
  if (files.length >= 10) {
    const filter = document.createElement('input');
    filter.type = 'search';
    filter.placeholder = 'Filter by path or status';
    filter.setAttribute('aria-label', 'Filter changed files');
    header.append(filter);
    counts.setAttribute('aria-live', 'polite');
    const names = files.map((f) => (f.status + ' ' + f.path).toLowerCase());
    filter.oninput = () => {
      const words = filter.value.trim().toLowerCase().split(/\s+/).filter(Boolean);
      let matches = 0;
      container.querySelectorAll('details').forEach((row, i) => {
        row.hidden = !words.every((word) => names[i].includes(word));
        if (row.hidden) row.open = false;
        else matches++;
      });
      counts.textContent = !words.length ? totals : matches ? `Showing ${matches} of ${files.length}` : 'No matching files';
    };
  }
  const size = (bytes) => bytes == null ? '—' : bytes < 1024 ? `${bytes} B` : `${(bytes / 1024).toFixed(1)} KB`;
  for (const file of files) {
    const row = document.createElement('details');
    row.name = 'file-diff';
    const summary = document.createElement('summary');
    const status = document.createElement('span'), path = document.createElement('code'), delta = document.createElement('small');
    status.className = file.status;
    status.textContent = file.status;
    path.textContent = file.path;
    const kind = file.kind === 'binary' ? 'Binary · ' : file.kind === 'large' ? 'Large file · ' : '';
    delta.textContent = `${kind}${size(file.before)} → ${size(file.after)}`;
    summary.append(status, path, delta);
    const body = document.createElement('div');
    row.append(summary, body);
    container.append(row);
    let pending;
    row.ontoggle = async () => {
      if (!row.isConnected) return;
      if (!row.open) {
        if (pending?.current) reads.cancel();
        body.replaceChildren();
        return;
      }
      if (file.kind !== 'text') {
        body.textContent = file.kind === 'binary' ? 'Binary file' : 'File too large for a line diff';
        return;
      }
      const request = pending = reads.start();
      body.textContent = 'Loading changes…';
      try {
        const response = await auth.request(url + '&file=' + encodeURIComponent(file.path), { signal: request.signal });
        if (!response.ok) throw new Error();
        const html = await response.text();
        if (!request.current || !row.open) return;
        const frame = document.createElement('iframe');
        frame.setAttribute('sandbox', '');
        frame.title = `Changes to ${file.path}`;
        frame.srcdoc = html;
        body.replaceChildren(frame);
      } catch {
        if (request.current && row.open) body.textContent = 'Couldn’t load changes. Reopen the file to try again.';
      } finally { request.finish(); }
    };
  }
}
