import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { readDataset } from '../public/dataset.js';
import { createProfile } from '../public/profile.js';

const csv = (source) => readDataset(new File([source], 'trips.CSV'));

test('a CSV keeps quoted fields, leading zeros and newlines, and gives every column a usable name', async () => {
  const table = await csv('\uFEFFcode,note,note,\r\n001,"A, ""B""\nC",,false\r\n\r\n002,*,5\r\n');
  assert.deepEqual(table.headers, ['code', 'note', 'note (2)', 'Column 4']);
  assert.deepEqual(table.rows, [['001', 'A, "B"\nC', null, 'false'], ['002', '*', '5', null]]);
});

const json = (source) => readDataset(new File([source], 'events.json'));

test('JSON takes the union of keys, including prototype names, and preserves false, zero and nested content', async () => {
  const table = await json('[{"flag":false,"n":0,"__proto__":true},{"extra":[1,2],"n":null},{"flag":true,"extra":{"value":"x"}}]');
  assert.deepEqual(table, {
    headers: ['flag', 'n', '__proto__', 'extra'],
    rows: [[false, 0, true, null], [null, null, null, '[1,2]'], [true, null, null, '{"value":"x"}']],
  });
});

test('common tabular JSON shapes and JSON Lines preserve the table and large numeric identifiers', async () => {
  const expected = { headers: ['id', 'active'], rows: [['9007199254740993', true], ['9007199254740992', false]] };
  const first = '{"id":9007199254740993,"active":true}', second = '{"id":9007199254740992,"active":false}';
  assert.deepEqual(await json(`{"data":[${first},${second}],"total":2}`), expected);
  assert.deepEqual(await json('{"id":[9007199254740993,9007199254740992],"active":[true,false]}'), expected);
  assert.deepEqual(await json('{"columns":["id","active"],"data":[[9007199254740993,true],[9007199254740992,false]]}'), expected);
  assert.deepEqual(await readDataset(new File([first + '\r\n\n' + second], 'events.jsonl')), expected);
  assert.deepEqual(await json('[["a",1],["b",2]]'), { headers: ['Column 1', 'Column 2'], rows: [['a', 1], ['b', 2]] });
  assert.deepEqual(await json('[0,null,2]'), { headers: ['Value'], rows: [[0], [null], [2]] });
  assert.equal(createProfile(expected).select().columns[0].distinct, 2);
});

test('malformed, empty and excessively wide datasets fail early with actionable messages', async () => {
  await assert.rejects(csv('a,b\n"oops'), /unclosed quote/i);
  await assert.rejects(csv('a,b\n1,2,3'), /record 2/i);
  await assert.rejects(csv('a,b\n'), /no data rows/i);
  await assert.rejects(json('[]'), /no data rows/i);
  await assert.rejects(json('[{"broken"'), /invalid JSON/i);
  await assert.rejects(json('[{"a":1},2]'), /array of records/i);
  await assert.rejects(json('{"a":[1,2],"b":[1]}'), /same length/i);
  await assert.rejects(json('[[1,2],[1]]'), /same length/i);
  await assert.rejects(csv('a,'.repeat(1000) + '\nx'), /columns/i);
  await assert.rejects(readDataset(new File(['a\n1'], 'events.md')), /CSV.*JSON.*Parquet/);
});

// PyArrow, Snappy, two row groups, including DATE and INT64.
test('Parquet reads every row group, preserves large identifiers and converts dates to UTC', async () => {
  const bytes = readFileSync(new URL('./fixtures/trips.parquet', import.meta.url));
  const table = await readDataset(new File([bytes], 'trips.parquet'));
  assert.deepEqual(table.headers, ['city', 'visits', 'day', 'id']);
  assert.deepEqual(table.rows, [
    ['Oslo', 3, '2024-02-29', '9007199254740993'],
    ['Rome', 0, null, '9007199254740994'],
    [null, 11, '2024-03-01', 1],
  ]);
  await assert.rejects(readDataset(new File(['oops'], 'trips.parquet')), /Parquet/);
});

test('the profile infers types using all present values and counts distinct, missing and complete cells', async () => {
  const table = await csv(`zip,rides,distance,date,member,city,unused
001,1,1.5,2026-02-28,TRUE,Oslo,
002,0,2,2026-02-27,false,Rome,
003,3,3e-1,2026-03-01,true,Rome,
004,1,,,TRUE,Oslo,`);
  const p = createProfile(table).select();
  assert.equal(p.count, 4);
  assert.equal(p.missing, 6);
  assert.equal(p.incomplete, 4);
  assert.deepEqual(p.columns.map((c) => [c.name, c.type, c.distinct, c.missing]), [
    ['zip', 'text', 4, 0], ['rides', 'integer', 3, 0], ['distance', 'number', 3, 1],
    ['date', 'date', 3, 1], ['member', 'boolean', 2, 0], ['city', 'category', 2, 0], ['unused', 'empty', 0, 4],
  ]);
  assert.deepEqual(p.columns[4].top[0], { value: 'true', count: 3 });
});

test('numeric distributions use interpolated quartiles and 1.5 IQR fences, with counts for both tails and constant columns', async () => {
  const p = createProfile(await csv('x,y,day\n-20,4,2024-02-28\n2,4,2024-02-29\n3,4,\n4,4,\n5,4,\n6,4,\n70,4,\n,4,')).select();
  const [x, y, day] = p.columns;
  assert.deepEqual([x.stats.min, x.stats.q1, x.stats.median, x.stats.q3, x.stats.max], [-20, 2.5, 4, 5.5, 70]);
  assert.deepEqual([x.stats.lower, x.stats.upper, x.stats.mean, x.outliers], [-2, 10, 10, 2]);
  assert.equal(x.bins.reduce((sum, b) => sum + b.count, 0), 7);
  assert.equal(y.bins.length, 1);
  assert.equal(y.bins[0].count, 8);
  assert.equal(y.stats.sd, 0);
  assert.equal(day.bins.reduce((sum, b) => sum + b.count, 0), 2);
  assert.equal(day.outliers, 0);
  assert.equal(p.outliers, 2);
  assert.equal(p.affected, 2);
});

test('filters and case-insensitive search recompute duplicate groups, distributions, missingness and distinct counts on the same rows', async () => {
  const engine = createProfile(await csv('city,x,t\nRome,2,\nRome,2,\nRome,2,\nOslo,11,hello\nOslo,11,hello\nRome,1,bye\nRome,3,other'));
  const all = engine.select();
  assert.deepEqual(all.duplicates, { extra: 3, groups: 2, repeated: 5, examples: [[1, 2, 3], [4, 5]] });
  const p = engine.select({ search: 'rOme', filters: [{ column: 1, op: 'range', lo: 2, hi: 3, closed: false }] });
  assert.equal(p.count, 3);
  assert.equal(p.missing, 3);
  assert.equal(p.columns[1].distinct, 1);
  assert.equal(p.columns[1].bins[0].count, 3);
  assert.equal(p.columns[2].type, all.columns[2].type);
  assert.equal(p.duplicates.extra, 2);
  assert.equal(engine.select({ filters: [{ op: 'duplicate' }] }).count, 5);
  const empty = engine.select({ filters: [{ column: 2, op: 'missing' }, { column: 0, op: 'equals', value: 'Oslo' }] });
  assert.equal(empty.count, 0);
  assert.equal(empty.duplicates.extra, 0);
  assert.equal(engine.select().count, 7);
});

test('Pearson r uses pairwise complete observations, preserves sign and reports undefined for constant or insufficient data', async () => {
  const engine = createProfile(await csv('a,b,constant,segment\n1,8,5,A\n2,6,5,A\n3,4,5,B\n12,,5,A\n,1,5,A'));
  const p = engine.select();
  assert.equal(p.pairs.length, 3);
  assert.deepEqual(p.pairs[0], { x: 0, y: 1, n: 3, r: -1 });
  assert.equal(p.pairs[1].r, null);
  assert.deepEqual(engine.pair({ x: 1, y: 0 }).points, [[8, 1, 1], [6, 2, 2], [4, 3, 3]]);
  const filtered = engine.select({ filters: [{ op: 'equals', column: 3, value: 'B' }] });
  assert.equal(filtered.pairs[0].n, 1);
  assert.equal(filtered.pairs[0].r, null);
  assert.equal(engine.pair({ x: 0, y: 1 }).points.length, 1);
});

test('duplicate groups preserve scalar types, row order and null positions without serializing full rows', () => {
  const rows = [[1, null], ['1', null], [0, 'x'], [-0, 'x'], [1, null], [null, 1],
    [false, 'x'], ['false', 'x'], ['1', null], [null, 1], [1, null]];
  let serialized = 0;
  for (const row of rows) Object.defineProperty(row, 'toJSON', { value() { serialized++; return this; } });
  const engine = createProfile({ headers: ['one', 'two'], rows });
  const all = engine.select();
  assert.deepEqual(all.duplicates, { extra: 5, groups: 4, repeated: 9, examples: [[1, 5, 11], [2, 9], [3, 4], [6, 10]] });
  assert.equal(engine.select({filters: [{op:'duplicate', group:2}]}).count, 2);
  assert.equal(serialized, 0);
  assert.equal(createProfile({ headers: ['one'], rows: [[null]] }).select().duplicates.groups, 0);
});

test('wide correlation matrices match individual plots exactly across filters, gaps and extreme values', () => {
  const headers = ['time', 'sometimes', 'segment', 'large', 'small', 'constant', 'adjusted', 'offset', 'last'];
  const rows = Array.from({ length: 301 }, (_, i) => [
    i, i % 7 ? i * -3.5 : null, i % 2 ? 'Odd' : 'Even', (i % 15 - 7) * 1e306,
    (i * 3 % 100) * 1e-270, 4, i * 9.2 % 71, 1e14 + i % 23, i % 4 ? i * .2 : null,
  ]);
  const engine = createProfile({ headers, rows });
  for (const opts of [{}, { search: 'Odd' }, { filters: [{ column: 1, op: 'present' }, { column: 8, op: 'present' }] },
    { filters: [{ column: 0, op: 'equals', value: 1 }] }, { search: 'no-such-segment' }]) {
    const { pairs } = engine.select(opts);
    const expected = [];
    for (const x of [0, 1, 3, 4, 5, 6, 7]) for (let y = x + 1; y < headers.length; y++) {
      if (y === 2) continue;
      const { n, r } = engine.pair({ x, y });
      expected.push({ x, y, n, r });
    }
    assert.deepEqual(pairs, expected);
  }
});

test('categorical pairs expose group means or a table of joint counts for non-missing pairs', async () => {
  const engine = createProfile(await csv('price,city,mode\n10,Oslo,bus\n20,Rome,walk\n30,Oslo,bus\n5,Rome,bus\n,Oslo,walk'));
  engine.select();
  assert.deepEqual(engine.pair({ x: 0, y: 1 }), {
    kind: 'groups', category: 1, measure: 0, n: 4,
    groups: [{ value: 'Oslo', count: 2, mean: 20 }, { value: 'Rome', count: 2, mean: 12.5 }],
  });
  assert.deepEqual(engine.pair({ x: 1, y: 2 }), {
    kind: 'cross', n: 5, xs: ['Oslo', 'Rome'], ys: ['bus', 'walk'], counts: [[2, 1], [1, 1]],
  });
});

test('preview sorts the full selection by inferred type before paging, keeps nulls last and retains source row numbers', async () => {
  const engine = createProfile(await csv('x,y\n,1\n2,A\n11,A\n11,A\n3,Z\n11,Z\n12,B\n300,B'));
  engine.select();
  const first = engine.preview({ column: 0, descending: true, limit: 2 });
  assert.equal(first[0].row, 8);
  assert.deepEqual(first[0].outliers, [0]);
  assert.deepEqual(first[1].values, ['12', 'B']);
  const next = engine.preview({ column: 0, descending: true, offset: 2 });
  assert.deepEqual(next.map((item) => item.row), [3, 4, 6, 5, 2, 1]);
  assert.ok(next[1].duplicate);
  engine.select({ filters: [{ column: 0, op: 'range', hi: 11 }] });
  assert.deepEqual(engine.preview({ column: 0 }).map((item) => item.row), [2, 5, 3, 4, 6]);
});

test('summary exports use an allowlist, omit text values, filter literals, example rows and point coordinates, and count only the selection', async () => {
  const engine = createProfile(await csv('name,city,x,y\nsecret one,London,1,2\nsecret one,London,1,2\nsecret two,Paris,2,4\nomitted,Rome,5,10'));
  engine.select({ search: 'secret' });
  const snapshot = engine.snapshot();
  assert.deepEqual(Object.keys(snapshot), ['summary']);
  assert.doesNotMatch(JSON.stringify(snapshot), /secret|London|Paris|Rome|omitted|examples|points|rows|filters|search/);
  assert.equal(snapshot.summary.count, 3);
  assert.deepEqual(snapshot.summary.columns[0].top, [{ count: 2 }, { count: 1 }]);
  assert.equal(snapshot.summary.duplicates.extra, 1);
  assert.equal(snapshot.summary.pairs[0].r, 1);
  assert.equal(snapshot.summary.pairs[0].grid.flat().reduce((s, c) => s + c, 0), 3);
  assert.deepEqual(engine.snapshot({ includeRows: 'true' }), snapshot);
  const { table } = engine.snapshot({ includeRows: true });
  assert.equal(table.rows.length, 3);
  assert.equal(table.rows[0][0], 'secret one');
  assert.doesNotMatch(JSON.stringify(table), /omitted|Rome/);
  assert.equal(createProfile(table).select().columns[0].type, 'category');
});

test('free text has a character count distribution with Unicode-aware filters and a label-free summary', async () => {
  const engine = createProfile(await csv('comment,score\nz,1\n😀,3\nhello,5\nSequoia,7\n,9'));
  const text = engine.select().columns[0];
  assert.equal(text.type, 'text');
  assert.deepEqual(text.lengths, { min: 1, median: 3, max: 7, mean: 3.5 });
  assert.deepEqual(text.bins.map((b) => b.count), [2, 0, 0, 0, 1, 0, 1]);
  const small = engine.select({ filters: [{ column: 0, op: 'length', lo: 1, hi: 5, closed: false }] });
  assert.equal(small.count, 2);
  assert.equal(small.columns[1].stats.mean, 2);
  const { summary } = engine.snapshot();
  assert.equal(summary.columns[0].lengths.max, 1);
  assert.doesNotMatch(JSON.stringify(summary), /😀|Sequoia|hello/);
});

test('comparisons use actual group means, ignore tiny groups, recompute after filters and keep names local', async () => {
  const rows = ['one,99', ...Array(6).fill('frequent,5'), ...Array(5).fill('rare,55'), 'rare,', 'frequent,'];
  const engine = createProfile(await csv('segment,score\n' + rows.join('\n')));
  const p = engine.select();
  assert.deepEqual(p.contrast, {
    category: 0, measure: 1,
    high: { value: 'rare', count: 5, mean: 55 },
    low: { value: 'frequent', count: 6, mean: 5 },
  });
  assert.doesNotMatch(JSON.stringify(engine.snapshot()), /frequent|rare|contrast/);
  assert.equal(engine.select({ search: 'frequent' }).contrast, undefined);
});

test('late type changes retain the original cells and numeric and date filters survive reopening', async () => {
  const table = await csv('mixed,day,metric,date-like\n1.00,,0,2024-01-01\n1,2024-01-02,3e2,2024-01-02\n1.00,2024-01-03,,not-a-date\nx,2024-01-04,-1,2024-01-01');
  const original = structuredClone(table);
  const engine = createProfile(table);
  const { columns } = engine.select();
  assert.deepEqual(columns.map(c => c.type), ['category', 'date', 'integer', 'category']);
  assert.equal(columns[0].distinct, 3);
  assert.equal(columns[3].top[0].value, '2024-01-01');
  assert.equal(columns[2].stats.max, 300);
  const saved = engine.snapshot({ includeRows: true }).table;
  const opts = { filters: [{column: 1, op: 'range', lo: Date.parse('2024-01-02')}, {column: 2, op: 'present'}] };
  const selected = engine.select(opts);
  assert.equal(selected.count, 2);
  assert.deepEqual(createProfile(saved).select(opts), selected);
  assert.deepEqual(table, original);
});

test('numeric sorting preserves equal signed zeros and ignores unused values after missing cells', () => {
  const engine = createProfile({ headers: ['many', 'zeros', 'gaps', 'constant'],
    rows: [[100, 0, null, -5], [200, -0, 2, -5], [300, 0, null, -5], [400, -0, 1, -5]] });
  const result = engine.select();
  assert.equal(result.columns[1].stats.min, 0);
  assert.equal(result.columns[1].stats.max, -0);
  assert.equal(result.columns[1].distinct, 1);
  assert.equal(result.columns[2].stats.median, 1.5);
  assert.equal(result.columns[2].stats.max, 2);
  assert.equal(result.columns[3].stats.max, -5);
  assert.equal(engine.select({ filters: [{ op: 'missing', column: 2 }] }).columns[2].stats, undefined);
  assert.equal(result.columns[0].stats.max, 400);
});

test('scientific measurements retain the same correlation, sample deviation and histogram across scales', async () => {
  for (const exponent of [-170, -90, 0, 90, 170, 307]) {
    const data = [[1, 4], [2, 2], [3, 3], [4, 1]].map((r) => r.map((v) => v + 'e' + exponent).join(',')).join('\n');
    const engine = createProfile(await csv('x,y\n' + data));
    const p = engine.select();
    assert.ok(Math.abs(p.pairs[0].r + .8) < 1e-12, `incorrect r at e${exponent}`);
    assert.ok(Math.abs(engine.pair({ x: 0, y: 1 }).r + .8) < 1e-12);
    const x = p.columns[0];
    assert.ok(Math.abs(x.stats.sd / 10 ** exponent - Math.sqrt(5 / 3)) < 1e-12);
    assert.equal(x.bins.reduce((n, b) => n + b.count, 0), 4);
    assert.ok(x.bins.every((b) => Number.isFinite(b.hi) && Number.isFinite(b.lo)));
    assert.equal(engine.snapshot().summary.pairs[0].grid.flat().reduce((n, count) => n + count, 0), 4);
  }
});

test('date ranges count instants in UTC, avoid impossible dates and do not change type under a filter', async () => {
  const engine = createProfile(await csv('measured,invalid\n2024-02-29T23:00:00-02:00,2024-02-30\n2024-03-01 01:00:00,2023-02-29\n2024-02-29,2024-01-01\n,'));
  const p = engine.select();
  assert.deepEqual(p.columns.map((c) => [c.type, c.distinct, c.missing]), [['date', 2, 1], ['text', 3, 1]]);
  const lo = Date.UTC(2024, 2, 1);
  const march = engine.select({ filters: [{ column: 0, op: 'range', lo, hi: lo + 86400000 - 1 }] });
  assert.equal(march.count, 2);
  assert.equal(march.columns[0].type, 'date');
  assert.equal(march.columns[0].stats.min, lo + 3600000);
});

test('a small category distribution keeps its entire tail, even when labels are withheld', async () => {
  const levels = Array.from({ length: 35 }, (_, i) => 'sector-' + i);
  const engine = createProfile(await csv(['sector', 'sector-3', ...levels].join('\n')));
  const c = engine.select().columns[0];
  assert.equal(c.type, 'category');
  assert.equal(c.top.at(-1).value, 'sector-34');
  assert.equal(c.top.reduce((n, level) => n + level.count, 0), levels.length + 1);
  const hidden = engine.snapshot().summary.columns[0];
  assert.equal(hidden.top.length, 35);
  assert.ok(hidden.top.every((entry) => !('value' in entry)));
});
