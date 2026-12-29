// A workbook to and from an Excel file (.xlsx), in the browser and on the server alike: a zip
// of XML parts (ECMA-376), read and written here directly. Values, formulas, formats, column
// widths, frozen rows and charts go both ways. What a sheet has no place for is left out when
// reading, and named in `notes` so the person knows.
import { CHART_SIZE, MAX_CHARTS, MAX_FROZEN, MAX_SHEETS, MAX_TEXT, apply } from './sheet-book.js';
import { CHART_COLORS, chartData } from './sheet-chart.js';
import {
  CellError, MAX_COLS, MAX_ROWS, SYMBOLS, calculate, cellName, colName, formulaFormat, isFormula, mapFunctions, moveFormula, parseCell, parseRange, quoteSheet, rangeName,
} from './sheet-formulas.js';

export const XLSX_TYPE = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
/** The largest file read, and the most its parts may unpack to. */
export const MAX_XLSX_BYTES = 20 * 1024 * 1024;
const MAX_UNPACKED = 150 * 1024 * 1024, WIDTH = 104, ROW = 25, EMU = 9525;
export class XlsxError extends Error {}
const bad = (message) => { throw new XlsxError(message); };

// --- zip -------------------------------------------------------------------------------------------
const CRC = new Uint32Array(256).map((_, n) => { for (let k = 0; k < 8; k++) n = n & 1 ? 0xedb88320 ^ (n >>> 1) : n >>> 1; return n; });
const crc32 = (bytes) => { let c = 0xffffffff; for (const b of bytes) c = CRC[(c ^ b) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
const through = (bytes, stream) => new Blob([bytes]).stream().pipeThrough(stream);
async function inflate(bytes, budget) {
  const parts = [];
  let n = 0;
  const reader = through(bytes, new DecompressionStream('deflate-raw')).getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    n += value.length;
    if (n > budget.left) { reader.cancel().catch(() => {}); bad('This file unpacks to more than a sheet can hold'); }
    parts.push(value);
  }
  budget.left -= n;
  return new Uint8Array(await new Blob(parts).arrayBuffer());
}
/** The parts of a zip, unpacked when asked for: async (path) => text or null. */
function unzip(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength), broken = () => bad('This isn’t an Excel file that can be read: it is damaged or cut short');
  let end = bytes.length - 22;
  while (end >= 0 && view.getUint32(end, true) !== 0x06054b50) if (end-- < bytes.length - 66000) break;
  if (end < 0 || view.getUint32(end, true) !== 0x06054b50) broken();
  const files = new Map(), budget = { left: MAX_UNPACKED };
  let at = view.getUint32(end + 16, true);
  for (let i = view.getUint16(end + 10, true); i > 0; i--) {
    if (at + 46 > bytes.length || view.getUint32(at, true) !== 0x02014b50) broken();
    const name = view.getUint16(at + 28, true);
    files.set(new TextDecoder().decode(bytes.subarray(at + 46, at + 46 + name)).replace(/^\//, '').toLowerCase(), { method: view.getUint16(at + 10, true), size: view.getUint32(at + 20, true), at: view.getUint32(at + 42, true) });
    at += 46 + name + view.getUint16(at + 30, true) + view.getUint16(at + 32, true);
  }
  return async (path) => {
    const f = files.get(path.toLowerCase());
    if (!f) return null;
    if (f.at + 30 > bytes.length) broken();
    const from = f.at + 30 + view.getUint16(f.at + 26, true) + view.getUint16(f.at + 28, true), data = bytes.subarray(from, from + f.size);
    let out = data;
    if (f.method === 8) { try { out = await inflate(data, budget); } catch (e) { if (e instanceof XlsxError) throw e; broken(); } } else if (f.method !== 0) broken();
    else if ((budget.left -= data.length) < 0) broken();
    return new TextDecoder().decode(out);
  };
}
/** A zip of [path, text], with a fixed date so the same book makes the same file. */
async function zip(entries) {
  const files = [], directory = [];
  let offset = 0, listed = 0;
  for (const [path, text] of entries) {
    const name = new TextEncoder().encode(path), data = new TextEncoder().encode(text), packed = new Uint8Array(await new Response(through(data, new CompressionStream('deflate-raw'))).arrayBuffer());
    const head = new DataView(new ArrayBuffer(30)), entry = new DataView(new ArrayBuffer(46));
    head.setUint32(0, 0x04034b50, true); entry.setUint32(0, 0x02014b50, true); entry.setUint16(4, 20, true);
    for (const [v, o] of [[head, 4], [entry, 6]]) {
      v.setUint16(o, 20, true); v.setUint16(o + 2, 0x0800, true); v.setUint16(o + 4, 8, true); v.setUint16(o + 8, 0x21, true); // UTF-8 names, deflate, 1980-01-01
      v.setUint32(o + 10, crc32(data), true); v.setUint32(o + 14, packed.length, true); v.setUint32(o + 18, data.length, true); v.setUint16(o + 22, name.length, true);
    }
    entry.setUint32(42, offset, true);
    files.push(head.buffer, name, packed); directory.push(entry.buffer, name);
    offset += 30 + name.length + packed.length; listed += 46 + name.length;
  }
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true); end.setUint16(8, entries.length, true); end.setUint16(10, entries.length, true); end.setUint32(12, listed, true); end.setUint32(16, offset, true);
  return new Uint8Array(await new Blob([...files, ...directory, end.buffer]).arrayBuffer());
}

// --- XML -------------------------------------------------------------------------------------------
const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const decode = (s) => (s.includes('&') ? s.replace(/&(?:#x([\da-f]+)|#(\d+)|(\w+));/gi, (all, hex, dec, name) => { const n = hex ? parseInt(hex, 16) : dec ? Number(dec) : null; return n != null ? (n <= 0x10ffff ? String.fromCodePoint(n) : '') : ENTITIES[name] ?? all; }) : s);
/** XML as { name, attrs, kids, text }, names without their prefix. Declares and fetches nothing: a DTD is skipped. */
function parseXml(source) {
  const root = { name: '', attrs: {}, kids: [], text: '' }, stack = [root], re = /<!--[\s\S]*?-->|<!\[CDATA\[([\s\S]*?)\]\]>|<[?!][^>]*>|<(\/?)([^\s/>]+)((?:[^>"']|"[^"]*"|'[^']*')*?)(\/?)>|([^<]+)/g;
  for (let m; (m = re.exec(source));) {
    const top = stack.at(-1);
    if (m[1] !== undefined) top.text += m[1];
    else if (m[6] !== undefined) top.text += decode(m[6]);
    else if (m[2]) { if (stack.length > 1) stack.pop(); } else if (m[3]) {
      const node = { name: m[3].slice(m[3].indexOf(':') + 1), attrs: {}, kids: [], text: '' };
      if (m[4]) for (const [, k, a, b] of m[4].matchAll(/([^\s=]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) node.attrs[k] = decode(a ?? b);
      top.kids.push(node);
      if (!m[5]) { if (stack.length > 200) bad('This file is nested too deeply to read'); stack.push(node); }
    }
  }
  return root.kids[0] ?? root;
}
const kid = (node, ...path) => path.reduce((n, name) => n?.kids.find((k) => k.name === name), node);
const kidsOf = (node, name) => node?.kids.filter((k) => k.name === name) ?? [];
function* walk(node) { for (const k of node?.kids ?? []) { yield k; yield* walk(k); } }
const find = (node, name) => { for (const n of walk(node)) if (n.name === name) return n; return undefined; };
const on = (node) => !!node && !['0', 'false', 'none'].includes(node.attrs.val);
const relId = (node) => Object.entries(node?.attrs ?? {}).find(([k]) => /(^|:)(id|embed)$/.test(k) && k.includes(':'))?.[1];
const joined = (from, to) => (to[0] === '/' ? to.slice(1) : `${from.slice(0, from.lastIndexOf('/') + 1)}${to}`).split('/').reduce((out, p) => { if (p === '..') out.pop(); else if (p !== '.') out.push(p); return out; }, []).join('/');

// --- reading ---------------------------------------------------------------------------------------
const BUILTIN = { 1: '0', 2: '0.00', 3: '#,##0', 4: '#,##0.00', 5: '$#,##0', 6: '$#,##0', 7: '$#,##0.00', 8: '$#,##0.00', 9: '0%', 10: '0.00%', 11: '0.00E+00', 14: 'm/d/yy', 15: 'd-mmm-yy', 16: 'd-mmm', 17: 'mmm-yy', 18: 'h:mm', 19: 'h:mm:ss', 20: 'h:mm', 21: 'h:mm:ss', 22: 'm/d/yy h:mm', 37: '#,##0', 38: '#,##0', 39: '#,##0.00', 40: '#,##0.00', 42: '$#,##0', 44: '$#,##0.00', 41: '#,##0', 43: '#,##0.00', 45: 'mm:ss', 46: 'h:mm:ss', 47: 'mm:ss', 49: '@' };
const SIGNS = Object.entries({ ...SYMBOLS, CAD: 'CA$', AUD: 'A$', CHF: 'CHF' }).map(([k, v]) => [k, v.trim()]).sort((a, b) => b[1].length - a[1].length);
/** Excel's number format as the nearest of a sheet's. */
function numberFormat(code) {
  if (!code || /^general$/i.test(code)) return {};
  const first = code.split(';')[0], signs = first.replace(/\[\$([^\]-]*)[^\]]*\]/g, '$1').replace(/"([^"]*)"/g, '$1').replace(/\\(.)/g, '$1').replace(/_.|\*./g, '');
  const plain = first.replace(/\[[^\]]*\]|"[^"]*"|\\.|_.|\*./g, ''), places = /[0#?](?:\.([0#?]+))?[^.]*$/.exec(plain)?.[1]?.length ?? 0, decimals = Math.min(10, places);
  if (plain.trim() === '@') return { number: 'text' };
  if (/[ymdhs]/i.test(plain) && !/[0#]/.test(plain.replace(/s\.0+/i, ''))) return { number: /[hs]/i.test(plain) ? 'datetime' : 'date' };
  if (plain.includes('%')) return { number: 'percent', decimals };
  const currency = SIGNS.find(([, sign]) => signs.includes(sign))?.[0];
  if (currency) return { number: 'currency', currency, decimals };
  if (/e[+-]/i.test(plain) || plain.includes('/')) return {};
  if (plain.includes(',')) return { number: 'number', decimals };
  return /0/.test(plain) ? { decimals } : {};
}
const hex2 = (n) => Math.round(Math.max(0, Math.min(255, n))).toString(16).padStart(2, '0');
function tinted(hex, tint) {
  if (!tint) return hex;
  return `#${[1, 3, 5].map((i) => { const v = parseInt(hex.slice(i, i + 2), 16); return hex2(tint < 0 ? v * (1 + tint) : v + (255 - v) * tint); }).join('')}`;
}
const INDEXED = ['000000', 'ffffff', 'ff0000', '00ff00', '0000ff', 'ffff00', 'ff00ff', '00ffff'];
function colorOf(node, theme) {
  if (!node) return null;
  const { rgb, theme: t, tint, indexed } = node.attrs;
  const hex = /^[\da-f]{6,8}$/i.test(rgb ?? '') ? `#${rgb.slice(-6).toLowerCase()}` : t != null ? theme[t] : indexed != null && INDEXED[indexed % 64 < 8 ? indexed : indexed - 8] ? `#${INDEXED[indexed < 8 ? indexed : indexed - 8]}` : null;
  return hex && tinted(hex, Number(tint) || 0);
}
function readTheme(xml) {
  const scheme = xml && find(parseXml(xml), 'clrScheme'), of = (name) => { const c = kid(scheme, name)?.kids[0]; const v = c?.attrs.lastClr ?? c?.attrs.val; return /^[\da-f]{6}$/i.test(v ?? '') ? `#${v.toLowerCase()}` : null; };
  return ['lt1', 'dk1', 'lt2', 'dk2', 'accent1', 'accent2', 'accent3', 'accent4', 'accent5', 'accent6', 'hlink', 'folHlink'].map((n) => (scheme ? of(n) : null));
}
function readStyles(xml, theme) {
  const root = xml ? parseXml(xml) : null, codes = new Map(kidsOf(kid(root, 'numFmts'), 'numFmt').map((n) => [n.attrs.numFmtId, n.attrs.formatCode]));
  const fonts = kidsOf(kid(root, 'fonts'), 'font').map((n) => {
    const color = colorOf(kid(n, 'color'), theme);
    return { ...(on(kid(n, 'b')) ? { bold: true } : {}), ...(on(kid(n, 'i')) ? { italic: true } : {}), ...(on(kid(n, 'u')) ? { underline: true } : {}), ...(on(kid(n, 'strike')) ? { strike: true } : {}), ...(color && color !== '#000000' ? { color } : {}) };
  });
  const fills = kidsOf(kid(root, 'fills'), 'fill').map((n) => { const p = kid(n, 'patternFill'), color = p?.attrs.patternType === 'solid' && colorOf(kid(p, 'fgColor'), theme); return color ? { fill: color } : {}; });
  return kidsOf(kid(root, 'cellXfs'), 'xf').map((n) => {
    const { numFmtId, fontId, fillId } = n.attrs, align = kid(n, 'alignment')?.attrs.horizontal;
    const f = { ...numberFormat(codes.get(numFmtId) ?? BUILTIN[numFmtId]), ...fonts[fontId], ...fills[fillId], ...(['left', 'center', 'right'].includes(align) ? { align } : {}) };
    return Object.keys(f).length ? f : null;
  });
}
const richText = (node) => (node ? node.kids.map((k) => (k.name === 't' ? k.text : k.name === 'r' ? kid(k, 't')?.text ?? '' : '')).join('') : '').replace(/_x([\da-f]{4})_/gi, (_, h) => String.fromCharCode(parseInt(h, 16))).replace(/\r\n?/g, '\n');
/** Text as a cell keeps it: one that would read as a formula, or that starts with ', gets a '. */
const asText = (t) => { const s = t.length > MAX_TEXT ? t.slice(0, MAX_TEXT) : t; return /^['=]/.test(s) && s.length > 1 ? `'${s}` : s; };

/** An .xlsx as { sheets, notes }: tabs as a page's content has them, and what was left out. */
export async function readXlsx(input) {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input), notes = [], count = {};
  if (bytes.length > MAX_XLSX_BYTES) bad(`Import a file of at most ${MAX_XLSX_BYTES / 1024 / 1024} MB`);
  if (bytes[0] === 0xd0 && bytes[1] === 0xcf) bad('This is an older .xls file, or one with a password. Save it as .xlsx without a password, then import that');
  if (bytes[0] !== 0x50 || bytes[1] !== 0x4b) bad('This isn’t an Excel .xlsx file');
  const part = unzip(bytes), xml = async (path) => { const text = await part(path); return text == null ? null : parseXml(text); };
  const rels = async (path) => { const slash = path.lastIndexOf('/'), r = await xml(`${path.slice(0, slash + 1)}_rels/${path.slice(slash + 1)}.rels`); return kidsOf(r, 'Relationship').filter((n) => n.attrs.TargetMode !== 'External').map((n) => ({ id: n.attrs.Id, type: n.attrs.Type?.split('/').at(-1), path: joined(path, n.attrs.Target ?? '') })); };
  const main = (await rels('/')).find((r) => r.type === 'officeDocument')?.path ?? 'xl/workbook.xml', book = await xml(main);
  if (!book || !kid(book, 'sheets')) bad('This zip file holds no Excel workbook');
  const parts = await rels(main), of = (type) => parts.find((r) => r.type === type)?.path;
  const theme = readTheme(of('theme') && await part(of('theme'))), styles = readStyles(of('styles') && await part(of('styles')), theme);
  const strings = kidsOf(of('sharedStrings') && await xml(of('sharedStrings')), 'si').map(richText);
  const late = on({ attrs: { val: kid(book, 'workbookPr')?.attrs.date1904 ?? '0' } }) ? 1462 : 0; // Excel for Mac once counted days from 1904
  const listed = kidsOf(kid(book, 'sheets'), 'sheet').map((n) => ({ name: n.attrs.name ?? '', path: parts.find((r) => r.id === relId(n)) })).filter((s) => s.path?.type === 'worksheet');
  if (!listed.length) bad('This workbook has no sheets of cells');
  if (listed.length > MAX_SHEETS) bad(`A sheet has at most ${MAX_SHEETS} tabs; this file has ${listed.length}`);
  const note = (key, n = 1) => { count[key] = (count[key] ?? 0) + n; };
  const sheets = [], caches = [];
  for (const { name, path: { path } } of listed) {
    const root = await xml(path), cells = {}, formats = {}, widths = {}, cache = new Map(), shared = new Map(), last = { r: -1, c: -1 };
    let r = -1;
    for (const row of kidsOf(kid(root, 'sheetData'), 'row')) {
      r = row.attrs.r ? Number(row.attrs.r) - 1 : r + 1;
      let c = -1;
      for (const cell of kidsOf(row, 'c')) {
        const at = cell.attrs.r && /^([A-Z]+)(\d+)$/.exec(cell.attrs.r);
        c = at ? [...at[1]].reduce((n, ch) => n * 26 + ch.charCodeAt(0) - 64, 0) - 1 : c + 1;
        const v = kid(cell, 'v')?.text, type = cell.attrs.t, fnode = kid(cell, 'f');
        if (r >= MAX_ROWS || c >= MAX_COLS) { if (v != null) note('outside'); continue; }
        const key = cellName(r, c), format = styles[cell.attrs.s] ?? null;
        let value = null;
        if (type === 's') value = asText(strings[v] ?? '');
        else if (type === 'inlineStr') value = asText(richText(kid(cell, 'is')));
        else if (type === 'b') value = v === '1';
        else if (type === 'e') value = v ? asText(v) : null;
        else if (type === 'str') value = asText((v ?? '').replace(/\r\n?/g, '\n'));
        else if (type === 'd') { const t = Date.parse(v); value = Number.isNaN(t) ? asText(v ?? '') : t / 864e5 + 25569; }
        else if (v != null && v !== '' && Number.isFinite(Number(v))) value = Number(v) + (/^date/.test(format?.number ?? '') ? late : 0);
        if (value === '') value = null;
        if (fnode && fnode.attrs.t !== 'dataTable') {
          let formula = fnode.text.trim() && `=${fnode.text.trim().replace(/_xlfn\.|_xlws\./g, '').replace(/(^|[^\w.])STDEV\.S\(/g, '$1STDEV(').replace(/(^|[^\w.])STDEV\.P\(/g, '$1STDEVP(').replace(/(^|[^\w.])VAR\.S\(/g, '$1VAR(').replace(/(^|[^\w.])VAR\.P\(/g, '$1VARP(').replace(/(^|[^\w.])(MODE\.SNGL|RANK\.EQ|PERCENTILE\.INC|QUARTILE\.INC)\(/g, (_, b, n) => `${b}${n.split('.')[0]}(`)}`;
          if (fnode.attrs.t === 'shared') { if (formula) shared.set(fnode.attrs.si, { formula, r, c }); else { const s = shared.get(fnode.attrs.si); formula = s && moveFormula(s.formula, r - s.r, c - s.c); } }
          if (formula && formula.length <= MAX_TEXT) { cache.set(key, { value, error: type === 'e' }); value = formula; }
        }
        if (value !== null) cells[key] = value;
        if (value !== null) { last.r = Math.max(last.r, r); last.c = Math.max(last.c, c); }
        if (format) formats[key] = format;
      }
    }
    // Files often style far past their cells: only a fill shows there.
    for (const k of Object.keys(formats)) if (!formats[k].fill && !(k in cells)) { const p = parseCell(k); if (p.r > last.r || p.c > last.c) delete formats[k]; }
    for (const n of kidsOf(kid(root, 'cols'), 'col')) if (n.attrs.width && n.attrs.customWidth !== '0') for (let c = Number(n.attrs.min) - 1; c < Math.min(MAX_COLS, Number(n.attrs.max), Number(n.attrs.min) + 200); c++) widths[colName(c)] = Math.max(24, Math.min(1000, Math.round(Number(n.attrs.width) * 7 + 5)));
    const pane = find(kid(root, 'sheetViews'), 'pane'), split = pane && /^frozen/.test(pane.attrs.state ?? '') ? pane.attrs : {};
    const frozen = { rows: Math.min(MAX_FROZEN, Math.round(Number(split.ySplit) || 0)), cols: Math.min(MAX_FROZEN, Math.round(Number(split.xSplit) || 0)) };
    for (const [tag, key] of [['mergeCells', 'merged'], ['conditionalFormatting', 'conditional'], ['dataValidations', 'dropdowns'], ['autoFilter', 'filters']]) if (kid(root, tag)) note(key);
    const links = await rels(path);
    if (links.some((l) => /comments$/i.test(l.type))) note('comments');
    const charts = [];
    for (const l of links.filter((x) => x.type === 'drawing')) await readDrawing(l.path, charts, name, (c) => widths[colName(c)] ?? WIDTH);
    sheets.push({ name: tabName(name, sheets), cells, ...(Object.keys(formats).length ? { formats } : {}), ...(Object.keys(widths).length ? { widths } : {}), ...(frozen.rows || frozen.cols ? { frozen } : {}), ...(charts.length ? { charts } : {}) });
    caches.push(cache);
  }

  async function readDrawing(path, charts, home, widthOf) {
    const root = await xml(path), links = await rels(path);
    for (const a of root?.kids ?? []) {
      const ref = find(a, 'chart'), link = ref && links.find((l) => l.id === relId(ref));
      if (!link) { if (find(a, 'pic') || find(a, 'sp')) note('pictures'); if (ref) note('charts'); continue; }
      const chart = charts.length < MAX_CHARTS ? readChart(await xml(link.path), home) : null;
      if (!chart) { note('charts'); continue; }
      const place = (n) => (n ? { r: Number(kid(n, 'row')?.text) || 0, c: Number(kid(n, 'col')?.text) || 0, x: (Number(kid(n, 'colOff')?.text) || 0) / EMU, y: (Number(kid(n, 'rowOff')?.text) || 0) / EMU } : null);
      const from = place(kid(a, 'from')) ?? { r: 0, c: 0, x: 0, y: 0 }, to = place(kid(a, 'to')), ext = kid(a, 'ext')?.attrs;
      let { width, height } = CHART_SIZE;
      if (ext) { width = Number(ext.cx) / EMU; height = Number(ext.cy) / EMU; } else if (to) { width = to.x - from.x; for (let c = from.c; c < to.c && c < MAX_COLS; c++) width += widthOf(c); height = (to.r - from.r) * ROW; }
      const within = (n, least, most, other) => (Number.isFinite(n) ? Math.round(Math.max(least, Math.min(most, n))) : other);
      charts.push({ ...chart, at: cellName(Math.min(MAX_ROWS - 1, from.r), Math.min(MAX_COLS - 1, from.c)), width: within(width, 160, 2000, CHART_SIZE.width), height: within(height, 120, 1500, CHART_SIZE.height) });
    }
  }

  // Formulas a sheet can't work out keep the value Excel gave.
  const values = calculate(sheets.map((s) => ({ name: s.name, cells: new Map(Object.entries(s.cells)) })));
  caches.forEach((cache, i) => { for (const [k, was] of cache) { const v = values.value(i, k); if (v instanceof CellError && !was.error && was.value !== null) { sheets[i].cells[k] = was.value; note('formulas'); } } });
  const s = (n, one, many = `${one}s`) => `${n.toLocaleString('en')} ${n === 1 ? one : many}`;
  if (count.formulas) notes.push(`${s(count.formulas, 'formula uses', 'formulas use')} something sheets don’t have: the value stays, the formula goes`);
  if (count.outside) notes.push(`${s(count.outside, 'cell')} past row ${MAX_ROWS.toLocaleString('en')} or column ZZ left out`);
  if (count.merged) notes.push('merged cells are split, with the text in the first');
  if (count.charts) notes.push(`${s(count.charts, 'chart')} that can’t be read left out`);
  const lost = [['conditional', 'conditional formatting'], ['dropdowns', 'dropdowns'], ['filters', 'filters'], ['comments', 'comments on cells'], ['pictures', 'pictures and shapes']].filter(([k]) => count[k]).map(([, v]) => v);
  if (lost.length) notes.push(`${lost.length > 1 ? `${lost.slice(0, -1).join(', ')} and ${lost.at(-1)}` : lost[0]} left out`);
  return { sheets, notes };
}
function tabName(name, sheets) {
  const from = name.replace(/[!\x00-\x1f]/g, ' ').replace(/^'+|'+$/g, '').trim().slice(0, 55) || 'Sheet', taken = (n) => sheets.some((s) => s.name.toLowerCase() === n.toLowerCase());
  let out = from;
  for (let n = 2; taken(out); n++) out = `${from} ${n}`;
  return out;
}
const TYPES = { barChart: 'column', bar3DChart: 'column', lineChart: 'line', line3DChart: 'line', areaChart: 'area', area3DChart: 'area', pieChart: 'pie', pie3DChart: 'pie', doughnutChart: 'pie', scatterChart: 'scatter' };
/** Excel's chart as a sheet's, if its series are cells in a layout one range can say. */
function readChart(root, home) {
  const chart = kid(root, 'chart'), plot = kid(chart, 'plotArea')?.kids.filter((k) => TYPES[k.name]) ?? [];
  if (!plot.length) return null;
  const type = plot[0].name.startsWith('bar') && kid(plot[0], 'barDir')?.attrs.val === 'bar' ? 'bar' : TYPES[plot[0].name], grouping = kid(plot[0], 'grouping')?.attrs.val ?? '';
  const ref = (node) => {
    const text = node && find(node, 'f')?.text.trim().replace(/\$/g, ''), bang = text?.lastIndexOf('!') ?? -1, box = text && parseRange(text.slice(bang + 1));
    return box ? { ...box, sheet: bang < 0 ? null : text.slice(0, bang).replace(/^'|'$/g, '').replace(/''/g, "'") } : null;
  };
  const series = plot.flatMap((p) => kidsOf(p, 'ser')).map((n) => ({ name: ref(kid(n, 'tx')), label: ref(kid(n, 'cat') ?? kid(n, 'xVal')), value: ref(kid(n, 'val') ?? kid(n, 'yVal')) }));
  if (!series.length || series.some((s) => !s.value)) return null;
  const one = series[0].value, byRow = one.r1 === one.r2 && one.c1 !== one.c2, head = series.every((s) => s.name && (byRow ? s.name.c1 === s.value.c1 - 1 && s.name.r1 === s.value.r1 : s.name.r1 === s.value.r1 - 1 && s.name.c1 === s.value.c1));
  const lanes = [];
  for (const box of [series[0].label, ...series.map((s) => s.value)]) {
    if (!box) continue;
    const lane = head ? (byRow ? { ...box, c1: Math.max(0, box.c1 - 1) } : { ...box, r1: Math.max(0, box.r1 - 1) }) : box, last = lanes.at(-1);
    if (last && last.sheet === lane.sheet && (byRow ? last.c1 === lane.c1 && last.c2 === lane.c2 && last.r2 === lane.r1 - 1 : last.r1 === lane.r1 && last.r2 === lane.r2 && last.c2 === lane.c1 - 1)) { if (byRow) last.r2 = lane.r2; else last.c2 = lane.c2; } else lanes.push({ ...lane });
  }
  if (lanes.length > 20) return null;
  const title = [...walk(kid(chart, 'title'))].filter((n) => n.name === 't' || n.name === 'v').map((n) => n.text).join('').trim().slice(0, 200);
  return { type, range: lanes.map((l) => `${l.sheet == null || l.sheet === home ? '' : `${quoteSheet(l.sheet)}!`}${rangeName(l)}`).join(','), ...(title ? { title } : {}), ...(/stacked/i.test(grouping) ? { stacked: true } : {}), ...(byRow ? { by_row: true } : {}) };
}

// --- writing ---------------------------------------------------------------------------------------
const NEWER = new Set(['CONCAT', 'DAYS', 'IFNA', 'IFS', 'ISOWEEKNUM', 'MAXIFS', 'MINIFS', 'SWITCH', 'TEXTJOIN', 'UNIQUE', 'XLOOKUP', 'XOR']), NEWEST = new Set(['FILTER', 'SORT']);
const HEAD = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n', MAIN = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main', REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships', DRAW = 'http://schemas.openxmlformats.org/drawingml/2006';
// XML 1.0 has no way to write most control characters, nor half a surrogate pair.
const esc = (s) => String(s).toWellFormed().replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/g, '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]).replace(/\r/g, '&#13;');
const relations = (list) => `${HEAD}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${list.map(([type, target], i) => `<Relationship Id="rId${i + 1}" Type="${REL}/${type}" Target="${target}"/>`).join('')}</Relationships>`;
const EXCEL_ERRORS = new Set(['#DIV/0!', '#N/A', '#NAME?', '#NULL!', '#NUM!', '#REF!', '#VALUE!']);

function formatCode(f) {
  const dot = (n) => (n ? `.${'0'.repeat(n)}` : '');
  switch (f.number) {
    case 'number': return `#,##0${dot(f.decimals ?? 2)}`;
    case 'currency': { const c = f.currency ?? 'USD', n = `#,##0${dot(f.decimals ?? (c === 'JPY' || c === 'KRW' ? 0 : 2))}`, sign = `"${SYMBOLS[c]}"`; return `${sign}${n};-${sign}${n}`; }
    case 'percent': return `0${dot(f.decimals ?? 0)}%`;
    case 'date': return 'yyyy\\-mm\\-dd';
    case 'datetime': return 'yyyy\\-mm\\-dd hh:mm';
    case 'text': return '@';
    default: return f.decimals == null ? null : `0${dot(f.decimals)}`;
  }
}
/** Each different format once, as styles.xml lists them. */
function styleSheet() {
  const list = (first) => { const all = [...first], at = new Map(all.map((v, i) => [v, i])); return { all, id: (v) => { if (!at.has(v)) { at.set(v, all.length); all.push(v); } return at.get(v); } }; };
  const font = (f = {}) => `<font>${f.bold ? '<b/>' : ''}${f.italic ? '<i/>' : ''}${f.strike ? '<strike/>' : ''}${f.underline ? '<u/>' : ''}<sz val="11"/><color ${f.color ? `rgb="FF${f.color.slice(1).toUpperCase()}"` : 'theme="1"'}/><name val="Calibri"/><family val="2"/></font>`;
  const codes = list([]), fonts = list([font()]), fills = list(['<fill><patternFill patternType="none"/></fill>', '<fill><patternFill patternType="gray125"/></fill>']), xfs = list(['<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>']), known = new Map();
  return {
    id(f) {
      if (!f) return 0;
      const key = JSON.stringify(f);
      if (!known.has(key)) {
        const code = formatCode(f), n = code == null ? 0 : code === '@' ? 49 : 164 + codes.id(code), a = fonts.id(font(f)), b = f.fill ? fills.id(`<fill><patternFill patternType="solid"><fgColor rgb="FF${f.fill.slice(1).toUpperCase()}"/><bgColor indexed="64"/></patternFill></fill>`) : 0;
        const head = `<xf numFmtId="${n}" fontId="${a}" fillId="${b}" borderId="0" xfId="0"${n ? ' applyNumberFormat="1"' : ''}${a ? ' applyFont="1"' : ''}${b ? ' applyFill="1"' : ''}`;
        known.set(key, xfs.id(f.align ? `${head} applyAlignment="1"><alignment horizontal="${f.align}"/></xf>` : `${head}/>`));
      }
      return known.get(key);
    },
    xml: () => `${HEAD}<styleSheet xmlns="${MAIN}">${codes.all.length ? `<numFmts count="${codes.all.length}">${codes.all.map((c, i) => `<numFmt numFmtId="${164 + i}" formatCode="${esc(c)}"/>`).join('')}</numFmts>` : ''}<fonts count="${fonts.all.length}">${fonts.all.join('')}</fonts><fills count="${fills.all.length}">${fills.all.join('')}</fills><borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="${xfs.all.length}">${xfs.all.join('')}</cellXfs><cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>`,
  };
}
/** Tab names as Excel takes them: 31 characters, without \ / ? * [ ] :, each its own. */
function excelNames(sheets) {
  const used = new Set();
  return sheets.map(({ name }) => {
    const from = name.replace(/[\\/?*[\]:]/g, '-').slice(0, 31).replace(/^'|'$/g, '-');
    let out = /^history$/i.test(from) ? `${from} 2` : from;
    for (let n = 2; used.has(out.toLowerCase()); n++) out = `${from.slice(0, 31 - String(n).length - 1)} ${n}`;
    used.add(out.toLowerCase());
    return out;
  });
}

/** The book (sheet-book.js) as the bytes of an .xlsx, each formula with the value it has now. */
export async function writeXlsx(book) {
  const names = excelNames(book.sheets);
  if (names.some((n, i) => n !== book.sheets[i].name)) {
    // By way of names nobody has, so two can trade theirs.
    book = apply(book, [...book.sheets.map((s, i) => ({ op: 'renameSheet', sheet: s.id, name: `tmp ${i} ${'x'.repeat(40)}` })), ...book.sheets.map((s, i) => ({ op: 'renameSheet', sheet: s.id, name: names[i] }))]);
  }
  const values = calculate(book.sheets), styles = styleSheet(), files = [], types = [], out = { drawings: 0, charts: 0 };
  book.sheets.forEach((sheet, i) => {
    const rows = new Map();
    for (const k of new Set([...sheet.cells.keys(), ...sheet.formats.keys()])) { const { r, c } = parseCell(k); if (!rows.has(r)) rows.set(r, []); rows.get(r).push([c, k]); }
    const data = [...rows].sort((a, b) => a[0] - b[0]).map(([r, list]) => `<row r="${r + 1}">${list.sort((a, b) => a[0] - b[0]).map(([, k]) => cell(sheet, i, k)).join('')}</row>`).join('');
    const cols = Object.entries(sheet.widths).map(([k, w]) => [parseCell(`${k}1`).c + 1, w]).sort((a, b) => a[0] - b[0]).map(([c, w]) => `<col min="${c}" max="${c}" width="${Number(((w - 5) / 7).toFixed(2))}" customWidth="1"/>`).join('');
    const { rows: fr, cols: fc } = sheet.frozen, corner = cellName(fr, fc), pane = fr || fc ? `<pane${fc ? ` xSplit="${fc}"` : ''}${fr ? ` ySplit="${fr}"` : ''} topLeftCell="${corner}" activePane="${fr && fc ? 'bottomRight' : fr ? 'bottomLeft' : 'topRight'}" state="frozen"/>` : '';
    const charts = Object.values(sheet.charts).map((chart) => ({ chart, data: chartData(book, values, i, chart) })).filter((c) => !c.data.error);
    files.push([`xl/worksheets/sheet${i + 1}.xml`, `${HEAD}<worksheet xmlns="${MAIN}" xmlns:r="${REL}"><sheetViews><sheetView${i === 0 ? ' tabSelected="1"' : ''} workbookViewId="0">${pane}</sheetView></sheetViews><sheetFormatPr defaultColWidth="${((WIDTH - 5) / 7).toFixed(2)}" defaultRowHeight="18.75" customHeight="1"/>${cols ? `<cols>${cols}</cols>` : ''}<sheetData>${data}</sheetData>${charts.length ? '<drawing r:id="rId1"/>' : ''}</worksheet>`]);
    types.push([`/xl/worksheets/sheet${i + 1}.xml`, 'application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml']);
    if (!charts.length) return;
    const d = ++out.drawings, links = [];
    const anchors = charts.map(({ chart, data }, k) => {
      const n = ++out.charts, { r, c } = parseCell(chart.at);
      files.push([`xl/charts/chart${n}.xml`, chartXml(book, values, chart, data)]);
      types.push([`/xl/charts/chart${n}.xml`, 'application/vnd.openxmlformats-officedocument.drawingml.chart+xml']);
      links.push(['chart', `../charts/chart${n}.xml`]);
      return `<xdr:oneCellAnchor><xdr:from><xdr:col>${c}</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>${r}</xdr:row><xdr:rowOff>0</xdr:rowOff></xdr:from><xdr:ext cx="${chart.width * EMU}" cy="${chart.height * EMU}"/><xdr:graphicFrame macro=""><xdr:nvGraphicFramePr><xdr:cNvPr id="${k + 2}" name="Chart ${k + 1}"${chart.title ? ` descr="${esc(chart.title)}"` : ''}/><xdr:cNvGraphicFramePr/></xdr:nvGraphicFramePr><xdr:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/></xdr:xfrm><a:graphic><a:graphicData uri="${DRAW}/chart"><c:chart xmlns:c="${DRAW}/chart" r:id="rId${k + 1}"/></a:graphicData></a:graphic></xdr:graphicFrame><xdr:clientData/></xdr:oneCellAnchor>`;
    }).join('');
    files.push([`xl/worksheets/_rels/sheet${i + 1}.xml.rels`, relations([['drawing', `../drawings/drawing${d}.xml`]])], [`xl/drawings/drawing${d}.xml`, `${HEAD}<xdr:wsDr xmlns:xdr="${DRAW}/spreadsheetDrawing" xmlns:a="${DRAW}/main" xmlns:r="${REL}">${anchors}</xdr:wsDr>`], [`xl/drawings/_rels/drawing${d}.xml.rels`, relations(links)]);
    types.push([`/xl/drawings/drawing${d}.xml`, 'application/vnd.openxmlformats-officedocument.drawing+xml']);
  });
  function cell(sheet, i, k) {
    const raw = sheet.cells.get(k), own = sheet.formats.get(k), f = isFormula(raw) && !own?.number ? { ...formulaFormat(raw), ...own } : own, s = styles.id(f && Object.keys(f).length ? f : null), head = `<c r="${k}"${s ? ` s="${s}"` : ''}`;
    if (raw === undefined) return `${head}/>`;
    const words = (t) => `${head} t="inlineStr"><is><t xml:space="preserve">${esc(t)}</t></is></c>`;
    if (isFormula(raw)) {
      const formula = mapFunctions(raw, (n) => (NEWEST.has(n) ? `_xlfn._xlws.${n}` : NEWER.has(n) ? `_xlfn.${n}` : n));
      if (formula === null) return words(raw); // Excel refuses a file with a formula it can't read
      const v = values.value(i, k), [t, text] = v instanceof CellError ? ['e', EXCEL_ERRORS.has(v.code) ? v.code : '#VALUE!'] : typeof v === 'boolean' ? ['b', v ? 1 : 0] : typeof v === 'string' ? ['str', v] : [null, v ?? 0];
      return `${head}${t ? ` t="${t}"` : ''}><f>${esc(formula.slice(1))}</f><v>${esc(text)}</v></c>`;
    }
    if (typeof raw === 'number') return `${head}><v>${raw}</v></c>`;
    if (typeof raw === 'boolean') return `${head} t="b"><v>${raw ? 1 : 0}</v></c>`;
    return words(raw[0] === "'" ? raw.slice(1) : raw);
  }
  const n = book.sheets.length;
  types.push(['/xl/workbook.xml', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml'], ['/xl/styles.xml', 'application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml'], ['/docProps/core.xml', 'application/vnd.openxmlformats-package.core-properties+xml']);
  return zip([
    ['[Content_Types].xml', `${HEAD}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>${types.map(([p, t]) => `<Override PartName="${p}" ContentType="${t}"/>`).join('')}</Types>`],
    ['_rels/.rels', relations([['officeDocument', 'xl/workbook.xml']]).replace('</Relationships>', '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/></Relationships>')],
    ['docProps/core.xml', `${HEAD}<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>${esc(book.title ?? '')}</dc:title></cp:coreProperties>`],
    ['xl/workbook.xml', `${HEAD}<workbook xmlns="${MAIN}" xmlns:r="${REL}"><sheets>${book.sheets.map((s, i) => `<sheet name="${esc(s.name)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join('')}</sheets><calcPr calcId="191029" fullCalcOnLoad="1"/></workbook>`],
    ['xl/_rels/workbook.xml.rels', relations([...Array.from({ length: n }, (_, i) => ['worksheet', `worksheets/sheet${i + 1}.xml`]), ['styles', 'styles.xml']])],
    ['xl/styles.xml', styles.xml()], ...files,
  ]);
}

function chartXml(book, values, chart, data) {
  const { type } = chart, flat = type === 'bar', scatter = type === 'scatter', pie = type === 'pie', stacked = chart.stacked && ['column', 'bar', 'area'].includes(type);
  const at = ({ sheet, r1, c1, r2, c2 }) => { const abs = (r, c) => `$${colName(c)}$${r + 1}`; return esc(`${quoteSheet(book.sheets[sheet].name)}!${abs(r1, c1)}${r1 === r2 && c1 === c2 ? '' : `:${abs(r2, c2)}`}`); };
  const points = (list) => `<c:ptCount val="${list.length}"/>${list.map((v, i) => (v == null ? '' : `<c:pt idx="${i}"><c:v>${esc(v)}</c:v></c:pt>`)).join('')}`;
  const numbers = (cells, list, code = 'General') => `<c:numRef><c:f>${at(cells)}</c:f><c:numCache><c:formatCode>${esc(code)}</c:formatCode>${points(list)}</c:numCache></c:numRef>`, words = (cells, list) => `<c:strRef><c:f>${at(cells)}</c:f><c:strCache>${points(list)}</c:strCache></c:strRef>`;
  const paint = (i) => `<a:solidFill><a:srgbClr val="${CHART_COLORS[i % CHART_COLORS.length][0].slice(1).toUpperCase()}"/></a:solidFill>`, gray = (v) => `<c:spPr><a:ln w="9525"><a:solidFill><a:srgbClr val="${v}"/></a:solidFill></a:ln></c:spPr>`;
  // Labels that are dates or years stay numbers, in their own format, or Excel shows a day count.
  const { sheet: from, r1, c1, r2, c2 } = data.labelsAt ?? {}, labels = data.labelsAt && !scatter ? Array.from({ length: Math.max(r2 - r1, c2 - c1) + 1 }, (_, i) => values.value(from, r1 === r2 ? cellName(r1, c1 + i) : cellName(r1 + i, c1))) : [];
  const counted = labels.length > 0 && labels.every((v) => v == null || typeof v === 'number') && labels.some((v) => v != null), first = data.labelsAt && cellName(r1, c1);
  const labelCode = (counted && formatCode({ ...(isFormula(book.sheets[from].cells.get(first)) ? formulaFormat(book.sheets[from].cells.get(first)) : {}), ...book.sheets[from].formats.get(first) })) || 'General';
  const ser = (pie ? data.series.slice(0, 1) : data.series).map((s, i) => {
    const dot = `<c:marker><c:symbol val="circle"/><c:size val="6"/><c:spPr>${paint(i)}</c:spPr></c:marker>`;
    const look = type === 'line' ? `<c:spPr><a:ln w="19050" cap="rnd">${paint(i)}<a:round/></a:ln></c:spPr>${data.labels.length > 12 ? '<c:marker><c:symbol val="none"/></c:marker>' : dot}` : scatter ? `<c:spPr><a:ln w="19050"><a:noFill/></a:ln></c:spPr>${dot}` : pie ? s.values.map((_, k) => `<c:dPt><c:idx val="${k}"/><c:bubble3D val="0"/><c:spPr>${paint(k)}<a:ln w="19050"><a:solidFill><a:srgbClr val="FFFFFF"/></a:solidFill></a:ln></c:spPr></c:dPt>`).join('') : `<c:spPr>${type === 'area' && !stacked && data.series.length > 1 ? paint(i).replace('/></a:solidFill>', '><a:alpha val="50000"/></a:srgbClr></a:solidFill>') : paint(i)}</c:spPr>${type === 'area' ? '' : '<c:invertIfNegative val="0"/>'}`;
    const under = data.labelsAt ? (scatter ? `<c:xVal>${numbers(data.labelsAt, data.x)}</c:xVal>` : `<c:cat>${counted ? numbers(data.labelsAt, labels, labelCode) : words(data.labelsAt, data.labels)}</c:cat>`) : '';
    return `<c:ser><c:idx val="${i}"/><c:order val="${i}"/>${s.named ? `<c:tx>${words(s.nameAt, [s.name])}</c:tx>` : `<c:tx><c:v>${esc(s.name)}</c:v></c:tx>`}${look}${under}<c:${scatter ? 'yVal' : 'val'}>${numbers(s.at, s.values)}</c:${scatter ? 'yVal' : 'val'}>${type === 'line' || scatter ? '<c:smooth val="0"/>' : ''}</c:ser>`;
  }).join('');
  const ids = '<c:axId val="111111111"/><c:axId val="222222222"/>';
  const plot = pie ? `<c:pieChart><c:varyColors val="1"/>${ser}<c:firstSliceAng val="0"/></c:pieChart>`
    : scatter ? `<c:scatterChart><c:scatterStyle val="lineMarker"/><c:varyColors val="0"/>${ser}${ids}</c:scatterChart>`
      : type === 'line' ? `<c:lineChart><c:grouping val="standard"/><c:varyColors val="0"/>${ser}<c:marker val="1"/>${ids}</c:lineChart>`
        : type === 'area' ? `<c:areaChart><c:grouping val="${stacked ? 'stacked' : 'standard'}"/><c:varyColors val="0"/>${ser}${ids}</c:areaChart>`
          : `<c:barChart><c:barDir val="${flat ? 'bar' : 'col'}"/><c:grouping val="${stacked ? 'stacked' : 'clustered'}"/><c:varyColors val="0"/>${ser}<c:gapWidth val="60"/>${stacked ? '<c:overlap val="100"/>' : ''}${ids}</c:barChart>`;
  const title = (text, big) => `<c:title><c:tx><c:rich><a:bodyPr/><a:p><a:pPr><a:defRPr sz="${big ? 1200 : 900}" b="${big ? 1 : 0}"/></a:pPr><a:r><a:rPr lang="en-US" sz="${big ? 1200 : 900}" b="${big ? 1 : 0}"/><a:t>${esc(text)}</a:t></a:r></a:p></c:rich></c:tx><c:overlay val="0"/></c:title>`;
  const code = formatCode(data.format ?? {}) ?? 'General';
  const axis = (kind, id, cross, pos, { grid, name, top, format }) => `<c:${kind}><c:axId val="${id}"/><c:scaling><c:orientation val="${top ? 'maxMin' : 'minMax'}"/></c:scaling><c:delete val="0"/><c:axPos val="${pos}"/>${grid ? `<c:majorGridlines>${gray('E7E7E7')}</c:majorGridlines>` : ''}${name ? title(name) : ''}<c:numFmt formatCode="${esc(format)}" sourceLinked="0"/><c:majorTickMark val="none"/><c:minorTickMark val="none"/><c:tickLblPos val="${kind === 'catAx' ? 'low' : 'nextTo'}"/>${gray('C2C2C2')}<c:crossAx val="${cross}"/><c:crosses val="${flat && kind === 'valAx' ? 'max' : 'autoZero'}"/>${kind === 'catAx' ? '<c:auto val="0"/><c:lblAlgn val="ctr"/><c:lblOffset val="100"/><c:noMultiLvlLbl val="0"/>' : ''}</c:${kind}>`;
  const axes = pie ? '' : scatter ? axis('valAx', 111111111, 222222222, 'b', { name: data.xName, format: formatCode(data.xFormat ?? {}) ?? 'General' }) + axis('valAx', 222222222, 111111111, 'l', { grid: true, format: code })
    : axis('catAx', 111111111, 222222222, flat ? 'l' : 'b', { top: flat, format: labelCode }) + axis('valAx', 222222222, 111111111, flat ? 'b' : 'l', { grid: true, format: code });
  return `${HEAD}<c:chartSpace xmlns:c="${DRAW}/chart" xmlns:a="${DRAW}/main" xmlns:r="${REL}"><c:roundedCorners val="0"/><c:chart>${chart.title ? title(chart.title, true) : ''}<c:autoTitleDeleted val="${chart.title ? 0 : 1}"/><c:plotArea><c:layout/>${plot}${axes}</c:plotArea>${pie || data.series.length > 1 ? `<c:legend><c:legendPos val="${pie ? 'r' : 't'}"/><c:overlay val="0"/></c:legend>` : ''}<c:plotVisOnly val="1"/><c:dispBlanksAs val="gap"/></c:chart></c:chartSpace>`;
}
