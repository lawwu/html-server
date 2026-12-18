// Local files only. Parsers return the same rectangular table, indexed by position
// so duplicate and untrusted header names never become object properties.
export const DATA_FILE = /\.(csv|json|jsonl|ndjson|parquet)$/i;
export const DATA_ACCEPT = '.csv,.json,.jsonl,.ndjson,.parquet';
const MB = 1024 * 1024;

// Bound expanded work too. A sparse JSON array or a compressed Parquet file
// can describe a much larger table than the size of the source suggests.
function checkSize(width, height) {
  if (width > 256 || height > 500_000 || width * height > 5_000_000) {
    throw new Error('Choose a smaller table. Local analysis supports up to 256 columns, 500,000 rows and 5 million cells.');
  }
}

function names(headers) {
  const used = new Set();
  return headers.map((header, i) => {
    const base = String(header ?? '').trim() || `Column ${i + 1}`;
    let name = base;
    for (let n = 2; used.has(name); n++) name = `${base} (${n})`;
    used.add(name);
    return name;
  });
}

function csv(text) {
  const rows = [];
  let headers, row = [], start = 0, quoted = false, closed = false;
  // Keep the original slice (including embedded CRLFs) until a complete field.
  for (let i = 0; i <= text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') i++;
        else { quoted = false; closed = true; }
      }
      continue;
    }
    if (i === start && ch === '"') { quoted = true; continue; }
    if (ch !== ',' && ch !== '\r' && ch !== '\n' && i < text.length) {
      if (closed || ch === '"') throw new Error(`Unexpected character near a quote in CSV record ${rows.length + (headers ? 2 : 1)}.`);
      continue;
    }
    const value = closed ? text.slice(start + 1, i - 1).replaceAll('""', '"') : text.slice(start, i);
    if (i !== start || row.length || ch === ',') row.push(value.trim() ? value : null);
    if (row.length > 256) checkSize(row.length, 0);
    closed = false;
    if (ch !== ',' && row.length) {
      if (!headers) headers = names(row);
      else {
        checkSize(headers.length, rows.length + 1);
        if (row.length > headers.length) throw new Error(`CSV record ${rows.length + 2} has more fields than the header.`);
        while (row.length < headers.length) row.push(null);
        rows.push(row);
      }
      row = [];
    }
    if (ch === '\r' && text[i + 1] === '\n') i++;
    start = i + 1;
  }
  if (quoted) throw new Error('Unclosed quote in CSV. Check the last quoted field.');
  return { headers, rows };
}

function scalar(value) {
  if (typeof value === 'bigint') return Number.isSafeInteger(Number(value)) ? Number(value) : value.toString();
  if (typeof value === 'number' && !Number.isFinite(value)) return null;
  if (value instanceof Date) return value.toISOString();
  if (ArrayBuffer.isView(value)) return Array.from(value, scalar);
  return value;
}

function cell(value) {
  if (value == null || (typeof value === 'string' && !value.trim())) return null;
  value = scalar(value);
  return value && typeof value === 'object' ? JSON.stringify(value, (_, v) => scalar(v)) : value;
}

function json(text, lines) {
  // JSON numbers are otherwise rounded before type inference even starts.
  const revive = /\d{16}/.test(text) ? (_, v, context) =>
    typeof v === 'number' && !Number.isSafeInteger(v) && /^-?\d+$/.test(context?.source) ? context.source : v : undefined;
  let records;
  try {
    records = lines ? text.split(/\r?\n/).filter((s) => s.trim()).map((s) => JSON.parse(s, revive)) : JSON.parse(text, revive);
  }
  catch { throw new Error('Invalid JSON. Check quotes, commas and brackets.'); }
  const object = (item) => item && typeof item === 'object' && !Array.isArray(item);
  const uneven = 'Expected JSON rows or columns of the same length.';
  let headers;
  if (object(records)) {
    const keys = Object.keys(records);
    if (Array.isArray(records.columns) && records.columns.every((s) => typeof s === 'string')
      && Array.isArray(records.data) && records.data.every(Array.isArray)) {
      headers = records.columns;
      records = records.data;
    } else if (keys.length && keys.every((key) => Array.isArray(records[key]))
      && !(keys.length === 1 && records[keys[0]].every(object))) {
      const n = records[keys[0]].length;
      checkSize(keys.length, n);
      if (!keys.every((key) => records[key].length === n)) throw new Error(uneven);
      return { headers: names(keys), rows: Array.from({ length: n }, (_, i) => keys.map((key) => cell(records[key][i]))) };
    } else {
      const arrays = keys.filter((key) => Array.isArray(records[key]));
      if (arrays.length === 1) records = records[arrays[0]];
      else if (!arrays.length) records = [records];
    }
  }
  if (Array.isArray(records)) {
    checkSize(1, records.length);
    if (records.length && records.every(Array.isArray)) {
      const width = headers?.length ?? records[0].length;
      checkSize(width, records.length);
      if (!records.every((row) => row.length === width)) throw new Error(uneven);
      return { headers: names(headers || Array(width).fill(null)), rows: records.map((row) => row.map(cell)) };
    }
    if (records.every((v) => v == null || typeof v !== 'object')) {
      return { headers: ['Value'], rows: records.map((v) => [cell(v)]) };
    }
  }
  if (!Array.isArray(records) || !records.every(object)) {
    throw new Error('Expected a JSON array of records, for example [{"city":"Oslo","trips":12}].');
  }
  const keys = new Set();
  for (const item of records) {
    for (const key of Object.keys(item)) keys.add(key);
    checkSize(keys.size, records.length);
  }
  const fields = Array.from(keys);
  const rows = records.map((item) => fields.map((key) => Object.hasOwn(item, key) ? cell(item[key]) : null));
  return { headers: names(fields), rows };
}

async function parquet(file) {
  const { parquetMetadata, parquetSchema, parquetRead, compressors } = await import('./parquet-reader.js');
  try {
    const metadata = parquetMetadata(file);
    const fields = parquetSchema(metadata).children.map((c) => c.element.name);
    checkSize(fields.length, Number(metadata.num_rows));
    let bytes = 0;
    for (const group of metadata.row_groups) {
      for (const column of group.columns) {
        if (column.file_path) throw new Error('Choose a self-contained file without external column chunks.');
        bytes += Number(column.meta_data.total_uncompressed_size);
      }
    }
    if (!Number.isFinite(bytes) || bytes > 128 * MB) throw new Error('Choose a file under 128 MiB uncompressed.');
    let rows;
    await parquetRead({
      file, metadata, compressors, utf8: false,
      parsers: { dateFromDays: (n) => new Date(n * 86400000).toISOString().slice(0, 10) },
      onComplete: (values) => { rows = values; },
    });
    for (let i = 0; i < rows.length; i++) rows[i] = rows[i].map(cell);
    return { headers: names(fields), rows };
  } catch (err) { throw new Error(`Could not read Parquet. ${err.message}`); }
}

export async function readDataset(file) {
  if (!DATA_FILE.test(file.name)) throw new Error('Choose a CSV, JSON or Parquet file.');
  if (file.size > 64 * MB) throw new Error('Choose a file up to 64 MiB for local analysis.');
  const table = /\.parquet$/i.test(file.name) ? await parquet(await file.arrayBuffer())
    : /\.csv$/i.test(file.name) ? csv(await file.text()) : json(await file.text(), /\.(jsonl|ndjson)$/i.test(file.name));
  if (!table.headers?.length || !table.rows.length) throw new Error('No data rows found. Choose a file with at least one column and one row.');
  return table;
}
