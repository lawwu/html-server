// Quartz's graph view, for notes and framed pages: the "Graph View" box is a live local
// graph (this page and the pages linked to or from it), and its expand button opens the
// global graph over the page. The site's graph is embedded (<script id="site-graph">),
// so this works in a sandboxed note with no requests. No libraries: a small force
// simulation (pages repel, links pull, a gentle pull to the middle), drag a dot or the
// background, scroll to zoom, hover to see a page's neighbours, click to open it.
import { repel } from './repulsion.js';
import { simulate, layoutData, applyPositions } from './graph-simulation.js';
import { edgePath, graphBounds } from './graph-paths.js';
import { trapModal } from './modal.js';
const raw = JSON.parse(document.getElementById('site-graph')?.textContent || 'null');
const NS = 'http://www.w3.org/2000/svg';
const SETTLED = 0.02;
const FORCES = {
  local: { repel: 900, link: 55, strength: 0.08, center: 0.02 },
  global: { repel: 1500, link: 50, strength: 0.06, center: 0.006 },
};
const go = (url) => { try { window.top.location.href = url; } catch { location.href = url; } };

function el(tag, attrs, parent) {
  const e = document.createElementNS(NS, tag);
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
  parent?.append(e);
  return e;
}

function step(ns, es, { F, w, h, current, global }, alpha) {
  repel(ns, F.repel * alpha);
  for (const e of es) {
    const dx = e.t.x - e.s.x, dy = e.t.y - e.s.y, d = Math.hypot(dx, dy) || 1;
    const f = (d - F.link) * F.strength * alpha;
    e.s.vx += (dx / d) * f; e.s.vy += (dy / d) * f; e.t.vx -= (dx / d) * f; e.t.vy -= (dy / d) * f;
  }
  for (const n of ns) {
    if (n.id === current && !global) { n.vx += (w / 2 - n.x) * 0.1; n.vy += (h / 2 - n.y) * 0.1; }
    n.vx += (w / 2 - n.x) * F.center * alpha; n.vy += (h / 2 - n.y) * F.center * alpha;
    if (n.fixed) { n.vx = n.vy = 0; continue; }
    n.vx *= 0.6; n.vy *= 0.6;
    n.x += Math.max(-20, Math.min(20, n.vx)); n.y += Math.max(-20, Math.min(20, n.vy));
  }
  return alpha * 0.985;
}

/** Draw `nodes`/`edges` into `box` and run the simulation until it settles. Returns a stop function. */
function mount(box, nodes, edges, { current, global }) {
  const F = global ? FORCES.global : FORCES.local;
  let w = box.clientWidth || 280, h = box.clientHeight || 250;
  const svg = el('svg', { class: 'live-graph', viewBox: `0 0 ${w} ${h}`, role: 'group', 'aria-label': global ? 'All pages and the links between them' : 'Pages linked to or from this one' });
  const view = el('g', {}, svg);
  const gEdges = el('g', { class: 'edges' }, view);
  const gNodes = el('g', { class: 'nodes' }, view);
  // Replace the static graph, leaving the expand link's icon in place.
  box.querySelector(':scope > svg')?.remove();
  box.append(svg);

  const dense = nodes.length > 256;
  svg.classList.toggle('dense', dense);
  const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
  // A dense static view has little time to spread out from the usual ring.
  const spiral = dense && reduced;
  const ns = nodes.map((n, i) => {
    const a = spiral ? i * 2.39996 : (i / nodes.length) * Math.PI * 2;
    const r = n.id === current ? 0 : spiral ? 10 * Math.sqrt(i + 1)
      : Math.min(w, h) * (global ? 0.35 : 0.3) * (0.6 + 0.4 * ((i * 7919) % 97) / 97);
    return { ...n, x: w / 2 + Math.cos(a) * r, y: h / 2 + Math.sin(a) * r, vx: 0, vy: 0, incident: [] };
  });
  const byId = new Map(ns.map((n) => [n.id, n]));
  const es = edges.map(([s, t]) => ({ s: byId.get(s), t: byId.get(t) })).filter((e) => e.s && e.t && e.s !== e.t);
  for (const e of es) { e.s.incident.push(e); e.t.incident.push(e); }

  const base = dense ? el('g', { class: 'edge-base' }, gEdges) : gEdges;
  const lines = edgePath(base, 'link'), selected = edgePath(gEdges, 'link on');
  if (!dense) for (const e of es) e.line = el('line', {}, gEdges);
  for (const n of ns) {
    n.g = el('g', { class: `node${n.id === current ? ' current' : ''}`, tabindex: '0', role: 'link', 'aria-label': n.title }, gNodes);
    n.r = (global ? 2.2 : 3) + Math.sqrt(n.incident.length) * (global ? 0.9 : 1.1);
    n.c = el('circle', { r: n.r.toFixed(1) }, n.g);
    n.label = el('text', { dy: (n.r + 9).toFixed(1) }, n.g);
    n.label.textContent = n.title.length > 28 ? `${n.title.slice(0, 27)}…` : n.title;
    n.g.addEventListener('keydown', (ev) => { if (ev.key === 'Enter') go(n.url); });
    n.g.addEventListener('pointerenter', () => { if (!drag) hover(n); });
    n.g.addEventListener('pointerleave', () => { if (!drag) hover(null); });
  }

  // --- view: pan and zoom ------------------------------------------------------------
  let k = 1, tx = 0, ty = 0;
  const apply = () => {
    view.setAttribute('transform', `translate(${tx} ${ty}) scale(${k})`);
    svg.style.setProperty('--k', k);
    svg.classList.toggle('zoomed', k > (global ? 1.8 : 1.3));
  };
  const toLocal = (ev) => {
    const r = svg.getBoundingClientRect();
    return [((ev.clientX - r.left) * (w / r.width) - tx) / k, ((ev.clientY - r.top) * (h / r.height) - ty) / k];
  };
  svg.addEventListener('wheel', (ev) => {
    ev.preventDefault();
    const [x, y] = toLocal(ev);
    const k2 = Math.min(6, Math.max(0.25, k * Math.exp(-ev.deltaY * 0.0015)));
    tx -= x * (k2 - k); ty -= y * (k2 - k); k = k2;
    apply();
  }, { passive: false });

  // --- drag a node, or pan; a click without movement opens the page ------------------
  let drag = null;
  svg.addEventListener('pointerdown', (ev) => {
    const n = ns.find((m) => m.g.contains(ev.target));
    drag = { n, x0: ev.clientX, y0: ev.clientY, tx, ty, moved: false };
    svg.setPointerCapture(ev.pointerId);
    if (n) { stopWorker(); n.fixed = true; heat(0.4); }
  });
  svg.addEventListener('pointermove', (ev) => {
    if (!drag) return;
    if (Math.hypot(ev.clientX - drag.x0, ev.clientY - drag.y0) > 4) drag.moved = true;
    if (drag.n) { [drag.n.x, drag.n.y] = toLocal(ev); drag.n.vx = drag.n.vy = 0; heat(0.3); } else {
      const r = svg.getBoundingClientRect();
      tx = drag.tx + (ev.clientX - drag.x0) * (w / r.width);
      ty = drag.ty + (ev.clientY - drag.y0) * (h / r.height);
      apply();
    }
  });
  const release = (event) => {
    if (drag?.n) {
      drag.n.fixed = false;
      if (!drag.moved && event.type === 'pointerup') go(drag.n.url);
      else if (!startWorker() && alpha > SETTLED) heat(alpha);
    }
    drag = null;
  };
  svg.addEventListener('pointerup', release);
  svg.addEventListener('pointercancel', release);

  let highlighted;
  function hover(n) {
    svg.classList.toggle('hovering', !!n);
    const mark = (node, on) => {
      if (!node) return;
      node.g.classList.toggle('on', on);
      for (const e of node.incident) {
        (node === e.s ? e.t : e.s).g.classList.toggle('on', on);
        if (!dense) e.line.classList.toggle('on', on);
      }
    };
    mark(highlighted, false);
    mark(n, true);
    highlighted = n;
    if (dense) drawSelected();
  }
  function drawSelected() {
    if (highlighted) {
      for (const { s, t } of highlighted.incident) selected.add('M' + s.pos + 'L' + t.pos);
    }
    selected.finish();
  }

  // --- simulation ------------------------------------------------------------------------
  let alpha = 1, raf = 0;
  const heat = (a) => { alpha = Math.max(alpha, a); if (!raf) raf = requestAnimationFrame(frame); };
  const tick = () => { alpha = step(ns, es, { F, w, h, current, global }, alpha); };
  let worker;
  function stopWorker() {
    if (!worker) return;
    worker.terminate();
    cancelAnimationFrame(raf);
    raf = 0;
    worker = null;
  }
  function startWorker() {
    if (!global || !dense || reduced || !window.Worker || alpha <= SETTLED) return false;
    let url;
    try {
      // An opaque-origin note can't import a worker by URL. Only these
      // trusted functions become code. No page data goes into the script.
      const script = [repel, step, simulate, `simulate(step, ${SETTLED});`].join('\n');
      url = URL.createObjectURL(new Blob([script], { type: 'text/javascript' }));
      const task = worker = new Worker(url);
      const layout = { F, w, h, global };
      task.onerror = task.onmessageerror = e => {
        e.preventDefault();
        if (task !== worker) return;
        stopWorker();
        heat(alpha);
      };
      task.onmessage = ({ data: { heat: next, positions } }) => {
        if (worker !== task) return;
        cancelAnimationFrame(raf);
        raf = requestAnimationFrame(() => {
          raf = 0;
          if (task !== worker) return;
          // A resize translates the center without changing any forces.
          applyPositions(ns, positions, (w - layout.w) / 2, (h - layout.h) / 2);
          alpha = next;
          draw();
          if (alpha > SETTLED) task.postMessage('ready');
          else { stopWorker(); if (!fitted) fit(); }
        });
      };
      task.postMessage({ ...layoutData(ns, es, alpha), layout });
      cancelAnimationFrame(raf); raf = 0;
      return true;
    } catch { stopWorker(); return false; }
    finally { if (url) URL.revokeObjectURL(url); }
  }
  function draw() {
    // Highlights must use the positions on screen even if the simulation
    // has advanced since the last paint.
    for (const n of ns) {
      n.pos = n.x.toFixed(1) + ',' + n.y.toFixed(1);
      n.g.setAttribute('transform', `translate(${n.pos})`);
    }
    for (const e of es) {
      if (dense) {
        lines.add('M' + e.s.pos + 'L' + e.t.pos);
        continue;
      }
      e.line.setAttribute('x1', e.s.x.toFixed(1)); e.line.setAttribute('y1', e.s.y.toFixed(1));
      e.line.setAttribute('x2', e.t.x.toFixed(1)); e.line.setAttribute('y2', e.t.y.toFixed(1));
    }
    lines.finish();
    if (dense && highlighted) drawSelected();
  }
  // Once, when the layout first settles: zoom so the graph fills the box (never past 2x).
  let fitted = false, fitFrame = 0;
  function fit() {
    fitted = true;
    if (!ns.length) return;
    const { x0, x1, y0, y1 } = graphBounds(ns), pad = 24;
    const k2 = Math.min(2, (w - pad * 2) / Math.max(x1 - x0, 1), (h - pad * 2) / Math.max(y1 - y0, 1));
    const from = { k, tx, ty }, to = { k: k2, tx: w / 2 - ((x0 + x1) / 2) * k2, ty: h / 2 - ((y0 + y1) / 2) * k2 };
    if (matchMedia('(prefers-reduced-motion: reduce)').matches) {
      ({ k, tx, ty } = to);
      apply();
      return;
    }
    const t0 = performance.now();
    (function step(now) {
      const p = reduced ? 1 : Math.min(1, (now - t0) / 400), e = 1 - (1 - p) ** 3;
      k = from.k + (to.k - from.k) * e; tx = from.tx + (to.tx - from.tx) * e; ty = from.ty + (to.ty - from.ty) * e;
      apply();
      if (p < 1) fitFrame = requestAnimationFrame(step);
    })(t0);
  }
  // When workers are unavailable, keep every force step but skip
  // expensive intermediate SVG paints.
  let paints = 0;
  function frame() {
    tick(); tick();
    raf = !reduced && alpha > SETTLED ? requestAnimationFrame(frame) : 0;
    if (!dense || !raf || drag || paints++ % 6 === 0) draw();
    if (!raf && !fitted) fit();
  }
  if (reduced) {
    const start = performance.now();
    for (let i = 0; i < 400; i++) {
      tick();
      if (dense && performance.now() - start > 80) break;
    }
    draw();
    fit();
  } else if (startWorker()) draw();
  else heat(1);
  apply();

  const resize = new ResizeObserver(() => {
    const w2 = box.clientWidth, h2 = box.clientHeight;
    if (!w2 || !h2 || (w2 === w && h2 === h)) return;
    for (const n of ns) { n.x += (w2 - w) / 2; n.y += (h2 - h) / 2; }
    w = w2; h = h2;
    svg.setAttribute('viewBox', `0 0 ${w} ${h}`);
    draw();
  });
  resize.observe(box);
  return () => {
    cancelAnimationFrame(raf);
    cancelAnimationFrame(fitFrame);
    stopWorker();
    resize.disconnect();
    svg.remove();
  };
}

if (raw) {
  const nodes = raw.nodes.map(([id, title, url]) => ({ id, title, url }));
  const current = raw.current;
  const box = document.querySelector('.graph-box');
  if (box) {
    // Local: this page and its neighbours (Quartz's depth 1), links among them.
    const keep = new Set([current]);
    for (const [s, t] of raw.edges) { if (s === current) keep.add(t); if (t === current) keep.add(s); }
    mount(box, nodes.filter((n) => keep.has(n.id)), raw.edges.filter(([s, t]) => keep.has(s) && keep.has(t)), { current, global: false });
  }

  // Global: the expand button opens every page over the current one.
  let overlay = null, stop = null, releaseFocus = null;
  const close = () => {
    if (!overlay || overlay.hidden) return;
    overlay.hidden = true;
    stop?.();
    stop = null;
    document.documentElement.classList.remove('searching');
    releaseFocus?.();
    releaseFocus = null;
  };
  document.querySelector('.graph-expand')?.addEventListener('click', (ev) => {
    ev.preventDefault();
    if (!overlay) {
      overlay = document.createElement('div');
      overlay.className = 'graph-overlay';
      overlay.innerHTML = '<div class="graph-panel" role="dialog" aria-modal="true" aria-label="Graph of all pages">'
        + '<div class="graph-panel-bar"><span>Graph of all pages</span>'
        + '<button type="button" class="icon-btn" aria-label="Close">✕</button></div><div class="graph-stage"></div></div>';
      document.body.append(overlay);
      overlay.addEventListener('mousedown', (e) => { if (e.target === overlay) close(); });
      overlay.querySelector('button').addEventListener('click', close);
      addEventListener('keydown', (e) => { if (e.key === 'Escape') close(); });
    }
    overlay.hidden = false;
    document.documentElement.classList.add('searching'); // no page scroll underneath
    stop = mount(overlay.querySelector('.graph-stage'), nodes, raw.edges, { current, global: true });
    releaseFocus = trapModal(overlay, close, ev.currentTarget);
  });
}
