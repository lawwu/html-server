// What a built-in page type does beyond its template and schema (types/<name>.html, .json).
// Only the server's own types can: one a user publishes is data, drawn by its template alone.
import { XLSX_TYPE, writeXlsx } from '../public/sheet-xlsx.js';
import { fromContent } from '../public/sheet-book.js';
import { PPTX_TYPE, deckPptx } from './pptx.js';
import { sheetTables } from './sheet-table.js';

/**
 * By type name, each part optional:
 *   body(content)   the page's HTML, for its template's {{body}}: drawn here, for readers and search alike
 *   kind, opens(content)   the kind of page its pages are, and a check, by throwing, that this one opens as it
 *   file            another program's file made of its pages: `format`, what ?format= calls it and
 *                   its extension; `mime`; `app` and `label`, for the page's menu; `only`, for a
 *                   page of another type; and make(content, { asset }), its bytes, where asset(name)
 *                   is an uploaded image this reader may see, or null
 */
const BUILT_INS = {
  sheet: {
    body: sheetTables, kind: 'sheet', opens: fromContent,
    file: {
      format: 'xlsx', mime: XLSX_TYPE, app: 'Excel', label: 'Download Excel file', only: 'only a sheet can be an Excel file',
      make: (content) => writeXlsx(fromContent(content)),
    },
  },
  slides: {
    file: {
      format: 'pptx', mime: PPTX_TYPE, app: 'PowerPoint', label: 'Download PowerPoint', only: 'only a slides page can be a PowerPoint file',
      make: deckPptx,
    },
  },
};

export const builtIn = (name) => (Object.hasOwn(BUILT_INS, name) ? BUILT_INS[name] : {});
/** Every file a built-in type can be downloaded as. */
export const typeFiles = Object.values(BUILT_INS).flatMap((t) => t.file ?? []);
