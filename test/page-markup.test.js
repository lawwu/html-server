// What a page declares in its <meta name="html-server-..."> tags (src/page-markup.js).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { pageDeclarations } from '../src/page-markup.js';

const NONE = { view: '', saves: false, room: false, data: false, viewerOnly: false, sharedWrite: 'signed-in' };
const said = (html) => pageDeclarations(`<!doctype html><title>P</title>${html}<p>Hello`);
const meta = (name, content = '') => `<meta name="html-server-${name}" content="${content}">`;

test('a page declares its view, its data, its room and whether it asks who is reading', () => {
  assert.deepEqual(said(''), NONE);
  assert.deepEqual(said(meta('view', 'cost')), { ...NONE, view: 'cost' });
  assert.deepEqual(said(meta('data')), { ...NONE, saves: true, data: true });
  assert.deepEqual(said(meta('room')), { ...NONE, room: true, data: true });
  assert.deepEqual(said(meta('viewer')), { ...NONE, data: true, viewerOnly: true });
  assert.deepEqual(said(meta('viewer') + meta('room') + meta('data', 'shared-write=owner') + meta('view', 'a,b')),
    { view: 'a,b', saves: true, room: true, data: true, viewerOnly: false, sharedWrite: 'owner' });
  for (const html of ["<META content='' NAME=HTML-Server-Data>", '<meta name=html-server-data>', '<meta name="html-server-data"/>', '<p>x</p><meta data-a="a > b" name="html&#45;server&#x2d;data">']) assert.ok(said(html).saves, html);
});

test('the first of each declaration wins, and an example is not one', () => {
  assert.equal(said(meta('data', 'shared-write=owner') + meta('data', 'shared-write=anyone')).sharedWrite, 'owner');
  assert.equal(said(`<!-- ${meta('data', 'shared-write=anyone')} -->${meta('data')}`).sharedWrite, 'signed-in');
  assert.equal(said(meta('view', 'bad key') + meta('view', 'cost')).view, '');
  for (const name of ['view', 'data', 'room', 'viewer']) {
    const m = meta(name, 'cost');
    for (const html of [`<!-- ${m} -->`, `<script>const example = '${m}';</script>`, `<div title='${m}'></div>`, `<template>${m}</template>`, `<textarea>${m}</textarea>`, `<p>name="html-server-${name}"</p>`]) assert.deepEqual(said(html), NONE, html);
  }
});
