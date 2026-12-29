// What the server's own page types do beyond their template (src/built-in-types.js).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { builtIn, typeFiles } from '../src/built-in-types.js';
import { buildTypePage, htmlKind, renderTemplate, renderTyped, typeNamed, types } from '../src/types.js';

test('each file a built-in type downloads as is made from its example', async () => {
  assert.deepEqual(typeFiles.map((f) => f.format).sort(), ['pptx', 'xlsx']);
  for (const { name, example } of types()) {
    const { file } = builtIn(name);
    if (file) assert.equal(Buffer.from(await file.make(example, { asset: () => null })).subarray(0, 2).toString(), 'PK', name); // a zip, as Office files are
  }
});

test('only a built-in type has a kind or a body of its own, whatever a published one is called', () => {
  const sheet = typeNamed('sheet'), page = renderTyped('sheet', sheet.example).toString();
  assert.equal(htmlKind(page), 'sheet');
  assert.equal(htmlKind(renderTyped('slides', typeNamed('slides').example).toString()), 'html');
  assert.equal(htmlKind('<title>Plain</title>'), 'html');
  assert.equal(htmlKind(page.replace(/(id="page-content">)[^<]*/, '$1{"sheets":5}')), 'html', 'content that does not open as a sheet');
  const { title, schema, example } = sheet;
  assert.equal(htmlKind(buildTypePage({ template: sheet.template, definition: { title, schema, example } }).toString()), 'html');
  const theirs = renderTemplate({ name: 'types/sheet.html', version: 1, schema, template: sheet.template }, example).toString();
  assert.equal(htmlKind(theirs), 'html');
  assert.match(theirs, /\{\{body\}\}/);
  for (const name of ['constructor', '__proto__', '']) assert.deepEqual(builtIn(name), {});
});
