// The shape of a document (a Markdown page of kind "document"): what its editor shows, what
// the server keeps between versions, and what suggestions are made of. Shared by the server
// (src/live-documents.js) and the browser's editor (src/document-editor.js), which must agree.
//
// Text marks ins, del and fmt, and node marks ins, del, brk and blk, are suggestions (see
// src/document-suggest.js). `cmt` ties a comment to its words. None of them reaches Markdown.
import { Schema } from 'prosemirror-model';

/** Marks a block may carry: suggestions about the block itself. */
const TRACKED = 'ins del brk blk';
const id = { id: { validate: 'string' } };
const anyJson = { default: null };

// A link or image address is the writer's: only ones that can't run script are followed.
const SAFE_URL = /^(?:https?:|mailto:|tel:|[^:/?#]*(?:[/?#]|$))/i;
export const safeUrl = (url) => (SAFE_URL.test(String(url).trim()) ? String(url).trim() : '');

const tracked = (name, tag) => ({
  attrs: id, inclusive: false, excludes: '',
  toDOM: (mark, inline) => [inline ? tag : 'div', { class: `s-${name}${inline ? '' : ' s-block'}`, 'data-s': mark.attrs.id }, 0],
});
const cellAttrs = {
  colspan: { default: 1, validate: 'number' }, rowspan: { default: 1, validate: 'number' }, colwidth: anyJson,
  align: { default: null, validate: 'string|null' },
};
const cellDom = (tag) => (node) => [tag, node.attrs.align ? { style: `text-align:${['left', 'center', 'right'].includes(node.attrs.align) ? node.attrs.align : 'left'}` } : {}, 0];
const cellFrom = (tag) => [{ tag, getAttrs: (el) => ({ align: ['left', 'center', 'right'].includes(el.style.textAlign) ? el.style.textAlign : null }) }];
const itemDom = (node) => (node.attrs.checked == null ? ['li', 0]
  : ['li', { class: 'task', 'data-checked': String(node.attrs.checked) }, 0]);

export const schema = new Schema({
  nodes: {
    doc: { content: 'block+', marks: TRACKED, attrs: { front: { default: '', validate: 'string' } } },
    paragraph: { content: 'inline*', group: 'block', parseDOM: [{ tag: 'p' }], toDOM: () => ['p', 0] },
    heading: {
      content: 'inline*', group: 'block', defining: true, attrs: { level: { default: 1, validate: 'number' } },
      parseDOM: [1, 2, 3, 4, 5, 6].map((level) => ({ tag: `h${level}`, attrs: { level } })),
      toDOM: (n) => [`h${Math.min(6, Math.max(1, n.attrs.level))}`, 0],
    },
    blockquote: { content: 'block+', group: 'block', marks: TRACKED, defining: true, parseDOM: [{ tag: 'blockquote' }], toDOM: () => ['blockquote', 0] },
    code_block: {
      content: 'text*', group: 'block', marks: 'ins del cmt', code: true, defining: true, attrs: { lang: { default: '', validate: 'string' } },
      parseDOM: [{ tag: 'pre', preserveWhitespace: 'full' }], toDOM: () => ['pre', ['code', 0]],
    },
    bullet_list: {
      content: 'list_item+', group: 'block', marks: TRACKED, attrs: { tight: { default: true, validate: 'boolean' } },
      parseDOM: [{ tag: 'ul' }], toDOM: () => ['ul', 0],
    },
    ordered_list: {
      content: 'list_item+', group: 'block', marks: TRACKED, attrs: { start: { default: 1, validate: 'number' }, tight: { default: true, validate: 'boolean' } },
      parseDOM: [{ tag: 'ol', getAttrs: (el) => ({ start: el.hasAttribute('start') ? Number(el.getAttribute('start')) || 1 : 1 }) }],
      toDOM: (n) => ['ol', n.attrs.start === 1 ? {} : { start: n.attrs.start }, 0],
    },
    list_item: {
      content: 'paragraph block*', marks: TRACKED, defining: true, attrs: { checked: { default: null, validate: 'boolean|null' } },
      parseDOM: [{ tag: 'li', getAttrs: (el) => ({ checked: el.dataset.checked == null ? null : el.dataset.checked === 'true' }) }], toDOM: itemDom,
    },
    table: { content: 'table_row+', group: 'block', tableRole: 'table', isolating: true, marks: TRACKED, parseDOM: [{ tag: 'table' }], toDOM: () => ['table', ['tbody', 0]] },
    table_row: { content: '(table_cell | table_header)*', tableRole: 'row', marks: '', parseDOM: [{ tag: 'tr' }], toDOM: () => ['tr', 0] },
    table_cell: { content: 'paragraph', marks: '', attrs: cellAttrs, tableRole: 'cell', isolating: true, parseDOM: cellFrom('td'), toDOM: cellDom('td') },
    table_header: { content: 'paragraph', marks: '', attrs: cellAttrs, tableRole: 'header_cell', isolating: true, parseDOM: cellFrom('th'), toDOM: cellDom('th') },
    horizontal_rule: { group: 'block', parseDOM: [{ tag: 'hr' }], toDOM: () => ['hr'] },
    // Markdown this editor has no shape for (HTML, footnotes, link definitions), kept as written.
    raw_block: {
      group: 'block', atom: true, attrs: { source: { validate: 'string' } },
      parseDOM: [{ tag: 'pre[data-raw]', priority: 60, getAttrs: (el) => ({ source: el.textContent }) }],
      toDOM: (n) => ['pre', { class: 'raw', 'data-raw': '', title: 'Kept as written in the Markdown' }, n.attrs.source],
    },
    text: { group: 'inline' },
    raw_inline: {
      group: 'inline', inline: true, atom: true, attrs: { source: { validate: 'string' } },
      parseDOM: [{ tag: 'code[data-raw]', priority: 60, getAttrs: (el) => ({ source: el.textContent }) }],
      toDOM: (n) => ['code', { class: 'raw', 'data-raw': '' }, n.attrs.source], leafText: () => '',
    },
    image: {
      group: 'inline', inline: true, draggable: true, attrs: { src: { validate: 'string' }, alt: { default: '', validate: 'string' }, title: { default: '', validate: 'string' } },
      parseDOM: [{ tag: 'img[src]', getAttrs: (el) => ({ src: el.dataset.src ?? el.getAttribute('src'), alt: el.alt, title: el.title }) }],
      toDOM: (n) => ['img', { src: safeUrl(n.attrs.src), 'data-src': n.attrs.src, alt: n.attrs.alt, ...(n.attrs.title ? { title: n.attrs.title } : {}) }],
    },
    hard_break: { group: 'inline', inline: true, selectable: false, parseDOM: [{ tag: 'br' }], toDOM: () => ['br'], leafText: () => '\n' },
    // A paragraph break someone suggests: accepted, the paragraph splits here.
    para_break: {
      group: 'inline', inline: true, selectable: false, atom: true, parseDOM: [{ tag: 'span[data-para]' }],
      toDOM: () => ['span', { class: 'para-break', 'data-para': '' }, '¶', ['br']], leafText: () => '\n',
    },
  },
  marks: {
    link: {
      attrs: { href: { validate: 'string' }, title: { default: '', validate: 'string' } }, inclusive: false,
      parseDOM: [{ tag: 'a[href]', getAttrs: (el) => ({ href: el.getAttribute('href'), title: el.title }) }],
      toDOM: (m) => ['a', { href: safeUrl(m.attrs.href), rel: 'noopener noreferrer nofollow', ...(m.attrs.title ? { title: m.attrs.title } : {}) }, 0],
    },
    strong: { parseDOM: [{ tag: 'strong' }, { tag: 'b', getAttrs: (el) => el.style.fontWeight !== 'normal' && null }, { style: 'font-weight', getAttrs: (v) => /^(bold(er)?|[6-9]\d\d)$/.test(v) && null }], toDOM: () => ['strong', 0] },
    em: { parseDOM: [{ tag: 'em' }, { tag: 'i' }, { style: 'font-style=italic' }], toDOM: () => ['em', 0] },
    strike: { parseDOM: [{ tag: 's' }, { tag: 'strike' }, { style: 'text-decoration=line-through' }], toDOM: () => ['s', 0] },
    highlight: { parseDOM: [{ tag: 'mark' }], toDOM: () => ['mark', 0] },
    code: { parseDOM: [{ tag: 'code' }], toDOM: () => ['code', 0] },
    ins: tracked('ins', 'ins'),
    del: tracked('del', 'del'),
    // Formatting: the mark added to these words, the one taken off them, or both (a link changed).
    fmt: { ...tracked('fmt', 'span'), attrs: { ...id, add: anyJson, remove: anyJson } },
    // On a block: joined to the one before it; or of another type before (`was`: { type, attrs }).
    brk: tracked('brk', 'span'),
    blk: { ...tracked('blk', 'span'), attrs: { ...id, was: anyJson } },
    cmt: { attrs: { id: { validate: 'number' } }, inclusive: false, excludes: '', toDOM: (m) => ['span', { 'data-cmt': m.attrs.id }, 0] },
  },
});

export const FORMATS = ['link', 'strong', 'em', 'strike', 'highlight', 'code'];
export const SUGGESTIONS = ['ins', 'del', 'fmt', 'brk', 'blk'];
export const isSuggestion = (mark) => SUGGESTIONS.includes(mark.type.name);
