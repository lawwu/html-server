// A sheet as a page: each tab a table of its values, worked out when the version is made. It
// needs no script to read, search finds what is in it, and an old version keeps the values it
// had (a =TODAY() included). The page around it is types/sheet.html.
import { SheetError, fromContent } from '../public/sheet-book.js';
import { CellError, calculate, cellName, colName, display, formulaFormat, isFormula, parseCell } from '../public/sheet-formulas.js';
import { CHART_NAMES, chartData, chartSvg, chartTree } from '../public/sheet-chart.js';
import { ApiError, escapeHtml } from './text.js';

const DEFAULT_WIDTH = 104;
function style(f, right) {
  const s = [];
  if (f.bold) s.push('font-weight:600');
  if (f.italic) s.push('font-style:italic');
  if (f.underline || f.strike) s.push(`text-decoration:${[f.underline && 'underline', f.strike && 'line-through'].filter(Boolean).join(' ')}`);
  if (f.fill) s.push(`background:${f.fill}`);
  // Words on a fill of the author's keep a colour that reads on it, whatever the reader's theme.
  if (f.color || f.fill) s.push(`color:${f.color ?? (dark(f.fill) ? '#ffffff' : '#1f2328')}`);
  if (f.align ? f.align !== 'left' : right) s.push(`text-align:${f.align ?? 'right'}`);
  return s.length ? ` style="${s.join(';')}"` : '';
}
const dark = (hex) => { const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16)); return r * 299 + g * 587 + b * 114 < 128000; };

/** The tabs of this content as HTML; every value in it is escaped. */
export function sheetTables(content) {
  let book;
  try { book = fromContent(content); } catch (e) { throw e instanceof SheetError ? new ApiError(400, `content: ${e.message}`) : e; }
  const values = calculate(book.sheets);
  return book.sheets.map((sheet, i) => {
    const rows = new Map();
    let last = 0, lastCol = 0;
    for (const k of new Set([...sheet.cells.keys(), ...sheet.formats.keys()])) {
      // Formats alone don't make the page longer than the cells do, unless they paint something.
      if (!sheet.cells.has(k) && !sheet.formats.get(k).fill) continue;
      const { r, c } = parseCell(k);
      if (!rows.has(r)) rows.set(r, []);
      rows.get(r).push(c);
      last = Math.max(last, r); lastCol = Math.max(lastCol, c);
    }
    const head = Array.from({ length: lastCol + 1 }, (_, c) => `<th scope="col">${colName(c)}</th>`).join('');
    const cols = Array.from({ length: lastCol + 1 }, (_, c) => `<col style="width:${sheet.widths[colName(c)] ?? DEFAULT_WIDTH}px">`).join('');
    let body = '';
    for (let r = 0; r <= last; r++) {
      let at = 0, tds = '';
      const gap = (to) => { if (to > at) tds += to - at === 1 ? '<td></td>' : `<td colspan="${to - at}"></td>`; };
      for (const c of (rows.get(r) ?? []).sort((a, b) => a - b)) {
        gap(c); at = c + 1;
        const k = cellName(r, c), raw = sheet.cells.get(k), v = values.valueAt(i, r, c), formula = isFormula(raw);
        const own = sheet.formats.get(k) ?? {}, text = display(v, own.number ? own : { ...(formula ? formulaFormat(raw) : {}), ...own });
        const bad = v instanceof CellError;
        tds += `<td${bad ? ' class="bad"' : ''}${formula ? ` data-f="${escapeHtml(raw)}"${bad && v.message ? ` title="${escapeHtml(v.message)}"` : ''}` : ''}${style(own, typeof v === 'number')}>${escapeHtml(text)}</td>`;
      }
      gap(lastCol + 1);
      body += `<tr${r < sheet.frozen.rows ? ' class="head"' : ''}><th scope="row">${r + 1}</th>${tds}</tr>\n`;
    }
    const widthOf = (c) => sheet.widths[colName(c)] ?? DEFAULT_WIDTH;
    let right = 0, bottom = 0;
    const charts = Object.values(sheet.charts).map((chart) => {
      const { r, c } = parseCell(chart.at), x = Array.from({ length: c }, (_, k) => widthOf(k)).reduce((a, b) => a + b, 44), y = 25 + r * 25;
      right = Math.max(right, x + chart.width + 12); bottom = Math.max(bottom, y + chart.height + 12);
      return `<figure class="chart" aria-label="${escapeHtml(chart.title ?? `${CHART_NAMES[chart.type]} chart`)}" style="left:${x}px;top:${y}px;width:${chart.width}px;height:${chart.height}px">${chartSvg(chartTree(chart, chartData(book, values, i, chart)))}</figure>`;
    }).join('');
    const size = Array.from({ length: lastCol + 1 }, (_, c) => sheet.widths[colName(c)] ?? DEFAULT_WIDTH).reduce((a, b) => a + b, 44);
    return `<section aria-label="${escapeHtml(sheet.name)}"><h2>${escapeHtml(sheet.name)}</h2><div class="scroll" tabindex="0" role="region" aria-label="${escapeHtml(sheet.name)} cells"><div class="grid"${right ? ` style="min-width:${right}px;min-height:${bottom}px"` : ''}><table style="width:${size}px"><colgroup><col style="width:44px">${cols}</colgroup><thead><tr><th><span class="sr">Row</span></th>${head}</tr></thead><tbody>\n${body}</tbody></table>${charts}</div></div></section>`;
  }).join('\n');
}
