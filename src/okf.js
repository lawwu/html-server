// Open Knowledge Format (https://okf.md, v0.3): what a Markdown note's frontmatter says when
// the note is a concept of a knowledge bundle. Reading only: its type, the asset it describes,
// where it came from, how far to trust it and whether it is still current. A note without a
// `type` is not a concept, and nothing here ever refuses a note (unknown keys, unknown types,
// missing families and odd shapes are all read as far as they go, spec §11.2).
import { parse as parseYaml } from 'yaml';

const FRONT_RE = /^﻿?---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/;
/** The two file names a bundle reserves at every level (§3.1): never concepts, whatever they contain. */
export const RESERVED_RE = /(^|\/)(index|log)\.(md|markdown)$/i;

/** A note's whole frontmatter as YAML (nested mappings and lists included), or null when it has none or it isn't a mapping. */
export function frontmatter(md) {
  const m = md.match(FRONT_RE);
  if (!m) return null;
  try {
    const data = parseYaml(m[1], { maxAliasCount: 100 });
    return data && typeof data === 'object' && !Array.isArray(data) ? data : null;
  } catch { return null; } // not YAML (or duplicate keys): the note still shows, as a plain note
}

// §11.2: null, '' and [] are the same as an absent key; one item is a list of one.
const absent = (v) => v == null || v === '' || (Array.isArray(v) && !v.length);
const list = (v) => (absent(v) ? [] : Array.isArray(v) ? v.filter((x) => !absent(x)) : [v]);
const text = (v) => (absent(v) || typeof v === 'object' ? '' : String(v).trim());
const mapping = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : null);

/**
 * A timestamp (§5): an RFC 3339 date-time with an offset, or a date alone, which is the
 * start of that day in UTC. Milliseconds since 1970, or null for anything else (a date-time
 * without an offset is not valid).
 */
export function instant(v) {
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? null : v.getTime();
  const s = text(v);
  const m = s.match(/^(\d{4}-\d{2}-\d{2})(?:[Tt ](\d{2}:\d{2}:\d{2}(?:\.\d+)?)([Zz]|[+-]\d{2}:\d{2}))?$/);
  if (!m) return null;
  const t = Date.parse(m[2] ? `${m[1]}T${m[2]}${m[3].toUpperCase()}` : `${m[1]}T00:00:00Z`);
  return Number.isNaN(t) ? null : t;
}

/** Who or what did something (§7): only `human:<id>` is a person. */
const isHuman = (actor) => /^human:./i.test(actor);

/** The `type` a note's frontmatter gives, '' when it isn't a concept (no type, or a reserved file name). */
export function conceptType(data, path = '') {
  return RESERVED_RE.test(path) ? '' : text(data?.type);
}

/**
 * What a concept says about itself beyond title, description and tags, or null when the
 * note isn't one (see conceptType). `now` decides staleness.
 * - resource: the URI of the asset it describes
 * - status: '' (stable, the default), 'draft', 'deprecated', or whatever else was written (not stable)
 * - supersededBy: a path to the concept that replaces a deprecated one
 * - generated: { by, at, time } (a v0.1 `timestamp` stands in for `at` when there is no `generated`)
 * - verified: every event with both `by` and `at`, newest first, each marked `current`
 *   (made at or after the last change to the content)
 * - tier: 'human-reviewed', 'machine-confirmed' or 'unverified', from the current events only
 * - staleAfter / stale: the instant as written, and 'stale', 'fresh' or 'malformed' (never
 *   fresh when it can't be read); null when there is none
 * - sources: [{ id, resource, title, author, usageCount, lastModified }], entries without a resource left out
 * - runtime, attestable: an Attested Computation's runtime, and whether it names an attester
 */
export function concept(data, { path = '', now = Date.now() } = {}) {
  const type = conceptType(data, path);
  if (!type) return null;
  const gen = mapping(data.generated);
  const generated = gen && text(gen.by) ? { by: text(gen.by), at: text(gen.at), time: instant(gen.at) }
    : !absent(data.timestamp) ? { by: '', at: text(data.timestamp) || isoDay(data.timestamp), time: instant(data.timestamp) } : null;
  const verified = list(data.verified).map(mapping).filter((e) => e && text(e.by) && !absent(e.at))
    .map((e) => ({ by: text(e.by), at: text(e.at) || isoDay(e.at), time: instant(e.at) }))
    // Current: at or after the last change, or there is no `generated` to compare with (§5.3).
    .map((e) => ({ ...e, current: !gen || !text(gen.by) || (e.time != null && generated.time != null && e.time >= generated.time) }))
    .sort((x, y) => (y.time ?? 0) - (x.time ?? 0));
  const current = verified.filter((e) => e.current);
  const tier = current.some((e) => isHuman(e.by)) ? 'human-reviewed' : current.length ? 'machine-confirmed' : 'unverified';
  const staleAfter = absent(data.stale_after) ? '' : text(data.stale_after) || isoDay(data.stale_after) || String(data.stale_after);
  const staleAt = absent(data.stale_after) ? null : instant(data.stale_after);
  const sources = list(data.sources).map(mapping).filter((s) => s && text(s.resource)).map((s) => ({
    id: text(s.id), resource: text(s.resource), title: text(s.title), author: text(s.author),
    usageCount: typeof s.usage_count === 'number' ? s.usage_count : null, lastModified: text(s.last_modified) || isoDay(s.last_modified),
  }));
  return {
    type,
    resource: text(data.resource),
    status: /^stable$/i.test(text(data.status)) ? '' : text(data.status),
    supersededBy: text(data.superseded_by),
    generated, verified, tier,
    staleAfter, stale: !staleAfter ? null : staleAt == null ? 'malformed' : now >= staleAt ? 'stale' : 'fresh',
    sources,
    runtime: text(data.runtime),
    attestable: !!(text(data.runtime) && text(mapping(data.attester)?.resource)),
  };
}

const isoDay = (v) => (v instanceof Date && !Number.isNaN(v.getTime()) ? v.toISOString().replace(/T00:00:00\.000Z$/, '') : '');

/** A concept's tags as the spec reads them: a list, or one scalar that is one tag (never split at commas). */
export const conceptTags = (data) => list(data?.tags).map(text).filter(Boolean);

/**
 * The path fields of a concept that may name another file of its bundle (§6.2):
 * `superseded_by`, each source's `resource`, `computation`, and the executor's and attester's.
 * (`resource` itself names the asset the concept describes, outside the bundle.) Values with a
 * URI scheme, and a source that describes a scope in words, are left out.
 */
export function pathFields(data) {
  if (!mapping(data)) return [];
  const values = [data.superseded_by, data.computation, mapping(data.executor)?.resource, mapping(data.attester)?.resource,
    ...list(data.sources).map((s) => mapping(s)?.resource)];
  return values.map(text).filter((v) => v && !/^[a-z][a-z0-9+.-]*:/i.test(v) && !/\s/.test(v) && /[./]/.test(v));
}

/** What a bundle-root index.md says about its bundle (§8.1): { okfVersion, license }, either may be ''. */
export function bundleInfo(data) {
  return { okfVersion: text(data?.okf_version), license: text(data?.license) };
}

/**
 * What a page is to the bundle it was synced with: its 'index' (a directory's listing),
 * its 'log' (history of changes), a 'concept' (a note with a type), or some other 'file'
 * (a README, a note without a type: not a concept, §3.2).
 */
export function bundleRole(path, data) {
  const reserved = path.match(RESERVED_RE);
  if (reserved) return reserved[2].toLowerCase();
  return conceptType(data, path) ? 'concept' : 'file';
}


/**
 * An index.md as the listing it is (§8): its sections, each a heading over entries. An
 * entry is a link with the text after it ("* [Orders](orders.md) - One row per order" →
 * { title, href, description }); any other line is kept as { text }. Entries before the
 * first heading sit in a section with no heading. Code blocks are left out.
 */
export function indexSections(md) {
  const body = md.replace(FRONT_RE, '');
  const sections = [];
  let fence = null;
  const current = () => sections.at(-1) ?? sections[sections.push({ heading: '', items: [] }) - 1];
  for (const raw of body.split(/\r?\n/)) {
    const f = raw.match(/^ {0,3}(`{3,}|~{3,})/);
    if (fence) { if (f && f[1][0] === fence[0] && f[1].length >= fence.length) fence = null; continue; }
    if (f) { fence = f[1]; continue; }
    const line = raw.trim();
    if (!line) continue;
    const h = line.match(/^#{1,6}\s+(.+?)\s*#*$/);
    if (h) { sections.push({ heading: h[1], items: [] }); continue; }
    const item = line.match(/^[*+-]\s+\[([^\]]+)\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)\s*(?:[-–—:]\s*)?(.*)$/);
    if (item) current().items.push({ title: item[1], href: item[2], description: item[3] });
    else current().items.push({ text: line.replace(/^[*+-]\s+/, '') });
  }
  return sections.filter((s) => s.heading || s.items.length);
}
