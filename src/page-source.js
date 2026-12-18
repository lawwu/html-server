// Offsets count UTF-16 code units. Each response can be encoded independently.
// Byte positions are private to the storage layer.
import { MAX_BODY_BYTES } from './config.js';
import { ApiError } from './text.js';
import { typeDefinition, typedContent } from './types.js';

export const MAX_SOURCE_CHARS = 200_000;
const STEP = 64 * 1024;

// Record sparse [UTF-16 offset, byte offset] pairs while publishing. Never
// index across a surrogate pair or assume malformed UTF-8 round trips. Small
// and pre-upgrade versions use the same slice semantics on the decoded entry.
export function sourceIndex(text) {
  if (text.length < STEP || text.includes('\uFFFD')) return null;
  const points = [[0, 0]];
  let bytes = 0;
  for (let start = 0; start < text.length;) {
    let end = Math.min(start + STEP, text.length);
    if (text.codePointAt(end - 1) > 0xffff) end--;
    bytes += Buffer.byteLength(text.slice(start, end));
    points.push([end, bytes]);
    start = end;
  }
  return JSON.stringify(points);
}

export function readOptions({ version, offset = 0, find, limit = find == null ? MAX_SOURCE_CHARS : 4000,
  metadata_only = false, if_sha256 }) {
  if (version != null && (!Number.isSafeInteger(version) || version < 1)) throw new ApiError(400, 'version must be a positive integer');
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > MAX_SOURCE_CHARS) {
    throw new ApiError(400, 'offset or limit out of range');
  }
  if (find != null && (typeof find !== 'string' || !find || find.length > limit || !find.isWellFormed())) {
    throw new ApiError(400, 'find must be nonempty Unicode text that fits within limit');
  }
  if (typeof metadata_only !== 'boolean') throw new ApiError(400, 'metadata_only must be boolean');
  if (if_sha256 != null && (typeof if_sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(if_sha256))) throw new ApiError(400, 'invalid if_sha256');
  return { version, offset, limit, find, metadata_only, if_sha256 };
}

function checkStart(text, i) {
  if (/[\uDC00-\uDFFF]/.test(text.charAt(i))) throw new ApiError(400, 'offset splits a character. Resume at the previous end offset');
}

// Accept an exact UTF-16 slice, including from an older server. Only context
// around a match may move forward. An explicit offset must start a character.
export function completeWindow({ html, offset, total, match }) {
  if (match == null) checkStart(html, 0);
  else if (/^[\uDC00-\uDFFF]/.test(html)) {
    html = html.slice(1);
    offset++;
  }
  if (/[\uD800-\uDBFF]$/.test(html)) html = html.slice(0, -1);
  const end = offset + html.length;
  if (end === offset && end < total) throw new ApiError(400, 'limit is too small for the next character. Use at least 2');
  return { offset, end, total, match, truncated: offset > 0 || end < total, html };
}

export function textSlice(text, { offset = 0, limit = MAX_SOURCE_CHARS } = {}) {
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > text.length) throw new ApiError(400, 'offset or limit out of range');
  return completeWindow({ html: text.slice(offset, offset + limit), offset, total: text.length });
}

// read(start, length) returns a byte window. A literal search scans the
// entry once in bytes, decoding only the match's surroundings and the
// partial blocks needed to translate the two offsets.
export function sourceWindow({ offset, limit, find }, index, read) {
  let match, total, html;
  if (!index) {
    const text = read().toString('utf8');
    total = text.length;
    if (offset > total) throw new ApiError(400, 'offset or limit out of range');
    if (find != null) {
      checkStart(text, offset);
      match = text.indexOf(find, offset);
      if (match < 0) throw new ApiError(404, 'text not found');
      offset = Math.max(0, match - Math.floor((limit - find.length) / 2));
    }
    html = text.slice(offset, offset + limit);
  } else {
    const points = JSON.parse(index);
    total = points.at(-1)[0];
    if (offset > total) throw new ApiError(400, 'offset or limit out of range');
    let bytes;
    if (find != null) {
      bytes = read();
      const [start, byte] = points.findLast(([i]) => i <= offset);
      const [, boundary] = points.find(([i]) => i >= offset);
      const block = bytes.toString('utf8', byte, boundary);
      checkStart(block, offset - start);
      const hit = bytes.indexOf(find, byte + Buffer.byteLength(block.slice(0, offset - start)));
      if (hit < 0) throw new ApiError(404, 'text not found');
      const [i, b] = points.findLast(([, pos]) => pos <= hit);
      match = i + bytes.toString('utf8', b, hit).length;
      offset = Math.max(0, match - Math.floor((limit - find.length) / 2));
    }
    const [start, byte] = points.findLast(([i]) => i <= offset);
    const [, stop] = points.find(([i]) => i >= Math.min(total, offset + limit));
    const part = bytes ? bytes.subarray(byte, stop) : read(byte, stop - byte);
    html = part.toString('utf8').slice(offset - start, offset - start + limit);
  }
  return completeWindow({ html, offset, total, match });
}

// Shared with the MCP fallback for older servers. Match against the result
// of each preceding edit. Replacements are literal, including $ and backslashes.
export function patchSource(source, edits) {
  if (!Array.isArray(edits) || edits.length < 1 || edits.length > 50) throw new ApiError(400, 'give 1–50 edits');
  let original;
  try { original = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(source); }
  catch { throw new ApiError(400, 'page must be valid UTF-8 to patch'); }
  if (typedContent(original) || typeDefinition(original)) {
    throw new ApiError(409, 'use update_page_content or publish_page_type for a generated page');
  }
  let text = original;
  const preview = edits.map((edit, i) => {
    const { old_str: old, new_str: replacement } = edit ?? {};
    const label = 'edit ' + (i + 1) + ': ';
    if (typeof old !== 'string' || !old || !old.isWellFormed() || typeof replacement !== 'string' || !replacement.isWellFormed()) {
      throw new ApiError(400, label + 'give nonempty old_str and valid Unicode');
    }
    const offset = text.indexOf(old);
    if (offset < 0) throw new ApiError(400, label + 'no match');
    if (text.indexOf(old, offset + 1) >= 0) throw new ApiError(400, label + 'multiple matches, include more surrounding text');
    text = text.slice(0, offset) + replacement + text.slice(offset + old.length);
    if (Buffer.byteLength(text) > MAX_BODY_BYTES) throw new ApiError(413, label + 'page exceeds size limit');
    return { offset, before: old.slice(0, 500), after: replacement.slice(0, 500), shortened: Math.max(old.length, replacement.length) > 500 };
  });
  if (!text.trim() || text === original) throw new ApiError(400, 'patch would produce an empty or unchanged page');
  return { original, text, preview };
}
