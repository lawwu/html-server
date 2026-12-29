// Slides: the deck model the editor changes, the drawing code shared with the page, and the
// PowerPoint file (src/pptx.js).
import assert from 'node:assert/strict';
import { inflateRawSync } from 'node:zlib';
import { test } from 'node:test';
import { parseXml } from './xml.js';
import { cleanDeck, getPath, setPath, typedCell } from '../public/deck-model.js';
import { deckPptx, imageInfo } from '../src/pptx.js';
import { renderTyped, typeNamed, validateContent } from '../src/types.js';

const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

/** name → bytes of a zip, read through its central directory. */
function unzip(zip) {
  const end = zip.lastIndexOf(Buffer.from('PK\x05\x06', 'latin1')), files = new Map();
  let at = zip.readUInt32LE(end + 16);
  for (let i = zip.readUInt16LE(end + 10); i > 0; i--) {
    const length = zip.readUInt16LE(at + 28), name = zip.toString('utf8', at + 46, at + 46 + length), local = zip.readUInt32LE(at + 42);
    const start = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
    files.set(name, inflateRawSync(zip.subarray(start, start + zip.readUInt32LE(at + 20))));
    at += 46 + length;
  }
  return files;
}

test('a cell holds a number only where the number says exactly what was typed', () => {
  for (const [text, value] of [['12', 12], ['-3.5', -3.5], ['1,200', 1200], ['12,500.25', 12500.25], ['007', '007'], ['1.50', '1.50'], ['1,2', '1,2'], ['', ''], ['31%', '31%'], ['99999999999999999999', '99999999999999999999']]) assert.equal(typedCell(text), value, text);
});

test('what is published leaves out parts added and never filled in, and follows the schema', () => {
  const deck = { title: ' ', subtitle: '', slides: [
    { title: '', bullets: ['', 'kept', ' '], text: 'x', notes: '' },
    { columns: [{ title: '', bullets: [''] }, { title: '', bullets: [''] }], table: { columns: ['', ''], rows: [['', '']] } },
    { columns: [{ title: 'a' }, { title: '' }], table: { columns: ['', ''], rows: [['', 0]] }, image: { src: PNG, alt: '', caption: '' } },
  ] };
  const before = structuredClone(deck), clean = cleanDeck(deck);
  assert.deepEqual(deck, before); // the editor goes on with its own
  assert.deepEqual(clean, { title: 'Untitled deck', slides: [{ bullets: ['kept'], text: 'x' }, {},
    { columns: [{ title: 'a' }, {}], table: { columns: ['', ''], rows: [['', 0]] }, image: { src: PNG, alt: '' } }] });
  validateContent(clean, typeNamed('slides').schema);
  setPath(clean, 'slides.0.bullets.0', 'changed');
  assert.equal(getPath(clean, 'slides.0.bullets.0'), 'changed');
  assert.equal(getPath(clean, 'slides.9.bullets.0'), undefined);
});

test('a deck holds the drawing code and styles it shares with the editor', () => {
  const html = renderTyped('slides', typeNamed('slides').example).toString();
  assert.match(html, /function drawSlide\(/);
  assert.match(html, /\.slide \{/);
  assert.doesNotMatch(html, /\{\{|^export /m);
});

test('PowerPoint: every part is there and well formed, with text, tables, notes and images as its own', () => {
  const deck = structuredClone(typeNamed('slides').example);
  deck.slides.push({ title: 'Odd \u0001 <&> \ud800', image: { src: PNG, alt: 'A "dot"', caption: 'One pixel' } },
    { image: { src: '/assets/chart%20one.png?from=x', alt: 'chart' } }, { image: { src: 'https://elsewhere.test/a.png', alt: 'far away' } }, {});
  const asked = [];
  const make = () => deckPptx(deck, { asset: (name) => { asked.push(name); return Buffer.from(PNG.split(',')[1], 'base64'); } });
  const zip = make(), files = unzip(zip);
  assert.deepEqual(asked, ['chart one.png']); // nothing is fetched from another site
  assert.ok(zip.equals(make())); // the same deck, the same file
  for (const [name, bytes] of files) if (/\.(xml|rels)$/.test(name)) parseXml(bytes.toString(), name);
  // Every relationship leads to a part of the file, and every part has a type.
  const types = files.get('[Content_Types].xml').toString();
  for (const [name, bytes] of files) {
    if (name.endsWith('.rels')) {
      const from = name.replace(/_rels\/[^/]+$/, '');
      for (const [, target] of bytes.toString().matchAll(/Target="([^"]+)"/g)) assert.ok(files.has(new URL(target, `http://x/${from}`).pathname.slice(1)), `${name}: ${target}`);
    } else if (name.endsWith('.xml') && name !== '[Content_Types].xml') assert.ok(types.includes(`PartName="/${name}"`), name);
  }
  const slide = (n) => files.get(`ppt/slides/slide${n}.xml`).toString();
  assert.equal([...files.keys()].filter((n) => /^ppt\/slides\/slide/.test(n)).length, deck.slides.length + 1);
  assert.match(slide(1), /Churn model v3/);
  assert.match(slide(2), /<a:buChar[^>]*\/><\/a:pPr><a:r>.*Recall on accounts/);
  assert.match(slide(5), /<a:tbl>.*0\.86/s);
  assert.match(files.get('ppt/notesSlides/notesSlide2.xml').toString(), /Open with the gap/);
  assert.match(slide(9), /Odd {2}&lt;&amp;&gt; \ufffd.*descr="A &quot;dot&quot;"/s);
  assert.match(slide(10), /<p:pic>/);
  assert.match(slide(11), /Image: far away/);
});

test('an image\'s size comes from its bytes; what PowerPoint may not open is left out', () => {
  assert.deepEqual(imageInfo(Buffer.from(PNG.split(',')[1], 'base64')), { ext: 'png', width: 1, height: 1 });
  assert.equal(imageInfo(Buffer.from('RIFF0000WEBPVP8 ')), null);
  assert.equal(imageInfo(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0, 0, 0, 0, 0])), null); // damaged, and it ends
  assert.equal(imageInfo(Buffer.alloc(0)), null);
});
