// A page as Markdown, for agents and anything else that reads rather than renders:
// `Accept: text/markdown` or `?format=md` on a page's address, and /llms.txt, the
// site's index in that form (llmstxt.org). A note is its own source; a notebook is its
// Markdown and code cells; an HTML page is what a reader sees of it, its headings, lists,
// links, tables and code kept, its scripts, styles and drawings left out.
import { decodeEntities } from './text.js';
import { isMarkdown } from './markdown.js';
import { isNotebook, parseNotebook, notebookMarkdown } from './notebook.js';

/** Markdown asked for: `?format=md` (or `markdown`), or an Accept header that prefers text/markdown to text/html. */
export function wantsMarkdown(query, accept = '') {
  const format = query.get('format');
  if (format) return ['md', 'markdown'].includes(format.toLowerCase());
  let md = 0, html = 0, mdAt = Infinity, htmlAt = Infinity;
  accept.split(',').forEach((part, i) => {
    const [type, ...params] = part.trim().toLowerCase().split(';').map((s) => s.trim());
    const q = Number(params.find((p) => p.startsWith('q='))?.slice(2) ?? 1);
    if (type === 'text/markdown' || type === 'text/x-markdown') { md = Math.max(md, q); mdAt = Math.min(mdAt, i); }
    if (type === 'text/html') { html = Math.max(html, q); htmlAt = Math.min(htmlAt, i); }
  });
  return md > 0 && (md > html || (md === html && mdAt < htmlAt));
}

// ---- A small HTML tree: enough of the parsing rules for what pages are made of. ----
const VOID = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'source', 'track', 'wbr']);
const RAW = new Set(['script', 'style', 'textarea', 'title', 'noscript', 'template', 'xmp']);
// An opening tag closes these when they are open (a <p> ends at the next <p> or <div>, a <li> at the next <li>).
const CLOSES = {
  p: /^(p|div|ul|ol|dl|table|h[1-6]|pre|blockquote|section|article|header|footer|nav|aside|main|figure|form|hr|details|fieldset)$/,
  li: /^li$/, dt: /^(dt|dd)$/, dd: /^(dt|dd)$/, tr: /^tr$/, td: /^(td|th|tr)$/, th: /^(td|th|tr)$/, option: /^option$/,
  thead: /^(tbody|tfoot)$/, tbody: /^(tbody|tfoot)$/,
};
const TOKEN = /<!--[\s\S]*?(?:-->|$)|<!\[CDATA\[[\s\S]*?\]\]>|<![^>]*>|<\?[^>]*>|<\/([a-zA-Z][\w:-]*)\s*>|<([a-zA-Z][\w:-]*)((?:\s+[^\s"'>/=]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'>]+))?)*)\s*(\/?)>/g;
const ATTR = /([^\s"'>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g;

export function parseHtml(html) {
  const root = { tag: '#root', attrs: {}, children: [] };
  const stack = [root];
  const top = () => stack[stack.length - 1];
  const text = (s) => { if (s) top().children.push({ text: decodeEntities(s) }); };
  let at = 0, m;
  TOKEN.lastIndex = 0;
  while ((m = TOKEN.exec(html))) {
    text(html.slice(at, m.index));
    at = TOKEN.lastIndex;
    const [, close, open, rawAttrs = '', selfClosing] = m;
    if (close) {
      const tag = close.toLowerCase(), i = stack.findLastIndex((n) => n.tag === tag);
      if (i > 0) stack.length = i;
    } else if (open) {
      const tag = open.toLowerCase(), attrs = {};
      for (const a of rawAttrs.matchAll(ATTR)) attrs[a[1].toLowerCase()] = decodeEntities(a[2] ?? a[3] ?? a[4] ?? '');
      while (stack.length > 1 && CLOSES[top().tag]?.test(tag)) stack.pop();
      const node = { tag, attrs, children: [] };
      top().children.push(node);
      if (RAW.has(tag)) {
        const end = new RegExp(`</${tag}\\s*>`, 'ig');
        end.lastIndex = at;
        const e = end.exec(html);
        node.children.push({ text: tag === 'title' || tag === 'textarea' ? decodeEntities(html.slice(at, e ? e.index : html.length)) : '' });
        at = TOKEN.lastIndex = e ? end.lastIndex : html.length;
      } else if (!VOID.has(tag) && !selfClosing) stack.push(node);
    }
  }
  text(html.slice(at));
  return root;
}

// ---- The tree as Markdown. ----
const SKIP = new Set(['head', 'title', 'meta', 'link', 'base', 'script', 'style', 'noscript', 'template', 'svg', 'canvas', 'iframe', 'object', 'embed', 'video', 'audio', 'map', 'select', 'button', 'input', 'dialog', 'math']);
const BLOCKS = new Set(['p', 'div', 'section', 'article', 'header', 'footer', 'nav', 'aside', 'main', 'figure', 'figcaption', 'form', 'fieldset', 'details', 'summary', 'address', 'dl', 'dt', 'dd', 'center', 'body', 'html', 'hgroup', 'legend', 'caption']);
const hidden = (n) => 'hidden' in n.attrs || n.attrs['aria-hidden'] === 'true' || /display\s*:\s*none/i.test(n.attrs.style || '');
const squash = (s) => s.replace(/[ \t\r\n\f\u00a0]+/g, ' ');
const escapeInline = (s) => s.replace(/([\\`*_[\]<>])/g, '\\$1').replace(/^(\s*)([#>+-]|\d+\.)(?=\s)/, '$1\\$2');
const textOf = (n) => (n.text != null ? n.text : n.children.map(textOf).join(''));

class Writer {
  constructor(base) { this.base = base; }

  link(href) {
    if (!href || /^\s*javascript:/i.test(href)) return null;
    if (href.startsWith('#') || !this.base) return href;
    try { return new URL(href, this.base).href; } catch { return href; }
  }

  // Inline content: text and the marks within a paragraph, on one line (with hard breaks).
  inline(nodes) {
    let out = '';
    for (const n of nodes) {
      if (n.text != null) { out += escapeInline(squash(n.text)); continue; }
      if (SKIP.has(n.tag) || hidden(n)) continue;
      const inner = () => this.inline(n.children);
      switch (n.tag) {
        case 'br': out += '  \n'; break;
        case 'strong': case 'b': out += wrap(inner(), '**'); break;
        case 'em': case 'i': case 'cite': out += wrap(inner(), '*'); break;
        case 's': case 'del': case 'strike': out += wrap(inner(), '~~'); break;
        case 'code': case 'kbd': case 'samp': case 'tt': {
          const t = squash(textOf(n));
          const ticks = '`'.repeat(Math.max(0, ...(t.match(/`+/g) || []).map((x) => x.length)) + 1);
          if (t.trim()) out += `${ticks}${t.startsWith('`') || t.endsWith('`') ? ` ${t} ` : t}${ticks}`;
          break;
        }
        case 'a': {
          const t = inner().trim(), href = this.link(n.attrs.href);
          out += href && t ? `[${t}](${href.replace(/[()\s]/g, encodeURIComponent)})` : t;
          break;
        }
        case 'img': {
          const src = this.link(n.attrs.src);
          if (src && !src.startsWith('data:')) out += `![${escapeInline(squash(n.attrs.alt || ''))}](${src.replace(/[()\s]/g, encodeURIComponent)})`;
          else if (n.attrs.alt) out += escapeInline(squash(n.attrs.alt));
          break;
        }
        case 'sup': out += `^${inner()}`; break;
        default: out += isBlock(n) ? ` ${this.blocks([n]).replace(/\s+/g, ' ').trim()} ` : inner();
      }
    }
    return out;
  }

  // Block content: each child a paragraph, heading, list, table, quote or code block, blank lines between.
  blocks(nodes) {
    const parts = [];
    let run = [];
    const flush = () => {
      const t = this.inline(run).replace(/[ \t]*\n[ \t]*/g, '\n').replace(/ {2,}/g, ' ').trim();
      if (t) parts.push(t);
      run = [];
    };
    for (const n of nodes) {
      if (n.text != null || !isBlock(n)) { run.push(n); continue; }
      flush();
      if (SKIP.has(n.tag) || hidden(n)) continue;
      const b = this.block(n);
      if (b.trim()) parts.push(b);
    }
    flush();
    return parts.join('\n\n');
  }

  block(n) {
    const h = /^h([1-6])$/.exec(n.tag);
    if (h) return `${'#'.repeat(+h[1])} ${this.inline(n.children).replace(/\s+/g, ' ').trim()}`;
    switch (n.tag) {
      case 'hr': return '---';
      case 'pre': {
        const t = textOf(n).replace(/^\n/, '').replace(/\s+$/, '');
        const fence = '`'.repeat(Math.max(3, ...(t.match(/`{3,}/g) || []).map((x) => x.length + 1)));
        const lang = /(?:^|\s)(?:language|lang)-([\w+-]+)/.exec(`${n.attrs.class || ''} ${n.children.find((c) => c.tag === 'code')?.attrs.class || ''}`)?.[1] || '';
        return `${fence}${lang}\n${t}\n${fence}`;
      }
      case 'blockquote': return this.blocks(n.children).split('\n').map((l) => (l ? `> ${l}` : '>')).join('\n');
      case 'ul': case 'ol': case 'menu': return this.list(n);
      case 'table': return this.table(n);
      case 'li': return this.list({ tag: 'ul', attrs: {}, children: [n] });
      case 'dt': return `**${this.inline(n.children).trim()}**`;
      default: return this.blocks(n.children);
    }
  }

  list(n) {
    let i = Number.parseInt(n.attrs.start, 10) || 1;
    return n.children.filter((c) => c.tag === 'li' && !hidden(c)).map((li) => {
      const marker = n.tag === 'ol' ? `${i++}.` : '-';
      const checkbox = li.children.find((c) => c.tag === 'input' && c.attrs.type === 'checkbox');
      const body = (checkbox ? `[${'checked' in checkbox.attrs ? 'x' : ' '}] ` : '') + this.blocks(li.children).replace(/\n\n(?=(?:-|\d+\.) )/g, '\n');
      const pad = ' '.repeat(marker.length + 1);
      return `${marker} ${body.split('\n').map((l, j) => (j && l ? pad + l : l)).join('\n')}`;
    }).join('\n');
  }

  table(n) {
    const rows = [];
    const walk = (node) => {
      for (const c of node.children) {
        if (c.tag === 'tr') rows.push(c.children.filter((d) => d.tag === 'td' || d.tag === 'th'));
        else if (['thead', 'tbody', 'tfoot'].includes(c.tag)) walk(c);
      }
    };
    walk(n);
    if (!rows.length) return '';
    const cell = (d) => this.blocks(d.children).replace(/\s*\n+\s*/g, ' ').replace(/\|/g, '\\|').trim();
    const width = Math.max(...rows.map((r) => r.length));
    const lines = rows.map((r) => `| ${Array.from({ length: width }, (_, i) => (r[i] ? cell(r[i]) : '')).join(' | ')} |`);
    lines.splice(1, 0, `|${' --- |'.repeat(width)}`);
    const caption = n.children.find((c) => c.tag === 'caption');
    return (caption ? `${this.inline(caption.children).trim()}\n\n` : '') + lines.join('\n');
  }
}

const isBlock = (n) => n.text == null && (BLOCKS.has(n.tag) || /^(h[1-6]|hr|pre|blockquote|ul|ol|menu|li|table|tr|td|th)$/.test(n.tag));
const wrap = (s, mark) => { const t = s.trim(); return t ? `${s.match(/^\s*/)[0]}${mark}${t}${mark}${s.match(/\s*$/)[0]}` : s; };

/** An HTML document as Markdown: `# its title` (when its body doesn't start with one) and what a reader sees. `base`: the page's address, for its links. */
export function htmlToMarkdown(html, { base, title } = {}) {
  const root = parseHtml(html);
  const find = (n, tag) => (n.tag === tag ? n : n.children?.reduce((f, c) => f || find(c, tag), null));
  title ||= squash(textOf(find(root, 'title') || { text: '' })).trim();
  const body = new Writer(base).blocks((find(root, 'body') || root).children).replace(/\n{3,}/g, '\n\n').trim();
  const lead = title && !/^#\s/.test(body) ? `# ${title}\n\n` : '';
  return `${lead}${body}\n`;
}

/** A version of a page as Markdown, from its source. `url`: the page's address. */
export function pageMarkdown(page, source, { url, version = page.latest_version } = {}) {
  const text = Buffer.isBuffer(source) ? source.toString('utf8') : String(source);
  if (isMarkdown(page.slug)) return text.endsWith('\n') ? text : `${text}\n`;
  if (isNotebook(page.slug)) return `${notebookMarkdown(parseNotebook(text)).trim()}\n`;
  // The page's current title can override its HTML. Earlier versions supply
  // their own title, even when the page has since been given a different one.
  return htmlToMarkdown(text, { base: url, title: version === page.latest_version ? page.title : undefined });
}

/** The site's index for agents (llmstxt.org): what it is, where its API and MCP are, and the pages this reader may read, each as Markdown. */
export function llmsTxt({ origin, name = 'HTML Server', pages, more }) {
  const line = (p) => {
    const desc = squash(p.description || '').trim();
    return `- [${(p.title || p.slug).replace(/[[\]]/g, '\\$&')}](${origin}${p.url}?format=md)${desc ? `: ${desc}` : ''}`;
  };
  return [
    `# ${name}`,
    '',
    '> Pages people and agents publish here. Each is HTML (or a Markdown note or notebook); ask for any of them as Markdown with `Accept: text/markdown` or `?format=md` on its address.',
    '',
    `Agents can publish, read and comment over the HTTP API (${origin}/docs.md), or as MCP tools: \`npx html-server mcp\` with HTML_SERVER_URL=${origin} and a token.`,
    '',
    '## Pages',
    '',
    ...(pages.length ? pages.map(line) : ['(none you can read: sign in, or send a token, to see more)']),
    ...(more ? ['', `…and more: search them all at ${origin}/api/artifacts?q=WORDS`] : []),
    '',
    '## Optional',
    '',
    `- [API reference](${origin}/docs.md): every route, as Markdown`,
    `- [About](${origin}/about.md): what this server is`,
    '',
  ].join('\n');
}
