// Markdown notes, Quartz/Obsidian style: frontmatter, [[wikilinks]] that resolve to
// Markdown or HTML pages on this server, callouts (> [!note]), ==highlights==, heading
// anchors, and a reading-page template with backlinks. Rendering uses `marked`
// (GitHub-flavoured Markdown); everything Quartz-specific is ours, below.
import { Marked, Renderer } from 'marked';
import { PAGE_EXT_RE } from './config.js';
import { highlight } from './highlight.js';
import { isPagePath, linkPath, pageUrl } from './paths.js';
import { concept, conceptTags, conceptType, frontmatter, pathFields } from './okf.js';
import { escapeHtml as esc } from './text.js';

export const MARKDOWN_RE = /\.(md|markdown)$/i;
export const isMarkdown = (slug) => MARKDOWN_RE.test(slug);

/**
 * A note's file name → its page name: "Weekly Review.md" → "Weekly-Review.md" (as Quartz slugs
 * paths). Letters and digits of any script stay: "Über uns.md" → "Über-uns.md".
 */
export function noteSlug(fileName) {
  return fileName.trim().normalize('NFC').replace(/\s+/g, '-').replace(/[^\p{L}\p{N}\p{M}._-]/gu, '').replace(/^[^\p{L}\p{N}]+/u, '').replace(/-+/g, '-');
}

/** A note's folder path and file name → its page name, the way Quartz paths become slugs: "plugins/Back links.md" → "plugins-Back-links.md". */
export const notePathSlug = (rel) => rel.split('/').map((p) => noteSlug(p)).filter(Boolean).join('-');

/**
 * The page `sync` makes of the file at `rel` in the folder it syncs: Quartz's path slug
 * ("plugins/Backlinks.md" → "plugins-Backlinks.md"), except that a folder's index.md is the
 * folder's page ("features/index.md" → "features.md").
 */
export function syncedSlug(rel) {
  const parts = rel.split('/');
  return /^index\.(md|markdown)$/i.test(parts.at(-1)) && parts.length > 1 ? `${notePathSlug(parts.slice(0, -1).join('/'))}.md` : notePathSlug(rel);
}

/** The folder whose index note this is ("features/index.md" → "features"), which [[features]] means; else null. */
export const indexFolder = (path) => path.match(/^(.+)\/index\.(?:md|markdown)$/i)?.[1] ?? null;

/**
 * The bare name [[wikilinks]] find a page by, lowercase: its file name without the
 * extension ("notes/Plan.md" → "plan"), or for an index note its folder's ("guide/topics/index.md" → "topics").
 */
export const pageNameKey = (path) => (indexFolder(path) ?? path).split('/').at(-1).replace(PAGE_EXT_RE, '').toLowerCase();

/**
 * A wikilink target as the links table keeps it: "Weekly Review" → "Weekly-Review", and a
 * folder path keeps its folders: "plugins/Back links" → "plugins/Back-links". '' if nothing's left.
 */
export function linkName(target) {
  const t = target.trim().replace(/^\/+|\/+$/g, '');
  return t.includes('/') ? t.split('/').map((p) => noteSlug(p)).filter(Boolean).join('/') : noteSlug(t);
}

/**
 * The page names a link (as linkName gives it) may mean, most specific first:
 * "plugins/Backlinks" → ["plugins-Backlinks", "Backlinks"]; "Weekly-Review" → ["Weekly-Review"].
 * The bare file name is the fallback Quartz calls "shortest path". A link kept as a JSON
 * list of names (see noteLinks) may mean any of them; anything else starting with "[" is
 * just a name, one no page has.
 */
export function linkCandidates(name) {
  const one = (n) => (n.includes('/') ? [n, syncedSlug(n), n.replace(/\//g, '-'), n.slice(n.lastIndexOf('/') + 1)] : [n]);
  let names = [name];
  if (name.startsWith('[')) {
    try {
      const list = JSON.parse(name);
      if (Array.isArray(list) && list.length && list.every((n) => typeof n === 'string' && n)) names = list;
    } catch { /* a name, as written */ }
  }
  return [...new Set(names.flatMap(one))];
}

/** A wikilink target → the page name(s) it may mean, most specific first (see linkCandidates). */
export const wikiTargets = (target) => linkCandidates(linkName(target));
export function wikiCandidates(target, path = '') {
  const name = linkName(target);
  return !name.includes('/') && path.includes('/') ? [linkPath(name, path), name] : [name];
}
const wikiKey = names => names.length === 1 ? names[0] : JSON.stringify(names);
export const wikiTarget = (target) => wikiTargets(target)[0];

/** decodeURIComponent, or the text as it is when it isn't valid percent-encoding ("100%.md"). */
export function safeDecode(s) {
  try { return decodeURIComponent(s); } catch { return s; }
}

// Paths the server answers itself: a link to one of them isn't a link to a page. /docs.md
// is the Docs page's Markdown, not a note.
const SERVER_PATH_RE = /^\/((api|assets|v|review|history|gallery|graph|stats|docs|account|_static)(\/|$)|docs\.md$)/;

/**
 * A Markdown link's href → { name, hash } when it points at a page here, else null.
 * "/pages/x.md" and a bare "other" or "./other.md" name a page; a path to a file of the
 * folder the note was synced from ("../finance/profile.md", "/finance/profile.md", from
 * where the note lives, `path`) names the page sync made of that file ("finance-profile.md").
 * A path from the top ("/tables/orders.md") starts at the folder the note's source folder
 * was published under (`root`, see publishedRoot), as it does in that folder; `alt` is then
 * the same path read from the server's top, for a link that was written as an address here.
 * Images, other sites and the server's own paths aren't pages.
 */
export function pageHref(href, path = '', root = '') {
  const at = href.search(/[?#]/);
  const hash = at === -1 ? '' : href.slice(at).replace(/^\?[^#]*/, '');
  let h = safeDecode(at === -1 ? href : href.slice(0, at));
  if (!h || /^[a-z][a-z0-9+.-]*:|^\/\//i.test(h) || ASSET_RE.test(h) || SERVER_PATH_RE.test(h)) return null;
  if (h.startsWith('/pages/')) return isPagePath(h.slice(7)) ? { name: h.slice(7), hash } : null; // a page's name, so not /pages/[x
  const bare = h.replace(/^\.?\//, '');
  if (!bare.includes('/') && !PAGE_EXT_RE.test(bare)) { // a name, found as a URL would find it; a data.csv isn't one
    return bare && !/\.[A-Za-z0-9]{1,8}$/.test(bare) ? { name: noteSlug(bare), hash } : null;
  }
  if (!PAGE_EXT_RE.test(h)) return null; // a folder, or some other file
  // A file's path: from the folder the note is in, or from the top for "/finance/profile.md".
  const fromTop = h.startsWith('/');
  const parts = fromTop ? [] : path.split('/').slice(0, -1);
  for (const p of h.split('/')) {
    if (p === '..') parts.pop();
    else if (p && p !== '.') parts.push(p);
  }
  const name = parts.map(noteSlug).filter(Boolean).join('/');
  if (!name) return null;
  return fromTop && root ? { name: `${root}/${name}`, alt: name, hash } : { name, hash };
}

/**
 * The folder a synced note's source folder was published under: "catalog" for the page
 * "catalog/tables/orders.md" made of the file "tables/orders.md" (`sync --folder catalog`).
 * '' when it was published at the top, or the page didn't come from a folder.
 */
export function publishedRoot(pagePath, sourcePath) {
  const tail = (sourcePath || '').split('/').map(noteSlug).filter(Boolean).join('/');
  if (!tail || pagePath.length <= tail.length + 1) return '';
  return pagePath.toLowerCase().endsWith(`/${tail.toLowerCase()}`) ? pagePath.slice(0, -(tail.length + 1)) : '';
}

/** Heading text → anchor id; the same rule the contents sidebar uses, so #links agree. */
export const headingId = (text) =>
  text.toLowerCase().normalize('NFKD').replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-|-$/g, '').slice(0, 60) || 'section';

// --- frontmatter --------------------------------------------------------------------
/**
 * The YAML subset notes actually use: `key: value`, `key: [a, b]`, and block lists
 * (`key:` then `  - a`). Quoted strings, numbers and true/false are understood;
 * anything fancier is kept as a string. Returns { data, body }.
 */
export function parseFrontmatter(md) {
  const m = md.match(/^﻿?---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/);
  if (!m) return { data: {}, body: md };
  const data = {};
  let listKey = null;
  const scalar = (v) => {
    v = v.trim();
    if (/^(['"]).*\1$/.test(v)) return v.slice(1, -1);
    if (v === 'true' || v === 'false') return v === 'true';
    if (/^-?\d+(\.\d+)?$/.test(v)) return Number(v);
    return v;
  };
  for (const raw of m[1].split(/\r?\n/)) {
    if (!raw.trim() || raw.trim().startsWith('#')) continue;
    const item = raw.match(/^\s*-\s+(.*)$/);
    if (item && listKey) { data[listKey].push(scalar(item[1])); continue; }
    const kv = raw.match(/^([A-Za-z0-9_-]+)\s*:\s*(.*)$/);
    if (!kv) continue;
    const [, key, value] = kv;
    if (value === '') { data[key] = []; listKey = key; continue; }
    listKey = null;
    data[key] = /^\[.*\]$/.test(value.trim())
      ? value.trim().slice(1, -1).split(',').map(scalar).filter((x) => x !== '')
      : scalar(value);
  }
  return { data, body: md.slice(m[0].length) };
}

/** Frontmatter tags in either form ("a, b", [a, b], a list), without leading #. */
export function noteTags(data) {
  // A concept's scalar `tags` is one tag, never split at commas (OKF §11.2).
  if (conceptType(data) && data.tags != null && !Array.isArray(data.tags)) return conceptTags(data).map((x) => x.replace(/^#/, '')).filter(Boolean);
  const t = data.tags ?? data.tag ?? [];
  return (Array.isArray(t) ? t : String(t).split(/[,\s]+/)).map((x) => String(x).replace(/^#/, '').trim()).filter(Boolean);
}

/**
 * The Markdown with its code blanked out, line for line: fenced blocks, and `inline spans`
 * unless `inline` is false. A `# comment` in a shell block isn't a heading, and
 * `df[["a","b"]]` isn't a wikilink.
 */
function withoutCode(md, { inline = true } = {}) {
  let fence = null;
  return md.split('\n').map((line) => {
    const m = line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
    if (fence) {
      if (m && m[1][0] === fence[0] && m[1].length >= fence.length && !m[2].trim()) fence = null;
      return '';
    }
    if (m && !(m[1][0] === '`' && m[2].includes('`'))) { fence = m[1]; return ''; }
    return inline ? line.replace(/(`+)(?!`)[^]*?[^`]\1(?!`)/g, '') : line;
  }).join('\n');
}

/** Title: frontmatter, else the first # heading (outside code), else the file name. */
export function noteTitle(data, body, slug) {
  if (data.title) return String(data.title);
  const h1 = withoutCode(body, { inline: false }).match(/^#\s+(.+?)\s*#*\s*$/m);
  return h1 ? h1[1].replace(/\[\[([^\]|]+)\|?([^\]]*)\]\]/g, (_, a, b) => b || a) : slug.split('/').at(-1).replace(MARKDOWN_RE, '').replace(/-/g, ' ');
}

const WIKILINK_RE = /!?\[\[([^\]|#]+)(?:#[^\]|]*)?(?:\|[^\]]*)?\]\]/g;
const MD_LINK_RE = /\]\(\s*([^)\s]+)(?:\s+"[^"]*")?\s*\)/g; // the href of [text](href "title") and ![alt](src)
export const assetName = (s) => s.split('/').pop().trim().replace(/\s+/g, '-'); // as assets are named: "img/My Photo.png" → "My-Photo.png"

/** The images and PDFs a page points at by URL: "/assets/chart.png" → "chart.png". */
export const assetPaths = (text) => [...text.matchAll(/\/assets\/([^"'\s?#)<>]+)/g)].map((m) => assetName(safeDecode(m[1]))).filter((n) => ASSET_RE.test(n));

/** The images and PDFs a note shows or links to, by asset name: embeds, Markdown images and links, /assets/ URLs; not in code. */
export function noteAssets(md) {
  const body = withoutCode(parseFrontmatter(md).body);
  const out = new Set(assetPaths(body));
  for (const m of body.matchAll(WIKILINK_RE)) if (ASSET_RE.test(m[1].replace(/\\$/, '').trim())) out.add(assetName(m[1].replace(/\\$/, '')));
  for (const m of body.matchAll(MD_LINK_RE)) {
    const h = safeDecode(m[1].split(/[?#]/)[0]);
    if (ASSET_RE.test(h) && !/^[a-z][a-z0-9+.-]*:|^\/\//i.test(h)) out.add(assetName(h));
  }
  return [...out];
}

/**
 * Every page a note links to, once each: its wikilinks as linkName gives them
 * ("Launch-Plan", "plugins/Backlinks"), and its Markdown links to pages here (pageHref,
 * from where the note lives: `path`, under `root`). A concept's path fields that name a
 * page (`superseded_by`, a source in its bundle; OKF §6.4) are links too. Links in code, to
 * images and to tags don't count.
 */
export function noteLinks(md, { path = '', root = '' } = {}) {
  const body = withoutCode(parseFrontmatter(md).body);
  const out = new Set();
  for (const m of body.matchAll(WIKILINK_RE)) {
    const target = m[1].replace(/\\$/, '');
    if (!ASSET_RE.test(target) && !/^tags\//i.test(target.trim())) {
      const names = wikiCandidates(target, path);
      out.add(wikiKey(names));
    }
  }
  const add = (href) => {
    const page = pageHref(href, path, root);
    if (page) out.add(page.alt ? JSON.stringify([page.name, page.alt]) : page.name);
  };
  for (const m of body.matchAll(MD_LINK_RE)) add(m[1]);
  const data = frontmatter(md);
  if (conceptType(data, path)) for (const value of pathFields(data)) add(value);
  return [...out].filter(Boolean);
}

// --- rendering ---------------------------------------------------------------------
const CALLOUTS = { note: 'Note', info: 'Info', tip: 'Tip', hint: 'Tip', important: 'Important', success: 'Success', check: 'Success',
  done: 'Success', question: 'Question', help: 'Question', faq: 'Question', warning: 'Warning', caution: 'Warning',
  attention: 'Warning', failure: 'Failure', fail: 'Failure', missing: 'Failure', danger: 'Danger', error: 'Danger', bug: 'Bug',
  example: 'Example', quote: 'Quote', cite: 'Quote', abstract: 'Summary', summary: 'Summary', tldr: 'Summary', todo: 'To do' };

/**
 * Markdown → HTML. `resolve(target)` turns a page name into { url, exists } (or null);
 * missing targets render as dashed "not yet written" links, like Quartz.
 */
export const ASSET_RE = /\.(png|jpe?g|gif|webp|avif|svg|pdf)$/i;

/**
 * Markdown → HTML. `resolve(name)` → { url, exists } finds pages; `asset(name)` →
 * { src, mime } finds images/PDFs (src may be a data: URI). Missing pages render as
 * dashed "not yet written" links, like Quartz; missing images as a muted note. Markdown
 * links to pages go to their page's URL, read from where the note lives (`path`, under
 * `root`: see pageHref), so "../finance/profile.md" and "/finance/profile.md" work as they
 * do in the folder it came from. Footnotes ([^label] and "[^label]: text") are numbered
 * and listed at the end; one whose label is the `id` of a frontmatter source links to it.
 */
export function renderMarkdown(md, { resolve = () => null, resolveWiki, asset = () => null, title, path = '', root = '' } = {}) {
  let { body } = parseFrontmatter(md);
  const pageUrlOf = (href) => {
    const page = pageHref(href, path, root);
    if (!page) return null;
    const hit = resolveWiki && page.alt ? resolveWiki(wikiKey([page.name, page.alt]))
      : resolve(page.name) ?? (page.alt ? resolve(page.alt) : null);
    return (hit?.url ?? pageUrl(page.name)) + page.hash;
  };
  // Footnotes: the labels defined anywhere in the note, the order they are first cited in,
  // and each definition's HTML once drawn.
  const notes = { defined: new Set(), cited: [], html: new Map() };
  const noteId = (label) => headingId(label);
  // Notes often open with their title as a # heading; the page already shows the title.
  const first = body.match(/^\s*#\s+(.+?)\s*#*\s*(?:\r?\n|$)/);
  if (title && first && first[1].trim().toLowerCase() === title.trim().toLowerCase()) body = body.slice(first[0].length);
  const marked = new Marked({ gfm: true });
  marked.use({
    extensions: [
      {
        name: 'wikilink',
        level: 'inline',
        start: (src) => src.match(/!?\[\[/)?.index,
        tokenizer(src) {
          const m = src.match(/^(!?)\[\[([^\]|#]+)(#[^\]|]*)?(?:\|([^\]]*))?\]\]/);
          // Inside tables, Obsidian/Quartz write the pipe escaped: [[pic.png\|800]].
          if (m) return { type: 'wikilink', raw: m[0], embed: !!m[1], target: m[2].trim().replace(/\\$/, ''), heading: m[3]?.slice(1).trim(), alias: m[4]?.trim() };
          return undefined;
        },
        renderer(t) {
          if (ASSET_RE.test(t.target)) return assetHtml(t.target, t.alias, t.embed);
          // [[tags/plugin/emitter]] → Quartz's tag page → here, the home page filtered by that tag.
          if (/^tags\//i.test(t.target)) {
            const tag = t.target.slice(5).toLowerCase().replace(/[\s_/]+/g, '-').replace(/[^a-z0-9-]/g, '');
            return `<a class="tag" href="/?category=${encodeURIComponent(tag)}" target="_top">${esc(t.alias || `#${tag}`)}</a>`;
          }
          const text = esc(t.alias || (t.heading ? `${t.target} › ${t.heading}` : t.target.split('/').pop()));
          const names = wikiCandidates(t.target, path);
          // The Store resolves the whole ordered set under the same key as
          // noteLinks. Standalone renderers still receive individual names.
          const hit = resolveWiki ? resolveWiki(wikiKey(names)) : names.map(resolve).find((h) => h?.exists);
          if (t.embed) return `<a class="embed" href="${esc(hit?.url ?? '#')}" title="Embedded notes show as links">↪ ${text}</a>`;
          if (!hit?.exists) return `<a class="wikilink missing" title="Not written yet">${text}</a>`;
          return `<a class="wikilink" href="${esc(hit.url)}${t.heading ? `#${headingId(t.heading)}` : ''}">${text}</a>`;
        },
      },
      {
        name: 'highlight',
        level: 'inline',
        start: (src) => src.indexOf('=='),
        tokenizer(src) {
          const m = src.match(/^==(?=\S)([\s\S]*?\S)==/);
          if (m) return { type: 'highlight', raw: m[0], tokens: this.lexer.inlineTokens(m[1]) };
          return undefined;
        },
        renderer(t) { return `<mark>${this.parser.parseInline(t.tokens)}</mark>`; },
      },
      {
        // "[^label]: text", with indented lines continuing it. Drawn at the end of the note.
        name: 'footnoteDef',
        level: 'block',
        start: (src) => src.match(/^ {0,3}\[\^[^\]\s]+\]:/m)?.index,
        tokenizer(src) {
          const m = src.match(/^ {0,3}\[\^([^\]\s]+)\]:[ \t]*([^\n]*(?:\n(?: {2,}|\t)[^\n]+)*)(?:\n+|$)/);
          if (!m) return undefined;
          notes.defined.add(m[1]);
          const token = { type: 'footnoteDef', raw: m[0], label: m[1], tokens: [] };
          this.lexer.inline(m[2].replace(/\n[ \t]+/g, ' ').trim(), token.tokens);
          return token;
        },
        renderer(t) {
          if (!notes.html.has(t.label)) notes.html.set(t.label, this.parser.parseInline(t.tokens));
          return '';
        },
      },
      {
        name: 'footnoteRef',
        level: 'inline',
        start: (src) => src.indexOf('[^'),
        tokenizer(src) {
          const m = src.match(/^\[\^([^\]\s]+)\]/);
          // Blocks are read before inline text, so every definition is known by now.
          if (m && notes.defined.has(m[1])) return { type: 'footnoteRef', raw: m[0], label: m[1] };
          return undefined;
        },
        renderer(t) {
          const first = !notes.cited.includes(t.label);
          if (first) notes.cited.push(t.label);
          const n = notes.cited.indexOf(t.label) + 1, id = noteId(t.label);
          return `<sup class="footnote-ref"><a href="#fn-${esc(id)}"${first ? ` id="fnref-${esc(id)}"` : ''} aria-label="Footnote ${n}">${n}</a></sup>`;
        },
      },
    ],
    renderer: {
      // Relative images point at uploaded assets, found by file name.
      image({ href, title: t, text }) {
        if (!/^[a-z][a-z0-9+.-]*:|^\/\//i.test(href)) {
          const name = safeDecode(href.split(/[?#]/)[0]).split('/').pop();
          if (ASSET_RE.test(name)) return assetHtml(name, text, true, t);
        }
        return `<img src="${esc(href)}" alt="${esc(text)}"${t ? ` title="${esc(t)}"` : ''}>`;
      },
      // A link to a page here goes to that page's URL (the default renderer draws it).
      link(token) {
        token.href = pageUrlOf(token.href) ?? token.href;
        return false;
      },
      // Code blocks get the same highlighting as notebook code (src/highlight.js).
      code({ text, lang }) {
        const l = (lang || '').trim().split(/\s+/)[0];
        return `<pre tabindex="0"><code${l ? ` class="language-${esc(l)}"` : ''}>${highlight(text, l)}</code></pre>\n`;
      },
      table(token) {
        return Renderer.prototype.table.call(this, token).replace(/^<table>/, '<table tabindex="0">');
      },
      heading({ tokens, depth }) {
        const inner = this.parser.parseInline(tokens);
        const plain = inner.replace(/<[^>]+>/g, '').replace(/&[a-z#0-9]+;/gi, ' ');
        return `<h${depth} id="${headingId(plain)}">${inner}</h${depth}>\n`;
      },
      // Obsidian/Quartz callouts: "> [!warning] Title" (with + or - for folding).
      blockquote({ tokens }) {
        const inner = this.parser.parse(tokens);
        const m = inner.match(/^<p>\[!([A-Za-z-]+)\]([+-]?)[ \t]*([^\n<]*)(\n|<\/p>\n?)/);
        if (!m) return `<blockquote>\n${inner}</blockquote>\n`;
        const type = m[1].toLowerCase(), kind = CALLOUTS[type] ? type : 'note';
        const title = m[3].trim() || CALLOUTS[type] || m[1];
        const rest = m[4] === '\n' ? `<p>${inner.slice(m[0].length)}` : inner.slice(m[0].length);
        const body = rest.trim() ? `<div class="callout-body">${rest}</div>` : '';
        const tag = m[2] ? 'details' : 'div', head = m[2] ? 'summary' : 'div';
        return `<${tag} class="callout callout-${esc(kind)}"${m[2] === '+' ? ' open' : ''}><${head} class="callout-title">${title}</${head}>${body}</${tag}>\n`;
      },
    },
  });
  const html = marked.parse(body);
  if (!notes.cited.length) return html;
  // A footnote labelled with a source's id is that source's (OKF §5.1): it links to it.
  const sources = new Map((concept(frontmatter(md) ?? {}, { path })?.sources ?? []).filter((s) => s.id).map((s) => [s.id, s]));
  const sourceLink = (label) => {
    const src = sources.get(label);
    const url = src && (/^https?:\/\//i.test(src.resource) ? src.resource : pageUrlOf(src.resource));
    return url ? ` <a class="footnote-source" href="${esc(url)}"${/^https?:/i.test(url) ? ' rel="noopener noreferrer"' : ''}>source</a>` : '';
  };
  const items = notes.cited.map((label) => {
    const id = noteId(label);
    return `<li id="fn-${esc(id)}">${notes.html.get(label) ?? ''}${sourceLink(label)} <a class="footnote-back" href="#fnref-${esc(id)}" aria-label="Back to the text">↩</a></li>`;
  });
  return `${html}<section class="footnotes" aria-label="Footnotes"><ol>${items.join('')}</ol></section>\n`;

  // An embedded image (sized by "800" or "800x600" after the pipe), or a link to a PDF.
  function assetHtml(name, alias, embed, imgTitle) {
    const a = asset(name);
    const label = esc(alias && !/^\d+(x\d+)?$/.test(alias) ? alias : name.split('/').pop());
    if (!a) return `<span class="embed missing" title="Not uploaded">${label}</span>`;
    if (!embed || a.mime === 'application/pdf') return `<a href="${esc(a.url)}" target="_top">${label}</a>`;
    const [w, h] = (alias?.match(/^(\d+)(?:x(\d+))?$/) || []).slice(1);
    return `<img src="${esc(a.src)}" alt="${label}"${w ? ` width="${w}"` : ''}${h ? ` height="${h}"` : ''}${imgTitle ? ` title="${esc(imgTitle)}"` : ''} loading="lazy">`;
  }
}

/** Plain text for search and diffs: the source minus frontmatter, one line per line. */
export function noteLines(md) {
  return parseFrontmatter(md).body.split(/\r?\n/).map((l) => l.trimEnd()).filter((l) => l.trim());
}
