// Enough of an XML parser to say whether a document is well formed.
import assert from 'node:assert/strict';

export function parseXml(text, name = 'xml') {
  const open = [], body = text.replace(/^<\?xml[^>]*\?>\s*/, '');
  let end = 0, roots = 0;
  for (const m of body.matchAll(/<(\/?)([\w:]+)((?:\s+[\w:]+="[^"<]*")*)\s*(\/?)>/g)) {
    const between = body.slice(end, m.index);
    assert.doesNotMatch(between.replace(/&(amp|lt|gt|quot|apos|#\d+);/g, ''), /[<>&]/, name);
    end = m.index + m[0].length;
    const names = [...m[3].matchAll(/([\w:]+)="/g)].map((a) => a[1]);
    assert.equal(new Set(names).size, names.length, `${name}: an attribute twice in ${m[0]}`);
    if (m[1]) assert.equal(open.pop(), m[2], name);
    else { if (!open.length) roots += 1; if (!m[4]) open.push(m[2]); }
  }
  assert.deepEqual([open, roots, body.slice(end).trim()], [[], 1, ''], name);
}
