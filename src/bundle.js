// A published folder is one prebuilt static site. Paths are relative to its index.html.
import { createHash } from 'node:crypto';
import { ASSET_TYPES, MAX_BODY_BYTES } from './config.js';
import { ApiError } from './text.js';

export const MAX_BUNDLE_FILES = 512;
export const MAX_FILE_READ = 64 * 1024;
export const MAX_FILE_LIST = 100;
export const MAX_BUNDLE_NOTE_BYTES = 1024;
const types = {
  ...ASSET_TYPES, html: 'text/html', htm: 'text/html', css: 'text/css', js: 'text/javascript', mjs: 'text/javascript',
  json: 'application/json', geojson: 'application/geo+json', map: 'application/json', wasm: 'application/wasm',
  txt: 'text/plain', csv: 'text/csv', xml: 'application/xml', ico: 'image/x-icon',
  woff: 'font/woff', woff2: 'font/woff2', ttf: 'font/ttf', otf: 'font/otf', webmanifest: 'application/manifest+json',
  mp3: 'audio/mpeg', mp4: 'video/mp4', webm: 'video/webm', ogg: 'audio/ogg', vtt: 'text/vtt',
};
export function bundleMime(path) {
  const extension = path.split('.').pop().toLowerCase();
  const type = Object.hasOwn(types, extension) ? types[extension] : 'application/octet-stream';
  return type.startsWith('text/') ? type + '; charset=utf-8' : type;
}

export function decodeBundle(bytes) {
  let input;
  try { input = JSON.parse(bytes); } catch { throw new ApiError(400, 'send a JSON object containing files'); }
  if (!Array.isArray(input?.files) || !input.files.length || input.files.length > MAX_BUNDLE_FILES) {
    throw new ApiError(400, `give 1–${MAX_BUNDLE_FILES} files including index.html`);
  }
  const files = new Map();
  for (const file of input.files) {
    const { path, base64 } = file ?? {};
    checkPath(path, files);
    files.set(path, fromBase64(path, base64));
  }
  if (!files.get('index.html')?.length) throw new ApiError(400, 'the folder needs a nonempty index.html at its root');
  return files;
}

export function checkPath(path, files) {
  if (typeof path !== 'string' || !path.isWellFormed() || path.length > 1024 || !path.split('/').every((p) =>
    p.length && !p.startsWith('.') && p !== 'node_modules' && !/[\\\u0000-\u001f\u007f]/u.test(p))) {
    throw new ApiError(400, 'use relative file paths without hidden or parent directories, backslashes or node_modules');
  }
  if (files?.has(path)) throw new ApiError(400, `duplicate bundle path: ${path}`);
}

function fromBase64(path, base64) {
  if (typeof base64 !== 'string') throw new ApiError(400, `missing base64 data for ${path}`);
  const data = Buffer.from(base64, 'base64');
  if (data.toString('base64') !== base64) throw new ApiError(400, `invalid base64 data for ${path}`);
  return data;
}

/**
 * The files a page made from a type keeps beside its page (a trace's full tool output, say):
 * `list` is [{ path, text }] or [{ path, base64 }], served next to the page so it can fetch
 * them by relative URL. Returns the version's bundle, with `doc` as its index.html, or null
 * when `list` is absent (the new version then keeps the files the last one had).
 */
export function typedFiles(list, doc) {
  if (list == null) return null;
  if (!Array.isArray(list) || list.length > MAX_BUNDLE_FILES - 1) throw new ApiError(400, `files is a list of at most ${MAX_BUNDLE_FILES - 1} {path, text} or {path, base64}`);
  const files = new Map([['index.html', doc]]);
  for (const file of list) {
    const { path, text, base64 } = file ?? {};
    checkPath(path, files);
    files.set(path, typeof text === 'string' ? Buffer.from(text, 'utf8') : fromBase64(path, base64));
  }
  return files;
}

/** Format a bounded slice. Read one extra byte to tell whether a UTF-8 character
 * crosses the end. A caller can always request base64 for an exact byte range. */
export function fileSlice(file, bytes, offset, limit, encoding) {
  const binary = encoding === 'base64' || (encoding === 'auto' && !/^(text\/|application\/(json|geo\+json|manifest\+json|xml)|image\/svg\+xml)/.test(file.mime));
  let end = Math.min(bytes.length, limit);
  let content;
  if (!binary) {
    while (end > 0 && (bytes[end] & 0xc0) === 0x80) end--;
    const text = bytes.subarray(0, end).toString('utf8');
    if ((end || !bytes.length) && Buffer.from(text).equals(bytes.subarray(0, end))) content = { encoding: 'utf8', text };
    else if (encoding === 'utf8') throw new ApiError(400, 'invalid UTF-8 or offset inside a character. Use the previous next_offset or request base64');
  }
  if (!content) {
    end = Math.min(bytes.length, limit);
    content = { encoding: 'base64', base64: bytes.subarray(0, end).toString('base64') };
  }
  const next = offset + end;
  return { ...file, ...content, offset, bytes_read: end, truncated: next < file.size, next_offset: next < file.size ? next : null };
}

/** A literal match must identify exactly one place in the original file. No
 * regular expressions, replacement tokens or newline normalization. */
function editText(path, bytes, oldText, newText) {
  if (typeof oldText !== 'string' || !oldText || !oldText.isWellFormed() || typeof newText !== 'string' || !newText.isWellFormed()) {
    throw new ApiError(400, `${path}: edit needs nonempty old_text and a string new_text`);
  }
  const text = bytes.toString('utf8');
  if (!Buffer.from(text).equals(bytes) || text.includes('\0')) throw new ApiError(400, `${path}: edit needs UTF-8 text. Replace binary files with base64`);
  const at = text.indexOf(oldText);
  if (at < 0 || text.indexOf(oldText, at + 1) !== -1) {
    throw new ApiError(409, `${path}: old_text ${at < 0 ? 'was not found' : 'matches more than once'}. Read the file and include enough surrounding text for one match`,
      { code: at < 0 ? 'no_match' : 'ambiguous_match', path });
  }
  return Buffer.from(text.slice(0, at) + newText + text.slice(at + oldText.length));
}

/** Validate a patch against one immutable manifest. Load bytes only for an
 * in-file edit. An absent entry in writes means inherit, null means remove. */
export function planBundleChanges(files, changes, read) {
  if (!Array.isArray(changes) || !changes.length || changes.length > MAX_BUNDLE_FILES) {
    throw new ApiError(400, `give 1–${MAX_BUNDLE_FILES} changes, one per path`);
  }
  const existing = new Map(files.map((f) => [f.path, f]));
  const writes = new Map(), changed = [];
  let count = files.length, total = files.reduce((sum, f) => sum + f.size, 0);
  for (const change of changes) {
    const { op, path, text, base64, old_text, new_text, if_sha256 } = change ?? {};
    checkPath(path, writes);
    const before = existing.get(path);
    const fields = ['op', 'path'];
    if (op !== 'add') fields.push('if_sha256');
    if (op === 'edit') fields.push('old_text', 'new_text');
    else if (op === 'add' || op === 'replace') fields.push('text', 'base64');
    else if (op !== 'delete') throw new ApiError(400, `${path}: op must be add, replace, edit or delete`);
    if (Object.keys(change).some((k) => !fields.includes(k))) throw new ApiError(400, `${path}: ${op} accepts only ${fields.join(', ')}`);
    if (op === 'add' && before) throw new ApiError(409, `${path} already exists. Read it before using replace or edit`, { code: 'file_exists', path });
    if (op !== 'add' && !before) throw new ApiError(404, `no such file: ${path}. Check list_bundle_files or use add for a new path`, { code: 'file_not_found', path });
    if (if_sha256 !== undefined) {
      if (typeof if_sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(if_sha256)) throw new ApiError(400, `${path}: if_sha256 must be the 64 lowercase hex digits from the manifest`);
      if (before.sha256 !== if_sha256) throw new ApiError(409, `${path} has a different hash. Read the current file before editing`, { code: 'hash_conflict', path, sha256: before.sha256 });
    }
    let data = null;
    if (op === 'edit') data = editText(path, read(path), old_text, new_text);
    else if (op !== 'delete') {
      if ((text === undefined) === (base64 === undefined)) throw new ApiError(400, `${path}: give exactly one of text or base64`);
      if (text !== undefined && (typeof text !== 'string' || !text.isWellFormed())) throw new ApiError(400, `${path}: text must be a Unicode string`);
      data = text === undefined ? fromBase64(path, base64) : Buffer.from(text);
    }
    if (path === 'index.html' && !data?.length) throw new ApiError(400, 'keep a nonempty index.html at the root of the bundle');
    const sha256 = data && createHash('sha256').update(data).digest('hex');
    if (sha256 === before?.sha256) throw new ApiError(400, `${path}: no change. Omit this path or check whether the edit was already published`);
    writes.set(path, data);
    total += (data?.length ?? 0) - (before?.size ?? 0);
    count += op === 'add' ? 1 : op === 'delete' ? -1 : 0;
    changed.push({ op, path, size: data?.length ?? null, sha256 });
  }
  if (count > MAX_BUNDLE_FILES) throw new ApiError(400, `a bundle holds at most ${MAX_BUNDLE_FILES} files including index.html`);
  if (total > MAX_BODY_BYTES) throw new ApiError(413, `the resulting bundle exceeds ${MAX_BODY_BYTES} bytes. Reduce its size before publishing`);
  return { writes, changed, file_count: count, total_bytes: total };
}
