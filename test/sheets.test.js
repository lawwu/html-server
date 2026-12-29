// Sheets: formulas, the workbook and its steps, and a sheet several people and agents change.
//   node --test test/sheets.test.js
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import WebSocket from 'ws';
import * as B from '../public/sheet-book.js';
import { calculate, display, editText, moveFormula, parseInput, renameInFormula, shiftFormula } from '../public/sheet-formulas.js';
import { livePages, STEPS } from '../src/live-pages.js';
import { makeServer } from '../src/server.js';
import { typedContent } from '../src/types.js';
import { testDatabase } from './fixture.js';

const CELLS = { A1: 1, A2: 2, A3: 3, B1: 'x', B2: 'y', B3: 'x', C1: '=A1*10', C2: '=C1+1' };
const OTHER = { name: "Bob's plan", cells: new Map([['A1', 7]]) };
function gives(formula, cells = CELLS) {
  const v = calculate([{ name: 'S', cells: new Map(Object.entries({ ...cells, Z99: formula })) }, OTHER]).value(0, 'Z99');
  return v?.code ?? v;
}

test('formulas give what a spreadsheet gives', () => {
  for (const [formula, want] of Object.entries({
    '=1+2*3^2': 19, '=-2^2': 4, '=50%+1': 1.5, '="a"&1&TRUE': 'a1TRUE', '=1=1': true,
    '=SUM(A1:A3)': 6, '=SUM(A:A)': 6, '=C2': 11, "='Bob''s plan'!A1*2": 14, '=SUM(A1:A3*2)': 12, '=D1+1': 1,
    '=IF(A1>5,1/0,"ok")': 'ok', '=IFERROR(1/0,"e")': 'e', '=AND(A1:A3>0)': true,
    '=SUMIF(B1:B3,"x",A1:A3)': 4, '=COUNTIF(A1:A3,">=2")': 2, '=SUMPRODUCT((B1:B3="x")*A1:A3)': 4,
    '=VLOOKUP(2,A1:B3,2,FALSE)': 'y', '=XLOOKUP("y",B1:B3,A1:A3)': 2, '=INDEX(A1:B3,MATCH(3,A1:A3,0),2)': 'x',
    '=TEXTJOIN(",",TRUE,UNIQUE(B1:B3))': 'x,y', '=TEXT(1234.5,"$#,##0.00")': '$1,234.50', '=TEXT(DATE(2026,12,29),"mmm d, yyyy")': 'Dec 29, 2026',
    '=ROUND(1.005,2)': 1.01, '=ROUND(-2.5,0)': -3, '=EDATE(DATE(2024,1,31),1)=DATE(2024,2,29)': true, '=ROUND(PMT(0.05/12,360,-300000),2)': 1610.46,
    '=1/0': '#DIV/0!', '=FOO(1)': '#NAME?', '=SUM(1,': '#ERROR!', '=Z99': '#CYCLE!', '=Gone!A1': '#REF!', '=A1:A3': '#SPILL!',
  })) assert.deepEqual(gives(formula), want, formula);
  const long = { A1: 1 };
  for (let i = 2; i <= 10000; i++) long[`A${i}`] = `=A${i - 1}+1`;
  assert.equal(gives('=A10000', long), 10000, 'a long chain needs no deep stack');
});

test('references follow rows, columns, tabs and copies', () => {
  const row = (f, at, count) => shiftFormula(f, { sheet: 'S', home: 'S', axis: 'row', at, count });
  assert.equal(row('=SUM(A1:A5)+B$7+A:A+T!A9', 2, 2), '=SUM(A1:A7)+B$9+A:A+T!A9');
  assert.equal(row('=SUM(A1:A5)+A3+A7', 2, -1), '=SUM(A1:A4)+#REF!+A6');
  assert.equal(moveFormula('=A1+$A1+A$1+$A$1&"A1"', 1, 1), '=B2+$A2+B$1+$A$1&"A1"');
  assert.equal(moveFormula('=A1', -1, 0), '=#REF!');
  assert.equal(renameInFormula("=Old!A1+'Old'!B2+A1", 'Old', 'New one'), "='New one'!A1+'New one'!B2+A1");
});

test('typing 12.5%, $5 or a date gives a number and its format, and editing gives back what was typed', () => {
  const read = (t) => { const { value, format } = parseInput(t); return [value, display(value, format), editText(value, format)]; };
  assert.deepEqual(read('1,200'), [1200, '1,200', '1200']);
  assert.deepEqual(read('12.5%'), [0.125, '12.5%', '12.5%']);
  assert.deepEqual(read('-$5'), [-5, '-$5.00', '-5']);
  assert.deepEqual(read('2026-03-01').slice(1), ['2026-03-01', '2026-03-01']);
  assert.equal(editText(parseInput("'12").value), "'12"); assert.equal(gives('=A1&""', { A1: "'12" }), '12');
  assert.equal(editText('12'), "'12", 'text that looks like a number says so');
  const csv = 'a,"b, ""c""",\r\n"two\nlines",2,\r\n';
  assert.deepEqual(B.readDelimited(csv), [['a', 'b, "c"', ''], ['two\nlines', '2', '']]);
  assert.deepEqual(B.readDelimited(B.writeDelimited(B.readDelimited(csv))), B.readDelimited(csv));
});

test('any step undoes to what was, and two people\'s steps end the same whichever is first to arrive', () => {
  let seed = 7;
  const R = (n) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return (seed >> 8) % n; };
  const cell = () => 'ABCDEF'[R(6)] + (1 + R(8)), some = (b) => b.sheets[R(b.sheets.length)];
  const step = (b) => {
    const sheet = some(b).id, axis = R(2) ? 'row' : 'col', at = R(6), count = 1 + R(2);
    return [
      () => ({ op: 'cells', sheet, set: { [cell()]: R(4) ? R(100) : null, [cell()]: `=SUM(${cell()}:${cell()})+${some(b).name}!${cell()}` } }),
      () => ({ op: 'formats', sheet, set: { [cell()]: R(3) ? { bold: true } : null } }),
      () => ({ op: 'insert', sheet, axis, at, count }), () => ({ op: 'remove', sheet, axis, at, count }),
      () => ({ op: 'addSheet', sheet: `n${R(1e6)}`, name: `N${R(1e6)}`, at: R(3) }), () => ({ op: 'removeSheet', sheet }),
      () => ({ op: 'renameSheet', sheet, name: `R${R(1e6)}` }), () => ({ op: 'widths', sheet, set: { B: 100 } }),
    ][R(8)]();
  };
  const attempt = (b, s) => { try { return B.apply(b, [s]); } catch (e) { if (!(e instanceof B.SheetError)) throw e; return null; } };
  const start = B.fromContent({ title: 'x', sheets: [{ name: 'One', rows: [[1, 2, '=A1+B1'], [3, 4, '=SUM(A1:A2)']], formats: { 'A1:C1': { bold: true } } }, { name: 'Two', cells: { A1: '=One!C2' } }] });
  let b = start, tried = 0;
  for (let i = 0; i < 4000; i++) {
    const mine = step(b), other = step(b), after = attempt(b, mine), theirs = attempt(b, other);
    if (!after) continue;
    assert.ok(B.sameBook(b, B.apply(after, B.undoOf(b, mine))), `undo of ${JSON.stringify(mine)}`);
    if (theirs) {
      tried++;
      const moved = B.over(mine, other, b);
      if (moved && !attempt(theirs, moved)) assert.match(JSON.stringify([mine, other]), /Sheet/, 'only tabs may clash');
      assert.ok(B.sameBook(B.apply(b, B.toPublished(b, theirs), { server: true }), theirs), 'a published version joins');
    }
    if (i % 20 === 0) { assert.ok(B.sameBook(B.fromContent(B.toContent(after)), after)); assert.ok(B.sameBook(B.unpack(JSON.parse(JSON.stringify(B.pack(after)))), after)); }
    b = after.sheets.length > 6 ? start : after;
  }
  assert.ok(tried > 1000);
});

// --- on a server -------------------------------------------------------------------------------
let dir, db, store, server, base;
const token = {};
before(async () => {
  dir = mkdtempSync(join(tmpdir(), 'sheets-'));
  db = await testDatabase(dir);
  store = db.open();
  server = makeServer(store);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
  for (const [i, name] of ['ann', 'bob', 'cat', 'dee'].entries()) token[name] = store.createUser(name, i === 0);
});
after(async () => {
  livePages(store).stop();
  server.closeAllConnections();
  await new Promise((r) => server.close(r));
  await store.close(); await db.drop();
  rmSync(dir, { recursive: true, force: true });
});
async function req(method, path, who, body) {
  const r = await fetch(base + path, { method, body: body && JSON.stringify(body), headers: who ? { Authorization: `Bearer ${token[who]}` } : {} });
  const text = await r.text();
  return [r.status, r.headers.get('content-type')?.includes('json') ? JSON.parse(text) : text];
}
const CONTENT = { title: 'Costs <1>', sheets: [
  { name: 'Items', rows: [['Item', 'Price'], ['Pens', 2], ['Desks', '=1/0'], ['=HYPERLINK', '<b>x</b>']], formats: { 'A1:B1': { bold: true } } },
  { name: 'Rates', rows: [['Tax', 0.2]] },
] };
async function make(name) {
  const [s, page] = await req('PUT', `/api/artifacts/${name}/content?visibility=private`, 'ann', { type: 'sheet', content: CONTENT });
  assert.equal(s, 201, JSON.stringify(page));
  for (const [who, role] of [['bob', 'editor'], ['cat', 'commenter']]) store.setCollaborator(store.userForToken(token.ann).id, name, who, role);
  return page;
}

test('a version is a page of values, safe and searchable, whose content is the workbook', async () => {
  const page = await make('costs.html');
  assert.deepEqual([page.kind, page.type], ['sheet', 'sheet']);
  const [, html] = await req('GET', '/api/artifacts/costs.html/versions/1', 'ann');
  assert.match(html, /Costs &lt;1&gt;/); assert.match(html, /#DIV\/0!/); assert.match(html, /&lt;b&gt;x&lt;\/b&gt;/);
  assert.doesNotMatch(html, /<b>x<\/b>/);
  assert.equal((await req('GET', '/api/search?q=desks', 'ann'))[1].results[0]?.slug, 'costs.html');
  for (const [content, why] of [[{ title: 'x', sheets: [] }, /sheets/], [{ title: 'x', sheets: [{ name: 'A' }, { name: 'a' }] }, /a/i], [{ title: 'x', sheets: [{ name: 'A', cells: { nope: 1 } }] }, /nope/]]) {
    const [s, r] = await req('PUT', '/api/artifacts/bad.html/content', 'ann', { type: 'sheet', content });
    assert.equal(s, 400); assert.match(r.error, why);
  }
});

test('cells are read and changed over HTTP, all or none, by those who may', async () => {
  await make('api.html');
  const cells = '/api/artifacts/api.html/cells';
  let [s, r] = await req('GET', `${cells}?sheet=items&range=A2:B3`, 'cat');
  assert.deepEqual([s, r.cells, r.formulas, r.sheets.map((x) => x.name)], [200, { A2: 'Pens', B2: 2, A3: 'Desks', B3: '#DIV/0!' }, { B3: '=1/0' }, ['Items', 'Rates']]);
  assert.deepEqual(r.errors.map((e) => [e.sheet, e.cell, e.error]), [['Items', 'B3', '#DIV/0!'], ['Items', 'A4', '#NAME?']]);
  [s, r] = await req('POST', cells, 'bob', { insert: { rows: '2:3' }, cells: { A2: 'Lamps', B2: 40, C2: '=B2*(1+Rates!B1)' }, formats: { 'B:C': { number: 'currency' } } });
  assert.deepEqual([s, r.results], [200, { C2: 48 }]);
  assert.equal((await req('GET', cells, 'bob'))[1].shown.C2, '$48.00');
  assert.equal((await req('POST', cells, 'bob', { sheet: 'Totals', new_sheet: true, cells: { A1: '=SUM(Items!B:B)' } }))[1].results.A1, '#DIV/0!');
  const before = (await req('GET', cells, 'bob'))[1];
  for (const [who, body, status, why] of [
    ['cat', { cells: { A1: 1 } }, 403, /edit/], [null, { cells: { A1: 1 } }, 401, /./], ['dee', { cells: { A1: 1 } }, 404, /./],
    ['bob', { cells: { A1: 'changed', A0: 1 } }, 400, /A0/], ['bob', { sheet: 'Nope', cells: {} }, 404, /Items, Rates, Totals/], ['bob', { cels: {} }, 400, /cels/],
    ['bob', { cells: { A1: { x: 1 } } }, 400, /A1/], ['bob', { formats: { A1: { color: 'red;x' } } }, 400, /color/], ['bob', { remove: { rows: 'x' } }, 400, /rows/], ['bob', {}, 400, /nothing/],
  ]) { const [got, e] = await req('POST', cells, who, body); assert.equal(got, status, JSON.stringify([body, e])); assert.match(e.error, why); }
  assert.deepEqual((await req('GET', cells, 'bob'))[1], before, 'a refused change makes none of it');
  assert.equal((await req('GET', cells, 'dee'))[0], 404);
  assert.equal((await req('GET', '/api/artifacts/none.html/cells', 'ann'))[0], 404);
});

test('a version published while there are edits keeps both, and the edits have a version of their own', async () => {
  await make('both.html');
  await req('POST', '/api/artifacts/both.html/cells', 'bob', { cells: { D1: 'typed' } });
  const content = structuredClone(CONTENT); content.sheets[1].rows[0][1] = 0.5;
  const [s, page] = await req('PUT', '/api/artifacts/both.html/content', 'ann', { content });
  assert.equal(s, 200, JSON.stringify(page));
  assert.equal(page.latest_version, 3);
  assert.match(JSON.stringify(typedContent(Buffer.from((await req('GET', '/api/artifacts/both.html/versions/2', 'ann'))[1])).content), /typed/);
  assert.equal((await req('GET', '/api/artifacts/both.html/cells?sheet=Rates', 'bob'))[1].cells.B1, 0.5);
});

/** Someone with the sheet open, sending steps by hand. */
async function open(name, who) {
  const [s, t] = await req('POST', `/api/artifacts/${name}/room-ticket`, who);
  assert.equal(s, 200, JSON.stringify(t));
  const ws = new WebSocket(`${base.replace('http', 'ws')}${t.url}?ticket=${encodeURIComponent(t.ticket)}`, { origin: base }), c = { ws, msgs: [], rev: 0 };
  c.next = async (type) => { for (let i = 0; i < 300; i++) { const at = c.msgs.findIndex((m) => m.t === type); if (at >= 0) return c.msgs.splice(at, 1)[0]; await new Promise((r) => setTimeout(r, 10)); } assert.fail(`no ${type}: ${JSON.stringify(c.msgs)}`); };
  c.send = (steps) => ws.send(Buffer.concat([Buffer.from([STEPS]), Buffer.from(JSON.stringify({ gen: c.gen, rev: c.rev, client: who, steps }))]));
  ws.on('message', (d) => { const m = JSON.parse(d); c.msgs.push(m); if (m.t === 'hello') ws.send(JSON.stringify({ t: 'sync' })); if (m.t === 'doc') Object.assign(c, { gen: m.gen, rev: m.rev, book: B.unpack(m.doc) }); });
  return c;
}
test('the room takes an editor\'s steps, passes them on, and refuses a commenter\'s', async (t) => {
  await make('room.html');
  const bob = await open('room.html', 'bob'), cat = await open('room.html', 'cat');
  t.after(() => { bob.ws.terminate(); cat.ws.terminate(); });
  await bob.next('doc'); await cat.next('doc');
  const sheet = bob.book.sheets[0].id;
  bob.send([{ op: 'cells', sheet, set: { B2: 9 } }]);
  const got = await bob.next('steps');
  assert.deepEqual(got.steps, [{ op: 'cells', sheet, set: { B2: 9 } }]);
  assert.equal((await req('GET', '/api/artifacts/room.html/cells?range=B2', 'ann'))[1].cells.B2, 9);
  assert.deepEqual((await cat.next('steps')).steps, got.steps); cat.rev = 1;
  cat.send([{ op: 'cells', sheet, set: { B2: 1 } }]);
  assert.match((await cat.next('refused')).error, /not change it/);
  assert.equal((await req('GET', '/api/artifacts/room.html/cells?range=B2', 'ann'))[1].cells.B2, 9);
});
