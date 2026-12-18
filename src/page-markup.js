// Read declarations without rewriting the author's source. Skip examples in
// comments, raw text and inert templates. Keep source offsets for insertion.
import { validViewSpec } from '../public/view-spec.js';
import { decodeEntities } from './text.js';

const rawText = new Set(['script', 'style', 'textarea', 'title', 'noscript', 'iframe', 'xmp', 'noembed', 'noframes']);

function* attributes(source = '') {
  for (const [, key, a, b, c] of source.matchAll(/\s+([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g)) {
    yield [key.toLowerCase(), a ?? b ?? c ?? ''];
  }
}

export function* pageTags(html) {
  const tags = /<!--[\s\S]*?(?:-->|$)|<([a-z][\w:-]*)(?=[\s/>])((?:[^>"']|"[^"]*"|'[^']*')*)>|<\/(body|html|template)\s*>/gi;
  let templates = 0, match;
  while ((match = tags.exec(html))) {
    const [, start, attrs, end] = match;
    if (!start && !end) continue;
    const name = (start ?? end).toLowerCase();
    if (name === 'template') {
      templates = end ? Math.max(0, templates - 1) : templates + 1;
      continue;
    }
    if (name === 'plaintext') return;
    let content;
    if (rawText.has(name)) {
      const close = new RegExp('</' + name + '\\s*>', 'gi');
      close.lastIndex = tags.lastIndex;
      const found = close.exec(html);
      if (!found) return;
      content = html.slice(tags.lastIndex, found.index);
      tags.lastIndex = close.lastIndex;
    }
    if (!templates) yield { name, attributes: attributes(attrs), content, closing: !!end, index: match.index };
  }
}

// Match the frame's querySelector: the first declaration and first occurrence
// of each attribute win, even when their value is empty or invalid.
export function viewDeclaration(html) {
  if (!html.includes('html-server-view') && !html.includes('&#')) return '';
  for (const tag of pageTags(html)) {
    if (tag.name !== 'meta') continue;
    let name, content;
    for (const [key, value] of tag.attributes) {
      if (key === 'name') name ??= decodeEntities(value);
      if (key === 'content') content ??= decodeEntities(value).trim();
    }
    if (name === 'html-server-view') return validViewSpec(content) ? content : '';
  }
  return '';
}
