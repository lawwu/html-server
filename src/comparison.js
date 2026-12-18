// Compare two authorized, immutable versions. The manifest is cheap even for a
// large site. Only read the bytes of changed text files, within a shared budget.
import { typeDefinition, typedContent } from './types.js';
import { compareClaims } from './claim-diff.js';
import { bundleMime } from './bundle.js';
import { isMarkdown, noteLines } from './markdown.js';
import { isNotebook, notebookMarkdown, parseNotebook } from './notebook.js';
import { ApiError, extractLines, unifiedDiff } from './text.js';

const ENTRY = 'index.html';
const MAX_FILE_BYTES = 512 * 1024;
const MAX_TOTAL_BYTES = 1024 * 1024;
const MAX_FILES = 40;
const MAX_LINES = 8000; // across both sides of all files, at most 16M diff cells

function fileKind(path, before, after) {
  const type = bundleMime(path);
  if (/^(?:image\/(?!svg)|font\/|audio\/|video\/|application\/(?:pdf|wasm))/.test(type)
    || /\.(?:bin|zip|gz|br|7z|eot|bmp|tiff?)$/i.test(path)) return 'binary';
  return Math.max(before, after) > MAX_FILE_BYTES ? 'large' : 'text';
}

function manifest(before, after) {
  const from = before.n, to = after.n;
  const left = before.manifest(), right = after.manifest();
  if (!left.bundled && !right.bundled) return { from, to, bundled: false, files: [] };
  const a = left.files, b = right.files;
  const changed = [];
  for (const path of [...new Set([...a.keys(), ...b.keys()])].sort()) {
    const old = a.get(path), next = b.get(path);
    if (old?.sha256 === next?.sha256) continue;
    const status = !old ? 'added' : !next ? 'removed' : 'modified';
    const before = old?.size ?? null, after = next?.size ?? null;
    changed.push({ path, status, before, after, kind: fileKind(path, before, after) });
  }
  return { from, to, bundled: true, files: changed };
}

// Break up compact JSON without reserializing numbers, sorting keys, or
// interpreting escape sequences. Invalid JSON still gets a source diff.
function expandJson(text) {
  if (text.trim().includes('\n')) return text;
  try { JSON.parse(text); } catch { return text; }
  let quoted = false, start = 0;
  const parts = [];
  for (let i = 0; i < text.length; i++) {
    if (quoted && text[i] === '\\') { i++; continue; }
    if (text[i] === '"') quoted = !quoted;
    if (!quoted && text[i] === ',') {
      if (parts.length >= MAX_LINES) return text;
      parts.push(text.slice(start, i + 1));
      start = i + 1;
    }
  }
  return [...parts, text.slice(start)].join('\n');
}

const split = (s) => s.split(/\r?\n/);
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function addFileDiffs(before, after, { files, entry }) {
  let bytes = MAX_TOTAL_BYTES, lines = MAX_LINES;
  const selected = [];
  for (const file of files) {
    if (file.kind !== 'text' || (entry && file.path === ENTRY)) continue;
    const size = (file.before ?? 0) + (file.after ?? 0);
    if (size > bytes || selected.length >= MAX_FILES) { file.kind = 'omitted'; continue; }
    bytes -= size;
    selected.push(file);
  }
  if (!selected.length) return;
  const paths = selected.map((f) => f.path);
  const sides = [before.readFiles(paths), after.readFiles(paths)];
  for (const file of selected) {
    let texts;
    try {
      texts = sides.map((side) => decoder.decode(side.get(file.path)));
    } catch { file.kind = 'binary'; continue; }
    if (texts.some((s) => /[\x00-\x08\x0b\x0e-\x1f\x7f]/.test(s))) { file.kind = 'binary'; continue; }
    if (/\.(?:json|geojson|map|webmanifest)$/i.test(file.path)) {
      const expanded = texts.map(expandJson);
      if (expanded[0] !== expanded[1]) texts = expanded;
    }
    const pair = texts.map((s) => s ? s.split(/\r?\n/, MAX_LINES + 1) : []);
    const count = pair[0].length + pair[1].length;
    if (count > lines) { file.kind = count > MAX_LINES ? 'large' : 'omitted'; continue; }
    lines -= count;
    file.lines = pair;
  }
}

// Typed pages draw their content with JavaScript. Compare the stored values,
// or the definition and template when the page is the type itself.
function htmlLines(source) {
  const typed = typedContent(source);
  if (typed) return split(JSON.stringify(typed.content, null, 2));
  const type = typeDefinition(source);
  if (!type) return extractLines(source);
  const { template, ...definition } = type;
  return [...split(JSON.stringify(definition, null, 2)), ...split(template)];
}

// Visible text for notes and notebooks is Markdown and the cells respectively.
export function compareEntry(page, of, before, after) {
  const lines = of === 'source' ? split : isMarkdown(page.slug) ? noteLines
    : isNotebook(page.slug) ? (s) => noteLines(notebookMarkdown(parseNotebook(s))) : htmlLines;
  return [before, after].map((body) => lines(body.toString('utf8')));
}

export function compareVersions(page, before, after, of, file) {
  if (of === 'claims') {
    if (isMarkdown(page.slug) || isNotebook(page.slug)) throw new ApiError(422, 'Claims are available for HTML reports only.');
    return compareClaims(before, after);
  }
  const result = manifest(before, after);
  if (of === 'files') return result; // metadata only, no source or access keys
  if (file != null) {
    result.files = result.files.filter((f) => f.path === file);
    if (!result.files.length) throw new ApiError(404, 'no such changed file');
  } else {
    result.entry = compareEntry(page, of, before.source, after.source);
  }
  addFileDiffs(before, after, result);
  return result;
}

export const fileMessage = (file) => ({
  binary: 'Binary file', large: 'File too large for a line diff', omitted: 'Diff limit reached. Open this file separately.',
})[file.kind] || (file.before === 0 || file.after === 0 ? 'Empty file' : 'Only line endings changed');

export function unifiedComparison({ from, to, entry, files }) {
  let out = entry ? unifiedDiff(...entry, `v${from}`, `v${to}`) : '';
  for (const file of files) {
    const { path, status, before, after, lines } = file;
    const size = (n) => n == null ? '—' : `${n} B`;
    out += `${status} ${path} (${size(before)} → ${size(after)})\n`;
    if (entry && path === ENTRY) continue;
    const diff = lines && unifiedDiff(...lines, before == null ? '/dev/null' : `v${from}/${path}`, after == null ? '/dev/null' : `v${to}/${path}`);
    out += diff || fileMessage(file) + '\n';
  }
  return out;
}
