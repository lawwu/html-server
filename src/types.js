// Page types: ready-made pages, each drawing a small JSON document, its content. Some ship
// with html-server (the package's types/ folder); a user makes another by publishing a type
// page: an HTML page that holds a template and its schema (buildTypePage, typeDefinition). Publishing a typed page sends only the
// content; the server writes the page: the type's template with the content set into it, as
// one self-contained HTML page. So a typed page is a page like any other (versions, diff,
// search, comments, the sandbox), and each version keeps the template it was made with.
import { Buffer } from 'node:buffer';
import { fileText, listFiles } from './files.js';
import { MAX_BODY_BYTES } from './config.js';
import { fromContent } from '../public/sheet-book.js';
import { sheetTables } from './sheet-table.js';
import { ApiError, escapeHtml } from './text.js';

const TYPE_FILE_RE = /^([a-z][a-z0-9-]*)\.json$/;
export const MAX_CONTENT_BYTES = 1024 * 1024;
let cache = null;

// A template may share code with the site: {{include slide.css}} puts in public/slide.css, and
// a module goes in as plain script. The page made from it still holds everything it needs.
const withIncludes = (template) => template.replace(/^\{\{include ([a-z-]+\.(?:css|js))\}\}$/gm,
  (_, file) => fileText(`public/${file}`).trimEnd().replace(file.endsWith('.js') ? /^export /gm : /$^/, ''));

/** [{ name, title, description, version, schema, example }], by name; read once. */
export function types() {
  if (cache) return cache;
  let files = [];
  try { files = listFiles('types').filter((f) => TYPE_FILE_RE.test(f)); } catch { /* no types folder */ }
  cache = files.sort().map((f) => {
    const name = f.match(TYPE_FILE_RE)[1];
    return { name, ...JSON.parse(fileText(`types/${f}`)), template: withIncludes(fileText(`types/${name}.html`)) };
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
 * enum, required, properties, items, minItems, maxItems, maxLength. Where a schema lists
 * properties, others are refused: a misspelt one would silently not be drawn. The error names the place.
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
  if (kind === 'object') for (const key of schema.required ?? []) if (value[key] === undefined) throw new ApiError(400, `${path}.${key} is required`);
  // An object schema without properties takes any keys (a whiteboard's Excalidraw elements).
  if (kind === 'object' && schema.properties) {
    for (const [key, v] of Object.entries(value)) {
      if (!Object.hasOwn(schema.properties, key)) {
        throw new ApiError(400, `${path}.${key} is not something this type draws; it takes ${Object.keys(schema.properties).join(', ')}`);
      }
      validateContent(v, schema.properties[key], `${path}.${key}`);
    }
  }
}

const CONTENT_RE = /<script type="application\/json" id="page-content">([\s\S]*?)<\/script>/;
// A typed page names its type: a built-in's name (slides@1), or a type page's path and the
// version of it the page was drawn with (templates/report.html@7), written as HTML text.
const TYPE_RE = /<meta name="html-server-type" content="([^"@]+)@(\d+)">/;
const CONTENT_SLOT = '<script type="application/json" id="page-content">{{content}}</script>';
const TYPE_SLOT = '<meta name="html-server-type" content="{{type}}">';
const DEFINITION_MARK = '<meta name="html-server-type-definition" content="">';
const DEFINITION_RE = /<script type="application\/json" id="page-type">([\s\S]*?)<\/script>/;
const BUILT_IN_RE = /^[a-z][a-z0-9-]*$/;
const unescapeHtml = (s) => s.replace(/&(amp|lt|gt|quot|#39);/g, (_, e) => ({ amp: '&', lt: '<', gt: '>', quot: '"', '#39': "'" })[e]);
// JSON for a script element: "<" written so nothing in it can end the script.
export const scriptJson = (value) => JSON.stringify(value).replace(/</g, '\\u003c');

/** Whether a type name is one of the server's own (slides) and not a type page's path (templates/report.html). */
export const isBuiltInName = (name) => BUILT_IN_RE.test(String(name));

/**
 * The page for this content, drawn by a type `{ name, version, schema, template, category }`:
 * its template with the content set into it. The title, description and tag are the
 * content's, so the gallery card and search read as the page does. `version: null` leaves
 * the page unmarked (a type page showing its own example).
 */
export function renderTemplate(type, content, { title = content?.title, description = content?.description ?? content?.subtitle } = {}) {
  if (content === null || typeof content !== 'object' || Array.isArray(content)) throw new ApiError(400, 'content must be a JSON object');
  validateContent(content, type.schema);
  const json = scriptJson(content);
  if (Buffer.byteLength(json) > MAX_CONTENT_BYTES) throw new ApiError(413, 'content is larger than 1 MB');
  const fill = { title: escapeHtml(String(title ?? '')), description: escapeHtml(String(description ?? '')),
    category: escapeHtml(String(content.category ?? type.category ?? '')), type: type.version == null ? '' : `${escapeHtml(type.name)}@${type.version}`, content: json,
    // A sheet's page is drawn here, as a table of its values, for readers and search alike.
    ...(type.name === 'sheet' && type.version != null ? { body: sheetTables(content) } : {}) };
  // One pass, by function, so nothing in the content is read as a placeholder or a replacement pattern.
  return Buffer.from(type.template.replace(/\{\{(title|description|category|type|content|body)\}\}/g, (slot, key) => fill[key] ?? slot));
}

/** The page for this content, drawn by one of the server's own types. */
export function renderTyped(name, content) {
  const type = typeNamed(name);
  return renderTemplate({ ...type, category: name }, content);
}

/** { type, type_version, content } of a page made from a type, or null for any other page (a type page included). */
export function typedContent(html) {
  const text = html.toString('utf8');
  if (text.includes(DEFINITION_MARK)) return null;
  const type = text.match(TYPE_RE), content = text.match(CONTENT_RE);
  if (!type || !content) return null;
  try { return { type: unescapeHtml(type[1]), type_version: Number(type[2]), content: JSON.parse(content[1]) }; } catch { return null; }
}

/** Whether this is a page of the built-in `sheet` type, with content that opens as one. */
export function isSheetPage(html) {
  if (!/<meta name="html-server-type" content="sheet@\d+">/.test(html)) return false;
  const typed = typedContent(html);
  if (typed?.type !== 'sheet') return false;
  try { fromContent(typed.content); return true; } catch { return false; }
}

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/**
 * A type page: the HTML page that is a user's own page type. It is the template drawn with
 * the definition's example, so opening it shows what the type makes (titled as the type), and it carries the
 * template and the definition `{ title, description, schema, example }` for the pages made
 * from it. Refused, saying why, if pages couldn't be made from it.
 */
export function buildTypePage({ template, definition }) {
  if (typeof template !== 'string' || !template.trim()) throw new ApiError(400, 'a type needs a template: the HTML page that draws its content');
  if (!isObject(definition)) throw new ApiError(400, 'a type needs a definition: {"title", "description", "schema", "example"}');
  const { title, description = '', schema, example } = definition;
  if (typeof title !== 'string' || !title.trim()) throw new ApiError(400, 'definition.title is required: what to call the type');
  if (typeof description !== 'string') throw new ApiError(400, 'definition.description must be a string');
  if (!isObject(schema) || schema.type !== 'object' || !isObject(schema.properties)) {
    throw new ApiError(400, 'definition.schema must describe an object: {"type": "object", "properties": {...}}');
  }
  if (!isObject(example)) throw new ApiError(400, 'definition.example is required: content that follows the schema, to show the type and to start from');
  if (template.includes(DEFINITION_MARK) || DEFINITION_RE.test(template)) throw new ApiError(400, 'the template is a type page already: send the template it was made from (types get)');
  if (!template.includes(CONTENT_SLOT)) throw new ApiError(400, `the template must hold the content where its script reads it: ${CONTENT_SLOT}`);
  if (!template.includes(TYPE_SLOT)) throw new ApiError(400, `the template must say which type a page is, in its head: ${TYPE_SLOT}`);
  const head = template.search(/<\/head>/i);
  if (head < 0) throw new ApiError(400, 'the template must be a whole HTML page, with a </head>');
  let page;
  try {
    // Titled as the type, so the gallery and search name it so; its body shows the example.
    page = renderTemplate({ name: '', version: null, schema, template, category: 'page-type' }, example, { title: title.trim(), description }).toString('utf8');
  } catch (e) {
    if (e instanceof ApiError) throw new ApiError(e.status, `the example doesn't follow the schema: ${e.message.replace(/^content/, 'example')}`);
    throw e;
  }
  const kept = scriptJson({ title: title.trim(), description, schema, example, template });
  const at = page.search(/<\/head>/i);
  const doc = Buffer.from(`${page.slice(0, at)}${DEFINITION_MARK}\n<script type="application/json" id="page-type">${kept}</script>\n${page.slice(at)}`);
  if (doc.length > MAX_BODY_BYTES) throw new ApiError(413, 'the type is too large: a type page holds its template twice, and must fit in one page');
  return doc;
}

/** { title, description, schema, example, template } of a type page, or null for any other page. */
export function typeDefinition(html) {
  const text = html.toString('utf8');
  if (!text.includes(DEFINITION_MARK)) return null;
  const kept = text.match(DEFINITION_RE);
  if (!kept) return null;
  try {
    const d = JSON.parse(kept[1]);
    if (!isObject(d) || !isObject(d.schema) || typeof d.template !== 'string') return null;
    const { title, description, schema, example, template } = d;
    return { title, description, schema, example, template };
  } catch { return null; }
}
