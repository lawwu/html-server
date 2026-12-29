// A sheet's charts: the numbers one shows, read from the worked-out cells, and its drawing.
// The drawing is a tree of [tag, attributes, ...children]. The server writes it out as the SVG
// in a published version (src/sheet-table.js) and the editor makes the same elements, so
// words from a cell are only ever text. Its colours are classes, in sheet-chart.css.
import { chartAreas } from './sheet-book.js';
import { MAX_COLS, MAX_ROWS, display, formulaFormat, isFormula, cellName } from './sheet-formulas.js';

export const CHART_NAMES = { column: 'Column', bar: 'Bar', line: 'Line', area: 'Area', pie: 'Pie', scatter: 'Scatter' };
/** The light and dark hues of sheet-chart.css, for Excel: an order whose neighbours colour-blind readers can tell apart. */
export const CHART_COLORS = [['#257de0', '#338ced'], ['#f47230', '#e76624'], ['#00b894', '#00a888'], ['#f2a600', '#d28e05'], ['#ee7fac', '#e24d8b'], ['#008a17', '#0aac23'], ['#6a4ce2', '#9887ef'], ['#ec4647', '#eb6263']];
const MAX_SERIES = CHART_COLORS.length, MAX_POINTS = 1000;

const isYears = (list) => list.length > 1 && list.every((v, i) => Number.isInteger(v) && v >= 1800 && v <= 2200 && (!i || v > list[i - 1]));

/**
 * What a chart shows: { labels, series: [{ name, values }], x, error, more }. `at` in each, and
 * labelsAt, say which cells ({ sheet, r1, c1, r2, c2 }, by index) they came from, for Excel.
 * The first row is names if it is words over numbers, or dates or years beside a word or a blank; the first column is labels if it isn't
 * numbers to draw (words, dates or years).
 */
export function chartData(book, values, home, chart) {
  const areas = chartAreas(chart.range);
  if (!areas) return { error: 'The cells this chart showed were deleted' };
  const lanes = []; // each a column of cells (a row, for by_row)
  for (const a of areas) {
    const s = a.sheet == null ? home : book.sheets.findIndex((x) => x.name.toLowerCase() === a.sheet.toLowerCase());
    if (s < 0) return { error: `There is no tab named ${a.sheet}` };
    const size = values.size(s), r2 = a.r2 === MAX_ROWS - 1 ? Math.max(a.r1, size.rows - 1) : a.r2, c2 = a.c2 === MAX_COLS - 1 ? Math.max(a.c1, size.cols - 1) : a.c2;
    if (chart.by_row) for (let r = a.r1; r <= r2 && lanes.length < 200; r++) lanes.push({ s, r, c: a.c1, dr: 0, dc: 1, n: c2 - a.c1 + 1 });
    else for (let c = a.c1; c <= c2 && lanes.length < 200; c++) lanes.push({ s, r: a.r1, c, dr: 1, dc: 0, n: r2 - a.r1 + 1 });
  }
  const at = (lane, i) => values.valueAt(lane.s, lane.r + i * lane.dr, lane.c + i * lane.dc);
  const formatAt = (lane, i) => { const name = cellName(lane.r + i * lane.dr, lane.c + i * lane.dc), s = book.sheets[lane.s], f = s.formats.get(name) ?? {}, raw = s.cells.get(name); return f.number || !isFormula(raw) ? f : { ...formulaFormat(raw), ...f }; };
  const text = (lane, i) => display(at(lane, i), formatAt(lane, i));
  const cells = (lane, i, j = i) => ({ sheet: lane.s, r1: lane.r + i * lane.dr, c1: lane.c + i * lane.dc, r2: lane.r + j * lane.dr, c2: lane.c + j * lane.dc });
  const most = Math.max(...lanes.map((l) => l.n)), isDate = (lane, i) => /^date/.test(formatAt(lane, i).number ?? '');
  const heads = lanes.slice(lanes.length > 1 ? 1 : 0).map((l) => at(l, 0));
  const words = heads.some((v) => typeof v === 'string') && heads.every((v) => typeof v === 'string' || v == null);
  // Dates or years across the top, beside a word or a blank, are names too if what is under them isn't more of the same.
  const across = lanes.slice(1), whens = (i) => across.length > 0 && (across.every((l) => typeof at(l, i) === 'number' && isDate(l, i)) || (across.length > 1 && isYears(across.map((l) => at(l, i)))));
  const head = most > 1 && (words || (typeof at(lanes[0], 0) !== 'number' && whens(0) && !whens(1))) ? 1 : 0;
  let n = most - head;
  while (n > 0 && lanes.every((l) => at(l, head + n - 1) == null)) n--;
  if (!n) return { error: 'The cells this chart shows are empty' };
  const total = n;
  n = Math.min(n, MAX_POINTS);
  const each = (fn) => Array.from({ length: n }, (_, i) => fn(i + head));
  const first = each((i) => at(lanes[0], i)).filter((v) => v != null);
  const years = isYears(first);
  const scatter = chart.type === 'scatter', numbers = first.some((v) => typeof v === 'number') && !first.some((v) => typeof v === 'string');
  const labelled = lanes.length > 1 && (scatter ? numbers : !numbers || years || isDate(lanes[0], head));
  const drawn = lanes.slice(labelled ? 1 : 0), number = (v) => (typeof v === 'number' ? v : null);
  const series = drawn.slice(0, MAX_SERIES).map((l, k) => ({ name: head && text(l, 0) ? text(l, 0) : `Series ${k + 1}`, named: !!head, values: each((i) => number(at(l, i))), nameAt: cells(l, 0), at: cells(l, head, head + n - 1) }));
  if (!series.some((s) => s.values.some((v) => v !== null))) return { error: 'There are no numbers in the cells this chart shows' };
  const some = each((i) => i).find((i) => typeof at(drawn[0], i) === 'number') ?? head;
  return {
    labels: labelled ? each((i) => text(lanes[0], i)) : each((i) => String(i - head + 1)), series, format: formatAt(drawn[0], some),
    ...(scatter ? { x: labelled ? each((i) => number(at(lanes[0], i))) : each((i) => i - head + 1), xFormat: labelled ? formatAt(lanes[0], head) : {}, xName: labelled && head ? text(lanes[0], 0) : '' } : {}),
    ...(labelled ? { labelsAt: cells(lanes[0], head, head + n - 1) } : {}),
    more: [drawn.length > MAX_SERIES && `the first ${MAX_SERIES} of ${drawn.length} series`, total > n && `the first ${MAX_POINTS} of ${total} rows`].filter(Boolean).join(' and '),
  };
}

// --- drawing -------------------------------------------------------------------------------------
function ticks(min, max, count) {
  if (min === max) { if (min > 0) min = 0; else if (max < 0) max = 0; else max = 1; }
  const raw = (max - min) / Math.max(1, count), pow = 10 ** Math.floor(Math.log10(raw)), step = [1, 2, 5, 10].map((m) => m * pow).find((s) => s >= raw * 0.999), out = [];
  const from = Math.floor(min / step + 1e-9), to = Math.ceil(max / step - 1e-9);
  for (let i = from; i <= to; i++) out.push(Number((i * step).toPrecision(12)));
  return out;
}
/** An axis's numbers in one style: whole under 10,000, then 20K, 1.5M. */
function tickText(list, format = {}) {
  const top = Math.max(...list.map(Math.abs)), step = Math.abs(list[1] - list[0]);
  if (/^date/.test(format.number ?? '')) return list.map((v) => display(v, format));
  const percent = format.number === 'percent', [by, unit] = percent || top < 10000 ? [1, ''] : top >= 1e9 ? [1e9, 'B'] : top >= 1e6 ? [1e6, 'M'] : [1e3, 'K'];
  const places = Math.min(10, Math.max(0, -Math.floor(Math.log10(step * (percent ? 100 : 1) / by) + 1e-9)));
  return list.map((v) => (v === 0 ? (format.number === 'currency' || percent ? display(0, { ...format, decimals: 0 }) : '0') : `${display(v / by, { ...(percent || format.number === 'currency' ? format : { number: 'number' }), decimals: places })}${unit}`));
}
const wide = (text, px = 6.2) => [...text].reduce((n, ch) => n + (ch.codePointAt(0) > 0x2e80 ? px * 1.8 : px), 0);
const cut = (text, room, px) => { if (wide(text, px) <= room) return text; const list = [...text]; while (list.length && wide(list.join(''), px) + px > room) list.pop(); return list.length ? `${list.join('').trimEnd()}…` : ''; };
const f = (n) => Number(n.toFixed(2));
/** A bar from the baseline to `end`, its far corners rounded; `flat` where another sits on it. */
function barPath(across, thick, start, end, up, flat) {
  const len = Math.abs(end - start), r = flat ? 0 : Math.min(4, thick / 2, len), d = Math.sign(end - start) || 1, p = (a, b) => (up ? `${f(a)} ${f(b)}` : `${f(b)} ${f(a)}`);
  return `M${p(across, start)}L${p(across, end - d * r)}Q${p(across, end)} ${p(across + r, end)}L${p(across + thick - r, end)}Q${p(across + thick, end)} ${p(across + thick, end - d * r)}L${p(across + thick, start)}Z`;
}

/** The chart as an <svg> of this size. `name`: what a screen reader calls it. */
export function chartTree(chart, data, { width: W = chart.width, height: H = chart.height } = {}) {
  const title = chart.title ?? '', kind = `${CHART_NAMES[chart.type]} chart`;
  const svg = (label, ...inside) => ['svg', { class: 'chart-svg', width: W, height: H, viewBox: `0 0 ${W} ${H}`, role: 'img', 'aria-label': label }, title && ['text', { class: 'title', x: 14, y: 24 }, cut(title, W - 28, 7.8)], ...inside];
  if (data.error) return svg(`${title || kind}: ${data.error}`, ['text', { class: 'empty', x: W / 2, y: H / 2, 'text-anchor': 'middle' }, cut(data.error, W - 20, 7)]);
  const { labels, series, format } = data, value = (v) => (v == null ? '–' : display(v, format.number || format.decimals != null ? format : { number: 'number', decimals: Math.min(4, (String(Number(v.toPrecision(12))).split('.')[1] ?? '').length) }));
  const out = [], hits = [];
  let y = title ? 40 : 14, bottom = H - 10;
  if (data.more) { out.push(['text', { x: 14, y: H - 8 }, cut(`Shows ${data.more}`, W - 28)]); bottom -= 16; }
  const pie = chart.type === 'pie', keys = pie ? slices(labels, series[0].values) : series.map((s, i) => ({ name: s.name, cls: `s${i}` }));
  const summary = svg(`${title || kind}: ${title ? `${kind.toLowerCase()} of ` : ''}${series.map((s) => s.name).slice(0, 8).join(', ')}${labels.length ? `, ${labels.length === 1 ? labels[0] : `${labels[0]} to ${labels.at(-1)}`}` : ''}`);
  if (pie) return [...summary, ...drawPie()];
  // The legend, in as many rows as it takes (two at most).
  if (series.length > 1) {
    let x = 14, row = 0;
    for (const k of keys) {
      const name = cut(k.name, 140), w = 16 + wide(name) + 14;
      if (x > 14 && x + w > W - 8) { if (++row > 1) break; x = 14; }
      out.push(['rect', { class: `fill ${k.cls}`, x: f(x), y: y + row * 16 - 1, width: 9, height: 9, rx: 2 }], ['text', { x: f(x + 14), y: y + row * 16 + 7 }, name]);
      x += w;
    }
    y += Math.min(row, 1) * 16 + 20;
  }
  const flat = chart.type === 'bar', scatter = chart.type === 'scatter', stacked = !!chart.stacked && ['column', 'bar', 'area'].includes(chart.type) && series.length > 1, n = labels.length;
  const all = stacked ? labels.flatMap((_, i) => [series.reduce((t, s) => t + Math.max(0, s.values[i] ?? 0), 0), series.reduce((t, s) => t + Math.min(0, s.values[i] ?? 0), 0)]) : series.flatMap((s) => s.values).filter((v) => v !== null);
  // Lengths start at zero; a line's place doesn't have to.
  const zero = chart.type !== 'line' && !scatter, lo = Math.min(...all, ...(zero ? [0] : [])), hi = Math.max(...all, ...(zero ? [0] : []));
  const marks = ticks(lo, hi, flat ? Math.max(2, Math.floor(W / 110)) : Math.max(2, Math.floor((bottom - y) / 45))), said = tickText(marks, format), v0 = marks[0], v1 = marks.at(-1);
  const room = flat ? Math.min(W * 0.35, Math.max(...labels.map((l) => wide(l))) + 10) : Math.max(...said.map((t) => wide(t))) + 10;
  const left = f(10 + room), right = W - (flat ? 28 : 14), foot = scatter && data.xName ? 32 : 18, base = bottom - foot;
  const along = (v) => (flat ? left + ((v - v0) / (v1 - v0)) * (right - left) : base - ((v - v0) / (v1 - v0)) * (base - y)), origin = along(Math.min(v1, Math.max(v0, 0)));
  marks.forEach((v, i) => {
    const p = f(along(v));
    out.push(['line', flat ? { class: 'grid', x1: p, x2: p, y1: y, y2: base } : { class: 'grid', x1: left, x2: right, y1: p, y2: p }]);
    out.push(['text', flat ? { x: p, y: base + 15, 'text-anchor': 'middle' } : { x: left - 6, y: p + 4, 'text-anchor': 'end' }, said[i]]);
  });
  const tip = (head, i) => [head, ...series.map((s) => `${series.length > 1 || s.named ? `${s.name}: ` : ''}${value(s.values[i])}`)].join('\n');

  if (scatter) {
    const xs = data.x.filter((v) => v !== null);
    const xt = ticks(Math.min(...xs), Math.max(...xs), Math.max(2, Math.floor((right - left) / 80))), sayX = tickText(xt, data.xFormat), px = (v) => left + ((v - xt[0]) / (xt.at(-1) - xt[0])) * (right - left);
    xt.forEach((v, i) => out.push(['text', { x: f(px(v)), y: base + 15, 'text-anchor': i === xt.length - 1 ? 'end' : 'middle' }, sayX[i]]));
    if (data.xName) out.push(['text', { x: (left + right) / 2, y: base + 30, 'text-anchor': 'middle' }, cut(data.xName, right - left)]);
    series.forEach((s, k) => s.values.forEach((v, i) => {
      if (v === null || data.x[i] === null) return;
      const at = { cx: f(px(data.x[i])), cy: f(along(v)) };
      out.push(['circle', { class: `dot s${k}`, ...at, r: 5 }]);
      hits.push(['circle', { class: 'hit', ...at, r: 11, 'data-tip': `${data.xName || 'x'}: ${display(data.x[i], data.xFormat)}\n${s.name}: ${value(v)}` }]);
    }));
    return [...summary, ...out, ['line', { class: 'axis', x1: left, x2: right, y1: base, y2: base }], ...hits];
  }

  const span = flat ? base - y : right - left, slot = span / n, start = flat ? y : left, mid = (i) => start + slot * (i + 0.5);
  if (chart.type === 'line' || chart.type === 'area') {
    const under = labels.map(() => 0);
    series.forEach((s, k) => {
      const top = s.values.map((v, i) => (stacked ? (under[i] += v ?? 0) : v)), runs = [];
      top.forEach((v, i) => { if (v === null) return; if (i && top[i - 1] !== null && runs.length) runs.at(-1).push(i); else runs.push([i]); });
      for (const run of runs) {
        const line = run.map((i) => `${f(mid(i))} ${f(along(top[i]))}`).join('L');
        if (chart.type === 'area') out.push(['path', { class: `wash s${k}${stacked ? ' solid' : ''}`, d: `M${line}${stacked ? `L${[...run].reverse().map((i) => `${f(mid(i))} ${f(along(top[i] - (s.values[i] ?? 0)))}`).join('L')}` : `L${f(mid(run.at(-1)))} ${f(origin)}L${f(mid(run[0]))} ${f(origin)}`}Z` }]);
        if (!stacked) out.push(['path', { class: `line s${k}`, d: `M${line}` }]);
        if (!stacked && (run.length === 1 || n <= 12)) for (const i of run) out.push(['circle', { class: `dot s${k}`, cx: f(mid(i)), cy: f(along(top[i])), r: 4 }]);
      }
    });
  } else {
    const lanes = stacked ? 1 : series.length, gap = slot / lanes > 6 ? 2 : 0, thick = Math.max(0.5, Math.min(24, (slot * 0.76 - gap * (lanes - 1)) / lanes)), group = thick * lanes + gap * (lanes - 1);
    for (let i = 0; i < n; i++) {
      let up = 0, down = 0;
      const ends = stacked && ['max', 'min'].map((m) => series.reduce((at, s, k) => ((m === 'max' ? s.values[i] > 0 : s.values[i] < 0) ? k : at), -1));
      series.forEach((s, k) => {
        const v = s.values[i];
        if (!v) return;
        const from = !stacked ? Math.min(v1, Math.max(v0, 0)) : v > 0 ? up : down, a = along(from), b = along(from + v), d = Math.sign(b - a);
        if (stacked) { if (v > 0) up += v; else down += v; }
        const inner = stacked && k !== ends[v > 0 ? 0 : 1], trim = inner && Math.abs(b - a) > 4 ? 2 * d : 0;
        out.push(['path', { class: `fill s${k}`, d: barPath(mid(i) - group / 2 + (stacked ? 0 : k * (thick + gap)), thick, a, b - trim, !flat, inner) }]);
      });
    }
  }
  if (flat) {
    const every = Math.ceil(14 / slot);
    labels.forEach((l, i) => { if (i % every === 0) out.push(['text', { x: left - 6, y: f(mid(i) + 4), 'text-anchor': 'end' }, cut(l, room - 4)]); });
    out.push(['line', { class: 'axis', x1: f(origin), x2: f(origin), y1: y, y2: base }]);
  } else {
    const widest = Math.max(...labels.map((l) => wide(l))), every = Math.max(1, Math.ceil(Math.min(widest + 10, 90) / slot));
    labels.forEach((l, i) => { if (i % every === 0) out.push(['text', { x: f(mid(i)), y: base + 15, 'text-anchor': 'middle' }, cut(l, slot * every - 4)]); });
    out.push(['line', { class: 'axis', x1: left, x2: right, y1: f(origin), y2: f(origin) }]);
  }
  labels.forEach((l, i) => hits.push(['rect', { class: 'hit', ...(flat ? { x: left, y: f(y + slot * i), width: f(right - left), height: f(slot) } : { x: f(left + slot * i), y, width: f(slot), height: f(base - y) }), 'data-tip': tip(l, i) }]));
  return [...summary, ...out, ...hits];

  function drawPie() {
    const sum = keys.reduce((t, k) => t + k.value, 0);
    if (!sum) return [['text', { class: 'empty', x: W / 2, y: H / 2, 'text-anchor': 'middle' }, 'A pie needs numbers above zero']];
    const side = W > H * 1.15, listH = side ? 0 : keys.length * 17 + 6, r = Math.max(20, Math.min((bottom - y - listH) / 2, (side ? W * 0.5 : W) / 2 - 14)), cx = side ? 14 + r : W / 2, cy = y + r;
    let a = 0;
    keys.forEach((k) => {
      const part = k.value / sum, b = a + part * 2 * Math.PI, at = (t) => `${f(cx + r * Math.sin(t))} ${f(cy - r * Math.cos(t))}`;
      const d = part > 0.9999 ? `M${at(0)}A${f(r)} ${f(r)} 0 1 1 ${at(Math.PI)}A${f(r)} ${f(r)} 0 1 1 ${at(0)}Z` : `M${f(cx)} ${f(cy)}L${at(a)}A${f(r)} ${f(r)} 0 ${part > 0.5 ? 1 : 0} 1 ${at(b)}Z`;
      out.push(['path', { class: `slice ${k.cls}`, d }]);
      hits.push(['path', { class: 'hit', d, 'data-tip': `${k.name}\n${value(k.value)} · ${percent(part)}` }]);
      a = b;
    });
    const x = side ? cx + r + 22 : 14, top = side ? Math.max(y, cy - keys.length * 8.5) : cy + r + 10;
    keys.forEach((k, i) => {
      const yy = f(top + i * 17), share = percent(k.value / sum);
      if (yy + 10 > bottom + 6) return;
      out.push(['rect', { class: `fill ${k.cls}`, x: f(x), y: yy, width: 9, height: 9, rx: 2 }], ['text', { x: f(x + 14), y: yy + 8 }, `${cut(k.name, W - x - 14 - wide(share) - 16)}  ${share}`]);
    });
    return [...out, ...hits];
  }
}
const percent = (n) => `${Number((n * 100).toFixed(n < 0.1 ? 1 : 0))}%`;
/** A pie's slices: at most eight, the smallest together as "Other". */
function slices(labels, values) {
  const all = labels.map((name, i) => ({ name, value: Math.max(0, values[i] ?? 0) })).filter((k) => k.value > 0);
  if (all.length <= MAX_SERIES) return all.map((k, i) => ({ ...k, cls: `s${i}` }));
  const kept = new Set([...all].sort((a, b) => b.value - a.value).slice(0, MAX_SERIES - 1)), rest = all.filter((k) => !kept.has(k));
  return [...all.filter((k) => kept.has(k)).map((k, i) => ({ ...k, cls: `s${i}` })), { name: `Other (${rest.length})`, value: rest.reduce((t, k) => t + k.value, 0), cls: 'other' }];
}

const escape = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
/** The drawing as markup, everything in it escaped. */
export const chartSvg = ([tag, attrs, ...inside]) => `<${tag}${Object.entries(attrs).map(([k, v]) => ` ${k}="${escape(v)}"`).join('')}>${inside.filter(Boolean).map((x) => (Array.isArray(x) ? chartSvg(x) : escape(x))).join('')}</${tag}>`;
/** The drawing as elements of this page. */
export function chartElement([tag, attrs, ...inside]) {
  const node = document.createElementNS('http://www.w3.org/2000/svg', tag);
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
  node.append(...inside.filter(Boolean).map((x) => (Array.isArray(x) ? chartElement(x) : x)));
  return node;
}
