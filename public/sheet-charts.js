// Charts in the sheet editor (public/sheet.js): drawing them over the grid, moving and sizing
// them, and the panel that changes one. What a chart shows and its drawing are sheet-chart.js.
import { CHART_NAMES, chartData, chartElement, chartTree } from './sheet-chart.js';
import { CHART_SIZE, chartAreas, chartPlace } from './sheet-book.js';
import { MAX_COLS, MAX_ROWS, cellName, parseCell } from './sheet-formulas.js';

const $ = (id) => document.getElementById(id);
const newId = () => `c${[...crypto.getRandomValues(new Uint32Array(2))].map((n) => n.toString(36)).join('')}`;

/**
 * `at`: what this needs of the grid. book(), values(), sheet(), index(), editable(), edit(steps),
 * place(r, c) (a cell's corner in the layer), cellAt(x, y) (the cell there), frozen() ({ x, y }:
 * where cells that scroll begin), size() (the layer's), range() (what is selected), reveal(r, c),
 * focusGrid(), redraw(), say(text).
 */
export function sheetCharts(at) {
  const layer = $('sheet-charts'), panel = $('chart-panel'), form = panel.querySelector('form'), tip = $('chart-tip');
  const drawn = new Map(); // id -> { node, chart, values }
  let picked = null, drag = null, tab = null;
  const chartOf = (id) => at.sheet().charts[id];
  const put = (id, patch) => { const c = chartOf(id); return !!c && at.edit([{ op: 'chart', sheet: at.sheet().id, id, set: { ...c, ...patch } }]); };

  function draw() {
    const { charts, id: now } = at.sheet(), size = at.size(), frozen = at.frozen();
    if (now !== tab) { tab = now; drag = null; pick(null); layer.replaceChildren(); drawn.clear(); }
    if (picked && !charts[picked]) { drag = null; pick(null); }
    layer.style.width = `${size.w}px`; layer.style.height = `${size.h}px`;
    for (const [id, d] of drawn) if (!charts[id]) { d.node.remove(); drawn.delete(id); }
    for (const [id, chart] of Object.entries(charts)) {
      let d = drawn.get(id);
      if (!d) {
        const node = document.createElement('div');
        node.className = 'sheet-chart'; node.dataset.chart = id;
        drawn.set(id, d = { node }); layer.append(node);
      }
      const moving = drag?.id === id ? drag : null, width = moving?.width ?? chart.width, height = moving?.height ?? chart.height;
      if (d.chart !== chart || d.values !== at.values() || d.width !== width || d.height !== height || d.editable !== at.editable()) {
        d.data = d.chart === chart && d.values === at.values() ? d.data : chartData(at.book(), at.values(), at.index(), chart);
        Object.assign(d, { chart, values: at.values(), width, height, editable: at.editable() });
        const name = chart.title ?? `${CHART_NAMES[chart.type]} chart`;
        d.node.replaceChildren(chartElement(chartTree(chart, d.data, { width, height })));
        d.node.style.width = `${width}px`; d.node.style.height = `${height}px`;
        if (d.editable) { d.node.tabIndex = 0; d.node.setAttribute('role', 'group'); d.node.setAttribute('aria-label', `${name}. Enter changes it, arrow keys move it, Shift and arrow keys size it, Delete removes it`); d.node.append(Object.assign(document.createElement('i'), { className: 'size' })); }
        else { d.node.removeAttribute('tabindex'); d.node.removeAttribute('role'); d.node.removeAttribute('aria-label'); }
      }
      const { r, c } = parseCell(chart.at), p = at.place(r, c), x = p.x + (moving?.dx ?? 0), y = p.y + (moving?.dy ?? 0);
      const over = !moving && { x: Math.max(0, (p.frozenCol ? at.head.x : frozen.x) - x), y: Math.max(0, (p.frozenRow ? at.head.y : frozen.y) - y) };
      d.node.style.transform = `translate(${x}px, ${y}px)`;
      d.node.style.clipPath = over && (over.x || over.y) ? `inset(${over.y}px 0 0 ${over.x}px)` : '';
      d.node.classList.toggle('picked', id === picked); d.node.classList.toggle('moving', !!moving?.moved);
      d.node.hidden = x > size.w || y > size.h || x + width < 0 || y + height < 0;
    }
    if (picked && !form.contains(document.activeElement)) fill();
  }

  // --- the panel ---------------------------------------------------------------------------
  function fill() {
    const c = chartOf(picked), f = form.elements;
    if (!c) return;
    f.type.value = c.type; f.title.value = c.title ?? ''; f.range.value = c.range; f.stacked.checked = !!c.stacked; f.by_row.checked = !!c.by_row;
    f.stacked.closest('label').hidden = !['column', 'bar', 'area'].includes(c.type);
    said(c.range);
  }
  const said = (range) => { $('chart-problem').textContent = range === '#REF!' ? 'The cells it showed were deleted. Give it others.' : chartAreas(range) ? '' : 'Write cells as A1:C9, or A1:A9,D1:D9'; };
  function pick(id, { open = false } = {}) {
    if (picked !== id && form.contains(document.activeElement)) document.activeElement.blur(); // what was typed goes to the chart it was typed for
    picked = id;
    panel.hidden = !id || !(open || !panel.hidden);
    if (id) fill();
    at.redraw();
  }
  function change(e) {
    const c = chartOf(picked), name = e.target.name;
    if (!c || !name) return;
    const v = e.target.type === 'checkbox' ? e.target.checked : e.target.value.trim();
    if (name === 'range') { said(v); if (!chartAreas(v)) return; }
    if ((c[name] ?? (typeof v === 'boolean' ? false : '')) !== v) put(picked, { [name]: v || undefined });
    form.elements.stacked.closest('label').hidden = !['column', 'bar', 'area'].includes(chartOf(picked)?.type);
  }
  form.addEventListener('change', change);
  form.addEventListener('submit', (e) => { e.preventDefault(); document.activeElement.blur(); });
  form.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.preventDefault(); close(); } });
  panel.addEventListener('click', (e) => {
    const run = e.target.closest('[data-chart-run]')?.dataset.chartRun;
    if (run === 'close') close();
    if (run === 'delete') remove(picked);
    if (run === 'selection') { form.elements.range.value = at.range(); change({ target: form.elements.range }); }
  });
  function close() { const id = picked; panel.hidden = true; pick(null); (drawn.get(id)?.node ?? null)?.focus({ preventScroll: true }); }
  function remove(id) { if (at.edit([{ op: 'chart', sheet: at.sheet().id, id, set: null }])) { panel.hidden = true; at.say('The chart was deleted. Undo brings it back.'); at.focusGrid(); } }

  /** A chart of these cells, beside them, open in the panel. */
  function add(range) {
    const id = newId(), s = at.sheet(), place = chartPlace(s);
    if (!at.edit([{ op: 'chart', sheet: s.id, id, set: { type: 'column', range, at: place, ...CHART_SIZE } }])) return;
    const { r, c } = parseCell(place);
    at.reveal(Math.min(MAX_ROWS - 1, r + 11), Math.min(MAX_COLS - 1, c + 4)); at.reveal(r, c);
    draw(); pick(id, { open: true });
    form.elements.title.focus();
  }

  // --- the pointer and keys ------------------------------------------------------------------
  const idOf = (e) => e.target.closest('.sheet-chart')?.dataset.chart;
  layer.addEventListener('pointerdown', (e) => {
    const id = idOf(e);
    if (!id || e.button !== 0) return;
    e.stopPropagation();
    if (!at.editable()) return;
    if (e.pointerType === 'touch' && picked !== id) return; // a finger scrolls until the chart is chosen
    e.preventDefault();
    at.finish();
    pick(id); drawn.get(id)?.node.focus({ preventScroll: true });
    const c = chartOf(id);
    if (!c) return;
    drag = { id, x: e.clientX, y: e.clientY, sizing: e.target.classList.contains('size'), chart: c };
    drawn.get(id).node.setPointerCapture(e.pointerId);
  });
  layer.addEventListener('pointermove', (e) => {
    if (drag) {
      const dx = e.clientX - drag.x, dy = e.clientY - drag.y;
      if (!drag.moved && Math.hypot(dx, dy) < 4) return;
      drag.moved = true; tip.hidden = true;
      if (drag.sizing) { drag.width = Math.round(Math.max(160, Math.min(2000, drag.chart.width + dx))); drag.height = Math.round(Math.max(120, Math.min(1500, drag.chart.height + dy))); } else { drag.dx = dx; drag.dy = dy; }
      at.redraw();
      return;
    }
    const text = e.target.dataset?.tip;
    tip.hidden = !text;
    if (!text) return;
    tip.textContent = text;
    tip.style.left = `${Math.max(4, Math.min(e.clientX + 12, innerWidth - tip.offsetWidth - 4))}px`; tip.style.top = `${Math.max(4, e.clientY - tip.offsetHeight - 10)}px`;
  });
  layer.addEventListener('pointerleave', () => { tip.hidden = true; });
  for (const type of ['pointerup', 'pointercancel']) layer.addEventListener(type, () => {
    const was = drag;
    drag = null;
    if (!was?.moved || type === 'pointercancel' || !chartOf(was.id)) { at.redraw(); return; }
    if (was.sizing) put(was.id, { width: was.width, height: was.height });
    else {
      // Its corner goes to the nearest cell's.
      const { r, c } = parseCell(chartOf(was.id).at), p = at.place(r, c), to = at.cellAt(p.x + was.dx, p.y + was.dy);
      if (to.r !== r || to.c !== c) put(was.id, { at: cellName(to.r, to.c) });
    }
    at.redraw();
  });
  layer.addEventListener('click', (e) => { const id = idOf(e); if (id && at.editable() && e.pointerType === 'touch' && picked !== id) pick(id, { open: true }); });
  layer.addEventListener('dblclick', (e) => { const id = idOf(e); if (id && at.editable()) { e.stopPropagation(); pick(id, { open: true }); } });
  layer.addEventListener('focusin', (e) => { const id = idOf(e); if (id && id !== picked && at.editable()) pick(id); });
  layer.addEventListener('keydown', (e) => {
    const id = idOf(e), c = id && chartOf(id);
    if (!c || !at.editable() || e.metaKey || e.ctrlKey || e.altKey) return;
    const arrow = { ArrowUp: [-1, 0], ArrowDown: [1, 0], ArrowLeft: [0, -1], ArrowRight: [0, 1] }[e.key];
    if (arrow) {
      e.preventDefault();
      if (e.shiftKey) put(id, { width: Math.max(160, Math.min(2000, c.width + arrow[1] * 20)), height: Math.max(120, Math.min(1500, c.height + arrow[0] * 20)) });
      else { const p = parseCell(c.at), r = Math.max(0, Math.min(MAX_ROWS - 1, p.r + arrow[0])), col = Math.max(0, Math.min(MAX_COLS - 1, p.c + arrow[1])); if (put(id, { at: cellName(r, col) })) at.reveal(r, col); }
    } else if (e.key === 'Enter' || e.key === 'F2') { e.preventDefault(); pick(id, { open: true }); form.elements.type.focus(); }
    else if (e.key === 'Delete' || e.key === 'Backspace') { e.preventDefault(); remove(id); }
    else if (e.key === 'Escape') { e.preventDefault(); leave(); at.focusGrid(); }
  });
  function leave() { if (picked) { panel.hidden = true; pick(null); } }
  /** The range the open chart shows, to outline on the grid. */
  const shown = () => (picked && chartOf(picked) ? chartAreas(chartOf(picked).range) ?? [] : []);
  return { draw, add, leave, shown };
}
