// Markdown ⇄ a document (src/document-schema.js). A document's versions are Markdown, like any
// note's, so search, comparison, agents and downloads read them; the editor works on the tree.
// What the editor has no shape for (HTML, footnotes) is carried through as it was written.
import { Marked } from 'marked';
import { Fragment } from 'prosemirror-model';
import { schema } from './document-schema.js';
import { decodeEntities } from './text.js';

const { nodes: N, marks: M } = schema;
const FRONT_RE = /^\uFEFF?---\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/;

const marked = new Marked({ gfm: true });
marked.use({ extensions: [{
  name: 'highlight', level: 'inline', start: (src) => src.indexOf('=='),
  tokenizer(src) {
    const m = src.match(/^==(?=\S)([\s\S]*?\S)==/);
    return m ? { type: 'highlight', raw: m[0], tokens: this.lexer.inlineTokens(m[1]) } : undefined;
  },
}, {
  // [[wikilinks]] and ![[embeds]] are text here, whole, so nothing inside them is read as formatting.
  name: 'wiki', level: 'inline', start: (src) => src.match(/!?\[\[/)?.index,
  tokenizer(src) {
    const m = src.match(/^!?\[\[[^\]\n]+\]\]/);
    return m ? { type: 'wiki', raw: m[0] } : undefined;
  },
}, {
  name: 'footnoteDef', level: 'block', start: (src) => src.match(/^ {0,3}\[\^[^\]\s]+\]:/m)?.index,
  tokenizer(src) {
    const m = src.match(/^ {0,3}\[\^[^\]\s]+\]:[^\n]*(?:\n(?: {2,}|\t)[^\n]+)*(?:\n+|$)/);
    return m ? { type: 'footnoteDef', raw: m[0] } : undefined;
  },
}] });

// --- reading -------------------------------------------------------------------------------
const text = (s, marks) => (s ? [schema.text(s, marks)] : []);
const MARKS = { strong: M.strong, em: M.em, del: M.strike, highlight: M.highlight };

function inline(tokens = [], marks = []) {
  return tokens.flatMap((t) => {
    if (MARKS[t.type]) return inline(t.tokens, MARKS[t.type].create().addToSet(marks));
    switch (t.type) {
      case 'text': return t.tokens ? inline(t.tokens, marks) : text(decodeEntities(t.text).replace(/\s*\n\s*/g, ' '), marks);
      case 'escape': return text(t.text, marks);
      case 'codespan': return text(t.text, M.code.create().addToSet(marks));
      case 'br': return [N.hard_break.create(null, null, marks)];
      case 'link': return inline(t.tokens, M.link.create({ href: decodeEntities(t.href), title: t.title || '' }).addToSet(marks));
      case 'image': return [N.image.create({ src: decodeEntities(t.href), alt: decodeEntities(t.text || ''), title: t.title || '' }, null, marks)];
      case 'html': return /^<br\s*\/?>$/i.test(t.raw.trim()) ? [N.hard_break.create(null, null, marks)] : [N.raw_inline.create({ source: t.raw }, null, marks)];
      default: return text(t.raw, marks);
    }
  });
}

const raw = (t) => N.raw_block.create({ source: t.raw.replace(/\n+$/, '') });
const paragraph = (tokens) => N.paragraph.create(null, inline(tokens));

function block(t) {
  switch (t.type) {
    case 'space': return [];
    case 'heading': return [N.heading.create({ level: t.depth }, inline(t.tokens))];
    case 'paragraph': case 'text': return [paragraph(t.tokens ?? [t])];
    case 'blockquote': return [N.blockquote.create(null, orEmpty(callout(t.tokens).flatMap(block)))];
    case 'code': return [N.code_block.create({ lang: t.lang || '' }, t.text ? schema.text(t.text) : null)];
    case 'hr': return [N.horizontal_rule.create()];
    case 'list': {
      const items = t.items.map((item) => {
        const inside = item.tokens.filter((x) => x.type !== 'checkbox').flatMap(block);
        if (inside[0]?.type !== N.paragraph) inside.unshift(N.paragraph.create());
        return N.list_item.create({ checked: item.task ? !!item.checked : null }, inside);
      });
      return [t.ordered ? N.ordered_list.create({ start: Number(t.start) || 1, tight: !t.loose }, items) : N.bullet_list.create({ tight: !t.loose }, items)];
    }
    case 'table': {
      const row = (cells, type) => N.table_row.create(null, cells.map((c, i) => type.create({ align: t.align[i] || null }, paragraph(c.tokens))));
      return [N.table.create(null, [row(t.header, N.table_header), ...t.rows.map((r) => row(r, N.table_cell))])];
    }
    default: return t.raw.trim() ? [raw(t)] : [];
  }
}
const orEmpty = (blocks) => (blocks.length ? blocks : [N.paragraph.create()]);

/** "> [!note] Title" and the line under it are one paragraph in Markdown, but two things to a reader. */
function callout(tokens) {
  const [first, ...rest] = tokens;
  const m = first?.type === 'paragraph' && /^\[![\w-]+\][^\n]*\n(?=\S)/.exec(first.raw);
  return m ? [...marked.lexer(m[0]), ...marked.lexer(first.raw.slice(m[0].length)), ...rest] : tokens;
}

/** The document a Markdown page is. */
export function fromMarkdown(md) {
  const front = FRONT_RE.exec(md)?.[0] ?? '';
  return N.doc.create({ front }, orEmpty(marked.lexer(md.slice(front.length).replace(/\r\n?/g, '\n')).flatMap(block)));
}

// --- writing -------------------------------------------------------------------------------
const ORDER = ['link', 'strong', 'em', 'strike', 'highlight', 'code']; // outermost first, of those that cover the same words
const wiki = /!?\[\[[^\]\n]+\]\]/g;

function escapeText(s, start) {
  const plain = (x) => x
    .replace(/\\(?=[!-/:-@[-`{-~])/g, '\\\\')
    .replace(/[*`]/g, '\\$&')
    .replace(/(^|[^\p{L}\p{N}])_|_(?=$|[^\p{L}\p{N}])/gu, (m) => m.replace('_', '\\_'))
    .replace(/~|=(?==)|(?<==)=/g, '\\$&')
    .replace(/<(?=[a-z/!?])/gi, '\\<')
    .replace(/&(?=#?\w+;)/g, '&amp;')
    .replace(/\](?=\()/g, '\\]');
  let out = '', at = 0;
  for (const m of s.matchAll(wiki)) { out += plain(s.slice(at, m.index)) + m[0]; at = m.index + m[0].length; }
  out += plain(s.slice(at));
  return start ? out.replace(/^(\s*)(#{1,6}(?=\s|$)|[-+>](?=\s|$)|>|={2,}\s*$|-{2,}\s*$)/, '$1\\$2').replace(/^(\s*\d{1,9})([.)])(?=\s|$)/, '$1\\$2') : out;
}

const codeSpan = (s) => {
  const ticks = '`'.repeat(1 + Math.max(0, ...[...s.matchAll(/`+/g)].map((m) => m[0].length)));
  const pad = /^`|`$|^ .* $/.test(s) ? ' ' : '';
  return ticks + pad + s + pad + ticks;
};
const target = (href, title) => `${/[\s()<>]/.test(href) ? `<${href.replace(/[<>\n]/g, encodeURIComponent)}>` : href}${title ? ` "${title.replace(/["\\]/g, '\\$&')}"` : ''}`;

function writeInline(node, { cell = false } = {}) {
  // Runs of text by formatting, with the spaces at the edges of bold and the like moved outside
  // it: "**word **" isn't bold in Markdown.
  const runs = [];
  node.forEach((n) => {
    const marks = ORDER.map((name) => n.marks.find((m) => m.type.name === name)).filter(Boolean);
    if (!n.isText) { runs.push({ node: n, marks: marks.filter((m) => m.type !== M.code) }); return; }
    if (marks.some((m) => m.type === M.code)) { runs.push({ text: n.text, marks }); return; }
    const [, before, middle, after] = /^(\s*)([\s\S]*?)(\s*)$/.exec(n.text);
    if (before) runs.push({ text: before, marks, space: true });
    if (middle) runs.push({ text: middle, marks });
    if (after) runs.push({ text: after, marks, space: true });
  });
  runs.forEach((r, i) => {
    if (r.space || r.node?.type === N.hard_break) {
      const near = (step) => { let j = i + step; while (runs[j]?.space || runs[j]?.node?.type === N.hard_break) j += step; return runs[j]?.marks ?? []; };
      const [a, b] = [near(-1), near(1)];
      r.keep = r.marks.filter((m) => m.isInSet(a) && m.isInSet(b));
    }
  });
  let out = '', open = [], fresh = true;
  const close = (to) => { while (open.length > to) out += open.pop().end; };
  runs.forEach((r, i) => {
    const marks = (r.keep ?? r.marks).filter((m) => m.type !== M.code);
    const until = (mark) => { let last = i; while (runs[last + 1] && mark.isInSet(runs[last + 1].keep ?? runs[last + 1].marks)) last++; return last; };
    let same = 0;
    while (same < open.length && open[same].mark.isInSet(marks)) same++;
    close(same);
    // What goes on longest opens first, so it needn't be closed and opened again around the rest.
    const next = marks.filter((m) => !open.some((o) => o.mark.eq(m))).map((mark) => ({ mark, last: until(mark) })).sort((a, b) => b.last - a.last);
    for (const { mark, last } of next) {
      const word = /[\p{L}\p{N}]$/u.test(out);
      const after = runs[last + 1]?.text ?? '';
      const [begin, end] = mark.type === M.link ? ['[', `](${target(mark.attrs.href, mark.attrs.title)})`]
        : mark.type === M.strong ? ['**', '**'] : mark.type === M.strike ? ['~~', '~~'] : mark.type === M.highlight ? ['==', '==']
          : word || /^[\p{L}\p{N}]/u.test(after) ? ['*', '*'] : ['_', '_'];
      out += begin;
      open.push({ mark, end });
    }
    if (r.node) {
      const { type, attrs } = r.node;
      if (type === N.hard_break) out += cell ? '<br>' : node.type === N.heading ? ' ' : '\\\n';
      else if (type === N.image) out += `![${attrs.alt.replace(/[[\]\\]/g, '\\$&')}](${target(attrs.src, attrs.title)})`;
      else if (type === N.raw_inline) out += attrs.source;
    } else if (r.marks.some((m) => m.type === M.code)) out += codeSpan(r.text);
    else {
      const link = r.marks.find((m) => m.type === M.link);
      // A link whose words are its address is an address: escaping it would change where it goes.
      out += link && link.attrs.href === r.text ? r.text : escapeText(r.text.replace(/[\n\u200b]/g, (c) => (c === '\n' ? ' ' : '')), fresh && !cell && node.type !== N.heading);
    }
    fresh = r.node?.type === N.hard_break;
  });
  close(0);
  out = out.replace(/^[ \t]+|(?:\\\n|[ \t])+$/g, '');
  return cell ? out.replace(/\|/g, '\\|') : out;
}

const indent = (s, by) => s.split('\n').map((l) => (l ? by + l : l)).join('\n');

// What can follow a paragraph on the next line and still be read as itself.
const INTERRUPTS = [N.bullet_list, N.ordered_list, N.code_block, N.blockquote];
/** A list is tight if nothing in it needs a blank line. */
function isTight(list) {
  let tight = list.attrs.tight;
  list.forEach((item) => item.forEach((n, _, i) => { if (i && !(INTERRUPTS.includes(n.type) && item.child(i - 1).type === N.paragraph)) tight = false; }));
  return tight;
}

function writeList(list, alternate) {
  const ordered = list.type === N.ordered_list;
  const items = [], tight = isTight(list);
  list.forEach((item, _, i) => {
    const bullet = ordered ? `${list.attrs.start + i}${alternate ? ')' : '.'} ` : alternate ? '* ' : '- ';
    const box = item.attrs.checked == null ? '' : item.attrs.checked ? '[x] ' : '[ ] ';
    const body = writeBlocks(item, tight);
    items.push((bullet + box + indent(body, ' '.repeat(bullet.length)).trimStart()).trimEnd());
  });
  return items.join(tight ? '\n' : '\n\n');
}

function writeBlock(node, alternate) {
  switch (node.type) {
    case N.paragraph: return writeInline(node);
    case N.heading: return `${'#'.repeat(node.attrs.level)} ${writeInline(node)}`.trimEnd();
    case N.blockquote: return writeBlocks(node).split('\n').map((l) => (l ? `> ${l}` : '>')).join('\n');
    case N.code_block: {
      const body = node.textContent;
      const fence = '`'.repeat(Math.max(3, 1 + Math.max(0, ...[...body.matchAll(/`+/g)].map((m) => m[0].length))));
      return `${fence}${node.attrs.lang}\n${body}${body ? '\n' : ''}${fence}`;
    }
    case N.bullet_list: case N.ordered_list: return writeList(node, alternate);
    case N.horizontal_rule: return '---';
    case N.raw_block: return node.attrs.source;
    case N.table: {
      const rows = [];
      let width = 0;
      node.forEach((r) => { const cells = []; r.forEach((c) => cells.push(writeInline(c.firstChild, { cell: true }))); width = Math.max(width, cells.length); rows.push(cells); });
      const line = (cells) => `| ${Array.from({ length: width }, (_, i) => cells[i] ?? '').join(' | ')} |`;
      const align = Array.from({ length: width }, (_, i) => ({ left: ':---', center: ':---:', right: '---:' })[node.firstChild.maybeChild(i)?.attrs.align] ?? '---');
      return [line(rows[0]), line(align), ...rows.slice(1).map(line)].join('\n');
    }
    default: return node.textContent;
  }
}

function writeBlocks(parent, tight = false) {
  let out = '', before = null, alternate = false;
  parent.forEach((node, _, i) => {
    // Two lists in a row would read as one: the second takes the other bullet.
    alternate = before?.type === node.type && [N.bullet_list, N.ordered_list].includes(node.type) && !alternate;
    const md = writeBlock(node, alternate);
    if (!md && node.type === N.paragraph && i) return; // an empty line is no paragraph in Markdown
    if (before) out += tight ? '\n' : '\n\n';
    out += md;
    before = node;
  });
  return out;
}

/** A document's Markdown. Suggestions are not resolved here: give it one without them. */
export const toMarkdown = (doc) => `${doc.attrs.front}${writeBlocks(doc)}\n`;

export const emptyDocument = () => N.doc.create(null, Fragment.from(N.paragraph.create()));
