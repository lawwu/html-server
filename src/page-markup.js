// Read declarations without rewriting the author's source. Skip examples in
// comments, raw text and inert templates. Keep source offsets for insertion.
import { validViewSpec } from '../public/view-spec.js';
import { decodeEntities } from './text.js';

const rawText = new Set(['script', 'style', 'textarea', 'title', 'noscript', 'iframe', 'xmp', 'noembed', 'noframes']);

function* attributes(source = '') {
  // A browser needs no space between one attribute and the next: <meta name="a"content="b">.
  for (const [, key, a, b, c] of source.matchAll(/[\s/]*([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>][^\s>]*)))?/g)) {
    yield [key.toLowerCase(), a ?? b ?? c ?? ''];
  }
}

export function* pageTags(html) {
  const tags = /<!--(?:-?>|[\s\S]*?(?:--!?>|$))|<([a-z][\w:-]*)(?=[\s/>])|<\/(body|html|template)\s*>/gi;
  // To the tag's end. As in a browser, a quote opens a value only straight after "=".
  const rest = /(?:[^>=]+|=\s*(?:"[^"]*"|'[^']*'|[^\s"'>][^\s>]*|(?=>)))*/y;
  let templates = 0, match;
  while ((match = tags.exec(html))) {
    const [, start, end] = match;
    if (!start && !end) continue;
    let attrs = '';
    if (start) {
      rest.lastIndex = tags.lastIndex;
      attrs = rest.exec(html)[0];
      tags.lastIndex += attrs.length;
      if (html[tags.lastIndex] !== '>') return; // it never ends, so it takes the rest of the page
      tags.lastIndex++;
    }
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

const NAMES = ['view', 'data', 'room', 'viewer'].map((n) => `html-server-${n}`);
// A name written with character references ("html&#45;server-view") is still that name.
const NAME_IN_CODES = /\bname\s*=\s*["']?[^\s"'>]*&#/i;

/**
 * What a page asks of the site around it, in its <meta name="html-server-..."> tags:
 *   view         the parts of its address that readers share as a view, or ''
 *   saves        it keeps data from its readers; `sharedWrite`: who writes the data they
 *                share, 'anyone', 'signed-in' or 'owner'
 *   room         its live room: who is here, their cursors, data as it changes
 *   data         any of page data, the room, and who is reading: it needs the bridge
 *   viewerOnly   only who is reading
 * Read as the frame's querySelector would: the first declaration of each and the first of
 * each attribute win, even when their value is empty or invalid; one in a comment, a script
 * or a template is an example, not a declaration.
 */
export function pageDeclarations(html) {
  const coded = NAME_IN_CODES.test(html), text = html.toLowerCase();
  const missing = new Set(NAMES.filter((n) => coded || text.includes(n))), found = {};
  if (missing.size) for (const tag of pageTags(html)) {
    if (tag.name !== 'meta') continue;
    let name, content;
    for (const [key, value] of tag.attributes) {
      if (key === 'name') name ??= decodeEntities(value);
      if (key === 'content') content ??= decodeEntities(value).trim();
    }
    // The frame looks for the view by its exact name (public/in-frame.js); the others are ours to read.
    if (name?.toLowerCase() !== NAMES[0]) name = name?.toLowerCase();
    if (!missing.delete(name)) continue;
    found[name] = content ?? '';
    if (!missing.size) break;
  }
  const { 'html-server-view': view, 'html-server-data': data, 'html-server-room': room, 'html-server-viewer': viewer } = found;
  const saves = data !== undefined, live = room !== undefined;
  return {
    view: view && validViewSpec(view) ? view : '', saves, room: live, data: saves || live || viewer !== undefined,
    viewerOnly: viewer !== undefined && !saves && !live,
    sharedWrite: data?.match(/\bshared-write\s*=\s*(anyone|signed-in|owner)\b/)?.[1] ?? 'signed-in',
  };
}
