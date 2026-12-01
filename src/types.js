// Page types: ready-made pages that ship with html-server (the package's types/ folder),
// each drawing a small JSON document, its content. Publishing a typed page sends only the
// content; the server writes the page: the type's template with the content set into it, as
// one self-contained HTML page. So a typed page is a page like any other (versions, diff,
// search, comments, the sandbox), and each version keeps the template it was made with.
import { Buffer } from 'node:buffer';
import { fileText, listFiles } from './files.js';
import { ApiError, escapeHtml } from './text.js';

const TYPE_FILE_RE = /^([a-z][a-z0-9-]*)\.json$/;
export const MAX_CONTENT_BYTES = 1024 * 1024;
let cache = null;

/** [{ name, title, description, version, schema, example }], by name; read once. */
export function types() {
  if (cache) return cache;
  let files = [];
  try { files = listFiles('types').filter((f) => TYPE_FILE_RE.test(f)); } catch { /* no types folder */ }
  cache = files.sort().map((f) => {
    const name = f.match(TYPE_FILE_RE)[1];
    return { name, ...JSON.parse(fileText(`types/${f}`)), template: fileText(`types/${name}.html`) };
  });
  return cache;
}

/** What the API says of a type: everything but its template. */
export const typeInfo = ({ template, ...info }) => info;

export function typeNamed(name) {
  const type = types().find((t) => t.name === name);
  if (!type) throw new ApiError(404, `no page type is named '${name}'; there ${types().length === 1 ? 'is' : 'are'} ${types().map((t) => t.name).join(', ')}`);
  return type;
}

/**
 * Check content against a type's schema, a subset of JSON Schema: type (or a list of types),
 * enum, required, properties, items, minItems, maxItems, maxLength. Unknown properties are
 * refused: a misspelt one would silently not be drawn. The error names the place.
 */
export function validateContent(value, schema, path = 'content') {
  const kind = Array.isArray(value) ? 'array' : value === null ? 'null' : Number.isInteger(value) ? 'integer' : typeof value;
  const allowed = [schema.type].flat().filter(Boolean);
  if (allowed.length && !allowed.some((t) => t === kind || (t === 'number' && kind === 'integer'))) {
    throw new ApiError(400, `${path} must be ${allowed.join(' or ')}, not ${kind}`);
  }
  if (schema.enum && !schema.enum.includes(value)) throw new ApiError(400, `${path} must be one of ${schema.enum.join(', ')}`);
  if (kind === 'string' && schema.maxLength != null && value.length > schema.maxLength) throw new ApiError(400, `${path} is longer than ${schema.maxLength} characters`);
  if (kind === 'array') {
    if (schema.minItems != null && value.length < schema.minItems) throw new ApiError(400, `${path} needs at least ${schema.minItems}`);
    if (schema.maxItems != null && value.length > schema.maxItems) throw new ApiError(400, `${path} takes at most ${schema.maxItems}`);
    if (schema.items) value.forEach((v, i) => validateContent(v, schema.items, `${path}[${i}]`));
  }
  if (kind === 'object' && schema.properties) {
    for (const key of schema.required ?? []) if (value[key] === undefined) throw new ApiError(400, `${path}.${key} is required`);
    for (const [key, v] of Object.entries(value)) {
      if (!Object.hasOwn(schema.properties, key)) {
        throw new ApiError(400, `${path}.${key} is not something this type draws; it takes ${Object.keys(schema.properties).join(', ')}`);
      }
      validateContent(v, schema.properties[key], `${path}.${key}`);
    }
  }
}

const CONTENT_RE = /<script type="application\/json" id="page-content">([\s\S]*?)<\/script>/;
const TYPE_RE = /<meta name="html-server-type" content="([a-z][a-z0-9-]*)@(\d+)">/;

/**
 * The page for this content: the type's template with the content set into it. The title,
 * description and tag are the content's, so the gallery card and search read as the page does.
 * The content rides in a JSON script, where "<" is written so it can't end the script.
 */
export function renderTyped(name, content) {
  const type = typeNamed(name);
  if (content === null || typeof content !== 'object' || Array.isArray(content)) throw new ApiError(400, 'content must be a JSON object');
  validateContent(content, type.schema);
  const json = JSON.stringify(content).replace(/</g, '\\u003c');
  if (Buffer.byteLength(json) > MAX_CONTENT_BYTES) throw new ApiError(413, 'content is larger than 1 MB');
  const fill = { title: escapeHtml(String(content.title ?? '')), description: escapeHtml(String(content.description ?? content.subtitle ?? '')),
    category: escapeHtml(String(content.category ?? name)), type: `${name}@${type.version}`, content: json };
  // One pass, by function, so nothing in the content is read as a placeholder or a replacement pattern.
  return Buffer.from(type.template.replace(/\{\{(title|description|category|type|content)\}\}/g, (_, key) => fill[key]));
}

/** { type, type_version, content } of a page made from a type, or null for any other page. */
export function typedContent(html) {
  const text = html.toString('utf8');
  const type = text.match(TYPE_RE), content = text.match(CONTENT_RE);
  if (!type || !content) return null;
  try { return { type: type[1], type_version: Number(type[2]), content: JSON.parse(content[1]) }; } catch { return null; }
}
