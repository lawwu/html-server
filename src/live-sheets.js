// Sheets: what makes a page of the `sheet` type live (src/live-pages.js), and reading and
// changing its cells for the API and agents. The workbook and its steps are
// public/sheet-book.js, the formulas public/sheet-formulas.js: the editor runs the same code.
//
// A version is a typed page like any other (types/sheet.html): its content is the workbook,
// and the page is a table of the values as they were when it was made (src/sheet-table.js).
import { SheetError, apply, chartPlace, fits, fromContent, pack, sameBook, toContent, toPublished, unpack } from '../public/sheet-book.js';
import { CellError, calculate, cellName, display, formulaFormat, isFormula, parseRange, rangeName } from '../public/sheet-formulas.js';
import { chartData } from '../public/sheet-chart.js';
import { ACTIVE } from './lifecycle.js';
import { livePages } from './live-pages.js';
import { ApiError } from './text.js';
import { renderTyped, typedContent } from './types.js';

/** How many cells one read gives. */
export const MAX_READ_CELLS = 5000;
export const isSheet = (a) => !!a && a.kind === 'sheet' && a.state === ACTIVE && !a.source;

const checked = (fn) => { try { return fn(); } catch (e) { throw e instanceof SheetError ? new ApiError(400, e.message) : e; } };
function change(book, steps, options) {
  const value = checked(() => apply(book, steps, options));
  if (!fits(value)) throw new ApiError(413, 'That would make the sheet larger than 900 KB, the most one holds.');
  return { value, steps };
}

export const sheetKind = {
  name: 'sheet',
  owns: isSheet,
  open: (source) => fromContent(typedContent(source).content),
  source: (book) => renderTyped('sheet', toContent(book)),
  same: sameBook,
  pack, unpack,
  merge(book, published) { const steps = toPublished(book, published); return steps.length ? { value: apply(book, steps, { server: true }), steps } : null; },
  apply(book, steps, { can }) {
    if (!can.edit) throw new ApiError(403, 'You can read this sheet, not change it.');
    return change(book, steps);
  },
};

const FIELDS = ['sheet', 'new_sheet', 'rename', 'remove', 'insert', 'cells', 'formats', 'widths', 'frozen', 'charts'];

/** A store's sheets, without a browser. */
export function sheetCells(store) {
  const pages = livePages(store);
  function live(slug, viewer) {
    const { a, d, can } = pages.page(slug, viewer, sheetKind);
    if (!d) throw new ApiError(400, a.kind === 'sheet' ? `'${a.slug}' is kept in step with a folder by sync: change the file there` : `'${a.slug}' is not a sheet. Make one with {"type": "sheet"}`);
    return { a, d, can };
  }
  function tab(book, name) {
    if (name == null) return 0;
    const i = book.sheets.findIndex((s) => s.name.toLowerCase() === String(name).toLowerCase());
    if (i < 0) throw new ApiError(404, `there is no tab named ${JSON.stringify(String(name).slice(0, 60))}; there ${book.sheets.length === 1 ? 'is' : 'are'} ${book.sheets.map((s) => s.name).join(', ')}`);
    return i;
  }
  const summary = (book, values) => book.sheets.map((s, i) => { const { rows, cols } = values.size(i); return { name: s.name, range: rows ? rangeName({ r1: 0, c1: 0, r2: rows - 1, c2: cols - 1 }) : null }; });
  /** Cells whose formulas can't be worked out, anywhere in the book: what an agent should look at next. */
  function errors(book, values) {
    const out = [];
    book.sheets.forEach((s, i) => { for (const [k, v] of s.cells) if (isFormula(v)) { const e = values.value(i, k); if (e instanceof CellError && out.length < 50) out.push({ sheet: s.name, cell: k, formula: v, error: e.code, ...(e.message ? { why: e.message } : {}) }); } });
    return out;
  }

  /** A tab's charts, each with why it draws nothing if it doesn't. */
  const chartsOf = (book, values, i) => Object.fromEntries(Object.entries(book.sheets[i].charts).map(([id, c]) => { const { error } = chartData(book, values, i, c); return [id, { ...c, ...(error ? { error } : {}) }]; }));

  return {
    /** The values and formulas of part of a tab, as people with it open see them now. */
    read(slug, viewer, { sheet, range } = {}) {
      const { a, d } = live(slug, viewer);
      try {
        const book = d.value, i = tab(book, sheet), values = calculate(book.sheets), size = values.size(i);
        const all = { r1: 0, c1: 0, r2: Math.max(0, size.rows - 1), c2: Math.max(0, size.cols - 1) };
        const want = range == null || range === '' ? all : parseRange(range);
        if (!want) throw new ApiError(400, 'range must look like A1:D20, or B:B for a whole column');
        const box = { ...want, r2: Math.min(want.r2, all.r2), c2: Math.min(want.c2, all.c2) }, cells = {}, formulas = {}, shown = {};
        let n = 0, next = null;
        for (let r = box.r1; r <= box.r2 && !next; r++) for (let c = box.c1; c <= box.c2; c++) {
          const name = cellName(r, c), raw = book.sheets[i].cells.get(name);
          if (raw === undefined) continue;
          if (n++ === MAX_READ_CELLS) { next = rangeName({ ...box, r1: r }); break; }
          const v = values.valueAt(i, r, c), text = display(v, book.sheets[i].formats.get(name) ?? (isFormula(raw) ? formulaFormat(raw) : undefined));
          cells[name] = v instanceof CellError ? v.code : v;
          if (isFormula(raw)) formulas[name] = raw;
          if (typeof v === 'number' && text !== String(v)) shown[name] = text;
        }
        if (next) for (const k of Object.keys(cells)) if (Number(k.replace(/\D/g, '')) === parseRange(next).r1 + 1) { delete cells[k]; delete formulas[k]; delete shown[k]; }
        return {
          name: a.slug, version: d.base, title: book.title, sheets: summary(book, values), sheet: book.sheets[i].name, range: rangeName(box.r2 < box.r1 || box.c2 < box.c1 ? want : box),
          cells, formulas, shown, ...(next ? { next_range: next } : {}), charts: chartsOf(book, values, i), errors: errors(book, values),
        };
      } finally { pages.release(d); }
    },

    /**
     * Change one tab as `user`, all or none, in this order: remove rows or columns, insert
     * them, then set cells, formats, widths, frozen rows and charts. People with it open see it land.
     */
    write(slug, user, body) {
      const { a, d, can } = live(slug, user);
      try {
        if (!can.edit) throw new ApiError(403, 'you need edit access to change this sheet');
        if (body === null || typeof body !== 'object' || Array.isArray(body)) throw new ApiError(400, 'send {"cells": {"A1": 5, "A2": "=A1*2"}}');
        for (const k of Object.keys(body)) if (!FIELDS.includes(k)) throw new ApiError(400, `${JSON.stringify(k.slice(0, 40))} is not something a sheet takes; it takes ${FIELDS.join(', ')}`);
        const steps = [];
        let book = d.value, id;
        const add = (step) => { book = checked(() => apply(book, [step])); steps.push(step); };
        const now = () => book.sheets.find((s) => s.id === id);
        if (body.new_sheet) {
          let n = 1; while (book.sheets.some((s) => s.id === `s${n}`)) n++;
          id = `s${n}`;
          add({ op: 'addSheet', sheet: id, name: body.sheet, at: book.sheets.length });
        } else id = book.sheets[tab(book, body.sheet)].id;
        if (body.rename != null) add({ op: 'renameSheet', sheet: id, name: body.rename });
        for (const op of ['remove', 'insert']) for (const [key, axis, lo, hi] of [['rows', 'row', 'r1', 'r2'], ['columns', 'col', 'c1', 'c2']]) {
          const text = body[op]?.[key];
          if (text == null) continue;
          const box = (axis === 'row' ? /^\d+(:\d+)?$/ : /^[A-Z]{1,2}(:[A-Z]{1,2})?$/i).test(text) ? parseRange(String(text).includes(':') ? String(text) : `${text}:${text}`) : null;
          if (!box) throw new ApiError(400, `${op}.${key} must look like ${axis === 'row' ? '"3:5"' : '"B:C"'}`);
          add({ op, sheet: id, axis, at: box[lo], count: box[hi] - box[lo] + 1 });
        }
        if (body.cells != null) add({ op: 'cells', sheet: id, set: body.cells });
        if (body.formats != null) {
          if (typeof body.formats !== 'object') throw new ApiError(400, 'formats must be {"A1:C1": {"bold": true}}');
          const set = {}, { rows, cols } = calculate([now()]).size(0);
          for (const [range, f] of Object.entries(body.formats)) {
            const box = parseRange(range);
            if (!box) throw new ApiError(400, `formats: ${JSON.stringify(range.slice(0, 40))} is not a range such as A1:C1`);
            const r2 = /\d/.test(range) ? box.r2 : Math.max(box.r1, rows - 1), c2 = /[A-Z]/i.test(range) ? box.c2 : Math.max(box.c1, cols - 1);
            if ((r2 - box.r1 + 1) * (c2 - box.c1 + 1) > 20000) throw new ApiError(400, `formats: ${range} covers more than 20,000 cells`);
            for (let r = box.r1; r <= r2; r++) for (let c = box.c1; c <= c2; c++) { const k = cellName(r, c); set[k] = f === null ? null : { ...(k in set ? set[k] : now().formats.get(k)), ...f }; }
          }
          add({ op: 'formats', sheet: id, set });
        }
        if (body.widths != null) add({ op: 'widths', sheet: id, set: body.widths });
        if (body.frozen != null) add({ op: 'freeze', sheet: id, rows: body.frozen.rows ?? 0, cols: body.frozen.cols ?? 0 });
        if (body.charts != null) {
          if (typeof body.charts !== 'object' || Array.isArray(body.charts)) throw new ApiError(400, 'charts must be {"sales": {"type": "column", "range": "A1:B9"}}, by the id each chart has or is to have');
          for (const [chart, patch] of Object.entries(body.charts)) {
            const old = now().charts[chart];
            if (patch !== null && (typeof patch !== 'object' || Array.isArray(patch))) throw new ApiError(400, `charts.${chart} must be an object, or null to delete it`);
            add({ op: 'chart', sheet: id, id: chart, set: patch && { ...(old ?? { at: chartPlace(now()) }), ...patch } });
          }
        }
        if (!steps.length) throw new ApiError(400, 'nothing to change: send cells, formats, insert, remove, widths, frozen, charts or rename');
        pages.commit(d, change(d.value, steps), 'api', { by: user, edits: true });
        const values = calculate(book.sheets), i = book.sheets.findIndex((s) => s.id === id), results = {};
        for (const k of Object.keys(body.cells ?? {}).slice(0, 500)) if (isFormula(body.cells[k])) { const v = values.value(i, k); results[k] = v instanceof CellError ? v.code : v; }
        return { name: a.slug, version: d.base, sheet: book.sheets[i].name, sheets: summary(book, values), results, ...(body.charts != null ? { charts: chartsOf(book, values, i) } : {}), errors: errors(book, values) };
      } finally { pages.release(d); }
    },
  };
}
