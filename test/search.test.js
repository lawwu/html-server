import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { DurableSqlite } from '../cloudflare/sqlite.js';
import { tsNear, tsQuery } from '../src/postgres.js';
import { Store } from '../src/store.js';
import { HIT, Vocabulary, bracketHits, closeMatches, excerpts, foldWord, ftsMatch, ftsNear, highlightTitle, queryWords, requiredTerms, similarity, snippet, wordForms } from '../src/text.js';
import { fakeStorage } from './durable-storage.js';
import { onPostgres, testDatabase } from './fixture.js';

async function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'search-'));
  const db = await testDatabase(dir);
  const s = db.open();
  t.after(async () => { await s.close(); await db.drop(); rmSync(dir, { recursive: true, force: true }); });
  const user = (name) => s.userForToken(s.createUser(name)).id;
  return { db, s, owner: user('owner'), reader: user('reader') };
}

test('list and count never load vocabulary for short, invalid or empty searches', async (t) => {
  const { s, owner } = await fixture(t);
  s.putVersion(owner, 'ai.html', '<title>AI and ML</title>');
  const vocabulary = t.mock.method(s, 'vocabulary');
  for (const q of ['a', 'ai', 'AI / ml', ' ai ml ai ', undefined]) {
    assert.equal(s.list(null, { q }).length, 1);
    assert.equal(s.count(null, { q }), 1);
  }
  for (const q of ['...', '  ', '?!']) for (const method of ['list', 'count']) {
    assert.throws(() => s[method](null, { q }), (e) => e.status === 400 && e.message === 'empty search');
  }
  s.putVersion(owner, 'more.md', '# ABCD Budget');
  assert.equal(s.searchPages(null, { q: 'ab cd' }).total, 1);
  assert.equal(s.count(null, { q: '"ABCD Budget" -draft' }), 1);
  assert.throws(() => s.list(null, { q: '-draft' }), /needs a word/);
  assert.equal(vocabulary.mock.callCount(), 0);
  assert.equal(s.count(null, { q: 'budget and budget' }), 1);
  assert.equal(vocabulary.mock.callCount(), 1);
  const unused = () => assert.fail('typos disabled');
  assert.deepEqual(queryWords('Budget', unused, { typos: false }), [{ word: 'budget', also: [] }]);
});

test('search orders the page before loading just the requested snippet bodies', async (t) => {
  const { s, owner } = await fixture(t);
  for (let i = 0; i < 8; i++) s.putVersion(owner, 'item-' + i + '.html', '<title>Notes</title>garden ' + i);
  s.search = { ...s.search };
  const bodies = t.mock.method(s.search, 'bodies');
  s.list(null, { q: 'g' });
  s.list(null, { q: 'ga', snippets: 0 });
  s.searchPages(null, { q: 'ga', snippets: 0 });
  s.list(null, { q: 'absent' });
  s.count(null, { q: 'ga' });
  assert.equal(bodies.mock.callCount(), 0);
  const page = s.list(null, { q: 'ga', limit: 4, snippets: 2, offset: 1 });
  assert.deepEqual(page.map((p) => !!p.snippet), [true, true, false, false]);
  assert.equal(bodies.mock.callCount(), 1);
  assert.deepEqual(bodies.mock.calls[0].arguments[1], page.slice(0, 2).map((p) => s.find(p.slug).id));
  const full = s.list(null, { q: 'garden', limit: 4 });
  assert.ok(full.every((p) => p.snippet.includes('[garden]')));
  // Both backends can read all four bodies with the live metadata once
  // the order is known. PostgreSQL does this on the initial search too.
  assert.deepEqual(s.list(null, { q: 'garden', limit: 4 }), full);
  assert.equal(bodies.mock.callCount(), s.db.backend === 'postgres' ? 1 : 2);
});

// Intentionally exhaustive. In particular a good whole word wins even when
// matching just its prefix would have given it a higher score.
function exhaustive(word, terms, n = 3, cutoff = 0.75, skip) {
  const hits = [];
  for (const term of terms) {
    if (skip?.(term)) continue;
    let r = similarity(word, term);
    if (r < cutoff && word.length >= 4 && term.length > word.length) {
      r = similarity(word, term.slice(0, word.length)) * 0.98;
    }
    if (r >= cutoff) hits.push([r, term]);
  }
  return hits.sort(([x, a], [y, b]) => y - x || (a < b ? 1 : -1)).slice(0, n).map(([, term]) => term);
}

function alternatives(word, terms) {
  const forms = wordForms(word).filter((t) => !t.startsWith(word) && terms.includes(foldWord(t))).slice(0, 4);
  if (word.length < 5 || terms.some((t) => t.startsWith(foldWord(word)))) return forms;
  return [...forms, ...exhaustive(word, terms, 3, 0.75, (t) => t.length < word.length - 1 || t.startsWith(word) || forms.includes(t))];
}

function random(seed) {
  return (n) => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) >>> 8) % n;
}

test('pruned alternatives agree with exhaustive whole and prefix similarity', () => {
  const pick = random(114);
  const letters = [...'aaaabbbcdef12β我𐐨'];
  const word = () => Array.from({ length: 2 + pick(10) }, () => letters[pick(letters.length)]).join('');
  const cases = ['studies', 'running', 'policy', 'grap', 'graph', 'gardn', 'archtect', 'abr', 'plna', 'qwe', 'aaaaa', 'a𐐨c', '我12'];
  const terms = [...new Set(['study', 'studied', 'run', 'runs', 'policies', 'gardening', 'garden', 'architecture', 'plan',
    'graph', 'graphs', 'grape', 'grapy', 'graps', 'grapr', 'grapi', 'grapx', 'a𐐨abc', 'aaaab' + 'c'.repeat(200),
    ...Array.from({ length: 1200 }, word)])];
  const v = new Vocabulary(terms);
  for (const q of [...cases, ...Array.from({ length: 200 }, word)]) {
    assert.deepEqual(v.alternatives(q), alternatives(q, terms), q);
  }
  for (const cutoff of [0.5, 0.75, 0.8, 0.98, 1]) for (const q of cases) {
    const skip = (w) => w.startsWith('b');
    assert.deepEqual(closeMatches(q, terms, 7, cutoff, skip), exhaustive(q, terms, 7, cutoff, skip), q);
  }
  assert.deepEqual(closeMatches('', ['', 'apple', 'orange', 'x'], 2, 0), ['x', 'orange']);
  // Lots of tied winners and near-identical prefixes, with and without
  // a long tail. The result must not depend on the order of iteration.
  const clustered = Array.from({ length: 1200 }, (_, i) => 'token' + String(i).padStart(6, '0'));
  for (const q of ['tokne', 'toten', 'tokne0001', 'token012', 'token000000', 'token000100']) {
    const expected = alternatives(q, clustered);
    assert.deepEqual(new Vocabulary(clustered).alternatives(q), expected);
    assert.deepEqual(new Vocabulary(clustered.toReversed()).alternatives(q), expected);
  }
});

test('incremental vocabulary agrees with a rebuild through overlapping edits and deletes', () => {
  const pick = random(915);
  // "ap" and "c2" have the same rolling hash. Move and remove
  // colliding terms while other documents still reference shared words.
  const pool = ['ap', 'c2', 'study', 'studied', '中文', 'garden', 'gardening',
    ...Array.from({ length: 96 }, (_, i) => 'report' + i)];
  const pages = Array.from({ length: 14 }, () => new Set());
  const v = new Vocabulary([], []);
  for (let i = 0; i < 250; i++) {
    const page = pick(pages.length);
    const next = new Set(Array.from({ length: pick(18) }, () => pool[pick(pool.length)]));
    v.replace(pages[page], next);
    pages[page] = next;
    const expected = new Map();
    for (const terms of pages) for (const word of terms) expected.set(word, (expected.get(word) || 0) + 1);
    assert.equal(v.terms.length, expected.size);
    assert.deepEqual(new Map(v.terms.map((word, j) => [word, v.counts[j]])), expected);
    for (const word of pool) assert.equal(v.has(word), expected.has(word), word);
    const q = ['studies', 'gardn', 'reprot1', 'report01'][i % 4];
    assert.deepEqual(v.alternatives(q), alternatives(q, [...expected.keys()]));
  }
});

// Slow oracle: score every window independently and centre its first/last hit.
function referenceSnippet(text, words, size = 12) {
  const tokens = [...text.matchAll(/[\p{L}\p{N}\p{Co}]+/gu)];
  if (!tokens.length) return '';
  const values = tokens.map(([t]) => foldWord(t));
  const hits = tokens.map(() => -1);
  for (const [index, term] of words.entries()) {
    if (term.not || term.optional) continue;
    const sequence = (text, prefix) => {
      const parts = foldWord(text).match(/[\p{L}\p{N}\p{Co}]+/gu);
      if (!parts) return;
      for (let i = 0; i + parts.length <= values.length; i++) {
        if (!parts.every((p, j) => prefix && j === parts.length - 1
          ? values[i + j].startsWith(p) : values[i + j] === p)) continue;
        for (let j = i; j < i + parts.length; j++) if (hits[j] === -1) hits[j] = index;
      }
    };
    sequence(term.word, !term.phrase);
    for (const alt of term.also) sequence(alt, false);
  }
  let start = 0, best = 0;
  for (let i = 0; i < hits.length; i++) {
    const window = hits.slice(i, i + size).filter((h) => h !== -1);
    const score = new Set(window).size * (size + 1) + window.length;
    if (score > best) { best = score; start = i; }
  }
  if (best) {
    const window = hits.slice(start, start + size);
    const first = window.findIndex((h) => h !== -1), last = window.findLastIndex((h) => h !== -1);
    start = Math.max(0, Math.min(hits.length - size, start + first - Math.floor((size - (last - first + 1)) / 2)));
  }
  const end = Math.min(hits.length, start + size);
  let pos = start ? tokens[start].index : 0, out = start ? '…' : '';
  for (let i = start; i < end; i++) {
    const { index, 0: token } = tokens[i];
    out += text.slice(pos, index) + (hits[i] >= 0 ? '\x01' + token + '\x02' : token);
    pos = index + token.length;
  }
  return out + (end < hits.length ? '…' : text.slice(pos));
}

test('snippet windows, overlapping terms, folded matches, punctuation and exact markers', () => {
  const pick = random(303);
  const terms = ['fox', 'foxy', 'FOX', 'dogs', 'fog', 'garden', 'gardening', 'budget', 'Café', 'ÜBER', '中文', '𐐨', 'e\u0301', '\ue001', 'a_b', 'no'];
  const separators = [' ', ' [', ']!', ' — ', '\n', '..', '/'];
  for (let i = 0; i < 600; i++) {
    const text = '!? ' + Array.from({ length: pick(95) }, () => terms[pick(terms.length)] + separators[pick(separators.length)]).join('');
    const q = ['fox dog', 'f fox fox', 'fo fog', 'gardn budgt', 'uber cafe 中文', 'a_b', 'café', 'absent', '𐐨', '"fox dog" -fox', 'f the fox', 'garde ning'][i % 12];
    const words = queryWords(q, terms), size = 1 + pick(18);
    assert.equal(snippet(text, words, size), referenceSnippet(text, words, size), q + '/' + size);
  }
});

// Always go straight to the native vocabulary for the reference search.
function nativeTerms(s) {
  return s.db.backend === 'postgres'
    ? s.db.raw("SELECT word FROM ts_stat('SELECT doc FROM artifacts_fts')").map((r) => r.word)
    : s.all('SELECT term FROM artifacts_vocab').map((r) => r.term);
}

// The original ranking over the entire corpus. The unsearched listing
// independently supplies visible pages and their summaries. Only then do
// we paginate the intersection. This catches LIMIT before access checks.
function reference(s, viewer, { q, sort, any = false, limit = 50, offset = 0, snippets = limit, excerpts: passages = 0, ...filters }) {
  const terms = nativeTerms(s);
  class FullScan extends Vocabulary {
    alternatives(word) { return alternatives(word, terms); }
    has(word) { return terms.includes(foldWord(word)); }
  }
  const words = queryWords(q, new FullScan(terms));
  const near = words.some((w) => w.also.length);
  const literal = q.replace(/"/g, '').trim();
  const other = { updated: 'a.updated_at DESC, a.id DESC', created: 'a.created_at DESC, a.id DESC',
    views: 'views DESC, a.updated_at DESC, a.id DESC', hearts: 'hearts DESC, a.updated_at DESC, a.id DESC', title: 'lower(a.title), a.id' }[sort];
  const cols = 'a.slug, a.title, (SELECT COUNT(*) FROM views v WHERE v.artifact_id = a.id) AS views,'
    + ' (SELECT COUNT(*) FROM hearts h WHERE h.artifact_id = a.id) AS hearts';
  let rows;
  if (s.db.backend === 'postgres') {
    const all = tsQuery(words, { any });
    const titled = tsQuery(words, { exact: true, weight: 'A', positive: true });
    const first = [tsQuery(words, { whole: true, positive: true }), near && tsQuery(words, { exact: true, positive: true }),
      any && tsQuery(words, { positive: true }), tsNear(words)].filter(Boolean);
    const rank = '(f.doc @@ ?::tsquery) DESC, '.repeat(first.length) + "ts_rank('{0, 0.1, 0.5, 1}', f.doc, ?::tsquery) DESC, a.id";
    rows = s.all('SELECT ' + cols + ', f.body FROM artifacts_fts f JOIN artifacts a ON a.id = f.id WHERE '
      + 'f.doc @@ ?::tsquery ORDER BY strpos(lower(a.title), lower(?)) > 0 DESC, (f.doc @@ ?::tsquery) DESC, ' + (other || rank),
    all, literal, titled, ...(other ? [] : [...first, all]));
    for (const r of rows) r.marked = highlightTitle(r.title, words);
  } else {
    const exact = ftsMatch(words, { exact: true, positive: true });
    const first = [ftsMatch(words, { whole: true, positive: true }), near && exact,
      any && ftsMatch(words, { positive: true }), ftsNear(words)].filter(Boolean);
    const inFts = 'a.id IN (SELECT rowid FROM artifacts_fts WHERE artifacts_fts MATCH ?) DESC, ';
    const rank = inFts.repeat(first.length) + 'bm25(artifacts_fts, 10, 5, 1), a.id';
    rows = s.all('SELECT ' + cols + ', artifacts_fts.body, highlight(artifacts_fts, 0, char(1), char(2)) AS marked'
      + ' FROM artifacts_fts JOIN artifacts a ON a.id = artifacts_fts.rowid WHERE '
      + 'artifacts_fts MATCH ? ORDER BY instr(lower(a.title), lower(?)) > 0 DESC, ' + inFts + (other || rank),
    ftsMatch(words, { any }), literal, 'title : (' + exact + ')', ...(other ? [] : first));
  }
  const summaries = new Map(s.list(viewer, { ...filters, limit: 200 }).map((p) => [p.slug, p]));
  rows = rows.filter((r) => summaries.has(r.slug));
  const items = rows.slice(offset, offset + limit).map((r, i) => {
    const marked = i < snippets && (passages || requiredTerms(words).some((w) => w.word.length > 1));
    const raw = marked ? referenceSnippet(r.body, words) || null : null;
    const parts = passages && marked ? excerpts(r.body, words, passages) : [];
    return { ...summaries.get(r.slug), title_highlight: bracketHits(r.marked), snippet: raw && bracketHits(raw),
      ...(passages ? { excerpts: parts.map(bracketHits) } : {}), [HIT]: { title: r.marked, snippet: raw, excerpts: parts } };
  });
  return { items, count: rows.length };
}

function compare(s, viewer, options) {
  const { items, count } = reference(s, viewer, options);
  assert.deepEqual(s.list(viewer, options), items, JSON.stringify({ viewer, options }));
  assert.equal(s.count(viewer, options), count);
}

test('search matches the unoptimized ranking, pagination, filters, snippets and counts', async (t) => {
  const { s, owner, reader } = await fixture(t);
  const titles = ['ACC-18: Garden', 'ACC 18 Garden', '[Draft] budget', 'Monthly review', 'Café', 'gardening', 'Garden budgets'];
  for (let i = 0; i < 36; i++) {
    const slug = (i % 3 ? 'top/' : 'top/nested/') + 'post-' + i + '.html';
    const visibility = i % 4 === 0 ? 'private' : 'public';
    s.putVersion(owner, slug, '<title>' + titles[i % titles.length] + '</title><p>'
      + 'the same prose '.repeat(i % 9) + (i % 2 ? 'ACC-18' : 'garden budget budget') + ' café</p>', { visibility });
    s.run('UPDATE artifacts SET updated_at = ?, created_at = ? WHERE slug = ?', 100 - i, i, slug);
    if (i % 4 === 0) s.setCollaborator(owner, slug, 'reader', i % 8 === 0 ? 'commenter' : 'viewer');
    if (i % 5 === 0) s.tagPages(owner, [slug], { add: ['garden'] });
    if (i % 6 === 0) s.countView(s.find(slug), 1, ['local', 'browser'], 'page');
  }
  s.putVersion(owner, 'study.md', '---\naliases: [GardenStudies]\n---\n# Budget\n\nStudy gardening', { source: 'book' });
  s.apply(owner, 'top/post-1.html', 'trash');
  for (const q of ['a', 'ac', 'a b', 'ACC-18', 'garden', 'gardn', 'studies', 'GardenStudies', 'budgt', 'garden budgt', 'Café', 'the', 'post_1', 'zzzz', '"garden budgets"', 'garden -review', 'budget "the same"', 'same prose café', 'a the café']) {
    for (const viewer of [null, owner, reader]) compare(s, viewer, { q, limit: 9, snippets: 3 });
  }
  for (const q of ['ACC-18', 'budgt']) {
    for (const sort of ['updated', 'created', 'title', 'views', 'hearts', 'relevance']) {
      compare(s, reader, { q, sort, limit: 8, offset: 3 });
    }
    for (const filters of [{ scope: 'shared' }, { scope: 'review' }, { category: 'garden' }, { owner: 'owner' },
      { folder: 'top', recursive: false }, { folder: 'top' }, { kind: 'markdown' }, { offset: 100 }, { snippets: 0 }]) {
      compare(s, reader, { q, ...filters });
    }
    compare(s, owner, { q, state: 'trashed' });
    compare(s, owner, { q, source: 'book' });
  }
  s.markReviewed(reader, 'top/nested/post-0.html', 1);
  compare(s, reader, { scope: 'review', q: 'garden' });
  s.revokeCollaborator(owner, 'top/nested/post-0.html', 'reader');
  compare(s, reader, { q: 'garden', limit: 9, snippets: 3 });
  for (const any of [false, true]) {
    compare(s, reader, { q: 'garden budget -review', limit: 6, any, excerpts: 2, snippets: 3 });
    compare(s, owner, { q: 'garden budget', limit: 6, any, sort: 'views' });
  }
  const fallback = s.searchPages(reader, { q: 'garden nowhere', limit: 6 });
  assert.equal(fallback.match, 'any');
  assert.deepEqual(fallback.results, reference(s, reader, { q: 'garden nowhere', any: true, limit: 6 }).items);
});

test('reusing a ranked page still checks live fields, permissions and newly eligible higher hits', async (t) => {
  const { s, db, owner, reader } = await fixture(t);
  const writer = db.open();
  t.after(() => writer.close());
  s.putVersion(owner, 'top.md', '# Neptune', { visibility: 'private' });
  for (let i = 0; i < 6; i++) s.putVersion(owner, 'doc-' + i + '.md', '# Ocean ' + i + '\n\nNeptune planet');
  const opts = { q: 'ne', limit: 2 };
  s.search = { ...s.search };
  const ranked = t.mock.method(s.search, 'search');
  const first = s.list(null, opts);
  assert.ok(first.every((p) => p.slug !== 'top.md' && p.snippet.includes('[Neptune]')));
  assert.deepEqual(s.list(null, opts), first);
  assert.equal(ranked.mock.callCount(), 1);
  s.recordApiCall({ client: 'http', method: 'GET', route: '/api/search', status: 200 });
  assert.deepEqual(s.list(null, opts), first);
  assert.equal(ranked.mock.callCount(), 1);
  compare(s, null, { ...opts, snippets: 0 });
  compare(s, reader, { ...opts, offset: 1 });
  compare(s, owner, opts);
  s.countView(s.find(first[0].slug), 1, ['local', 'browser'], 'page');
  assert.equal(s.list(null, opts)[0].views, first[0].views + 1);
  // Both previously cached hits are still visible when a better one appears.
  writer.setVisibility(owner, 'top.md', 'public');
  assert.equal(s.list(null, opts)[0].slug, 'top.md');
  compare(s, null, opts);
  writer.apply(owner, 'top.md', 'trash');
  compare(s, null, opts);
  writer.apply(owner, 'top.md', 'restore');
  assert.equal(s.list(null, opts)[0].slug, 'top.md');
  writer.setVisibility(owner, 'top.md', 'private');
  compare(s, null, opts);
  assert.equal(s.list(null, opts).some((p) => p.slug === 'top.md'), false);
  writer.setCollaborator(owner, 'top.md', 'reader', 'commenter');
  compare(s, reader, opts);
  assert.equal(s.list(reader, opts)[0].needs_review, true);
  writer.setCollaborator(owner, 'top.md', 'reader', 'editor');
  assert.equal(s.list(reader, opts)[0].can_edit, true);
  writer.markReviewed(reader, 'top.md', 1);
  assert.equal(s.list(reader, opts)[0].needs_review, false);
  writer.revokeCollaborator(owner, 'top.md', 'reader');
  compare(s, reader, opts);
});

test('a new team membership can promote an unseen hit above a cached page', async (t) => {
  const { s, db, owner, reader } = await fixture(t);
  const writer = db.open();
  t.after(() => writer.close());
  const admin = writer.userForToken(writer.createUser('boss', true));
  writer.createTeam(admin, 'design');
  writer.setTeamMember(admin, 'design', 'owner');
  writer.putVersion(owner, 'general.md', '# Information\n\nNeptune');
  writer.putVersion(owner, 'team.md', '# Neptune', { visibility: 'team', team: 'design' });
  const top = () => s.list(reader, { q: 'ne', limit: 1 })[0];
  assert.equal(top().slug, 'general.md');
  assert.equal(top().slug, 'general.md');
  writer.setTeamMember(admin, 'design', 'reader');
  assert.equal(top().slug, 'team.md');
  assert.ok(top().share_url);
  writer.removeTeamMember(admin, 'design', 'reader');
  assert.equal(top().slug, 'general.md');
});

test('rankings and typo matches follow direct SQL writes from another connection', async (t) => {
  const { s, db, owner } = await fixture(t);
  const writer = db.open();
  t.after(() => writer.close());
  s.putVersion(owner, 'less.md', '# Ocean\n\nNeptune');
  s.putVersion(owner, 'best.md', '# Neptune', { visibility: 'private' });
  const top = () => s.list(null, { q: 'ne', limit: 1 })[0].slug;
  const count = () => s.count(null, { q: 'axoltl' });
  assert.equal(top(), 'less.md');
  assert.equal(count(), 0);
  writer.run("UPDATE artifacts SET visibility = 'public' WHERE slug = 'best.md'");
  assert.equal(top(), 'best.md');
  const key = s.db.backend === 'postgres' ? 'id' : 'rowid';
  const replace = (text) => writer.run(`UPDATE artifacts_fts SET body = ? WHERE ${key} = ?`, text, writer.find('less.md').id);
  replace('Axolotl');
  assert.equal(count(), 1);
  replace('Neptune');
  assert.equal(count(), 0);
});

test('PostgreSQL installs revision tracking on an existing index without rebuilding it', { skip: !onPostgres }, async (t) => {
  const { s, db, owner } = await fixture(t);
  s.putVersion(owner, 'first.md', '# Axolotl');
  const indexId = () => s.db.raw("SELECT 'artifacts_fts'::regclass::oid AS id")[0].id;
  const before = indexId();
  // Reproduce the schema of the previous release, including its populated index.
  s.db.raw("DROP FUNCTION html_server_search_changed() CASCADE; DELETE FROM meta WHERE key IN ('search_revision', 'search_access')");
  const reader = db.open();
  t.after(() => reader.close());
  assert.equal(indexId(), before);
  assert.equal(reader.count(null, { q: 'axoltl' }), 1);
  s.db.raw('TRUNCATE artifacts_fts');
  assert.equal(reader.vocabulary().has('axolotl'), false);
  s.ensureSearchIndex({ force: true });
  assert.equal(reader.count(null, { q: 'axoltl' }), 1);
  s.db.raw("UPDATE artifacts_fts SET body = 'narwhal'");
  assert.equal(reader.count(null, { q: 'narwhl' }), 1);
});

test('a process using a warm vocabulary sees changes committed by a different process', async (t) => {
  const { s, db, owner } = await fixture(t);
  s.putVersion(owner, 'first.md', '# Axolotl');
  assert.equal(s.count(null, { q: 'axoltl' }), 1);
  assert.equal(s.count(null, { q: 'platypuSx' }), 0);
  // Keep PostgreSQL credentials out of the child command line.
  const script = `
    import { Store } from './src/store.js';
    import { PostgresDatabase } from './src/postgres.js';
    const s = new Store(process.env.SEARCH_FILE || PostgresDatabase.open(process.env.DATABASE_URL));
    s.putVersion(${owner}, 'first.md', '# Replaced');
    s.putVersion(${owner}, 'second.md', '# Platypus', { visibility: 'private' });
    await s.close();
  `;
  execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: new URL('../', import.meta.url), env: { ...process.env, ...db.env, SEARCH_FILE: db.file ?? '' }, timeout: 15000,
  });
  assert.equal(s.vocabulary().has('axolotl'), false);
  assert.equal(s.count(null, { q: 'platypuSx' }), 0);
  assert.deepEqual(s.list(owner, { q: 'platypuSx' }).map((p) => p.slug), ['second.md']);
});

test('warm typo matches follow committed edits, removals and rollbacks, including other connections', async (t) => {
  const { s, db, owner } = await fixture(t);
  const writer = db.open();
  t.after(() => writer.close());
  const q = 'axoltl';
  const results = () => s.list(null, { q }).map((p) => p.slug);
  assert.deepEqual(results(), []);
  writer.putVersion(owner, 'one.md', '# Axolotl');
  assert.deepEqual(results(), ['one.md']);
  writer.setVisibility(owner, 'one.md', 'private');
  assert.deepEqual(results(), []);
  assert.equal(s.count(owner, { q }), 1);
  writer.putVersion(owner, 'one.md', '# Replaced');
  // A local index write before the next search must not hide a missed remote write.
  s.putVersion(owner, 'local.md', '# Locally');
  assert.equal(s.vocabulary().has('axolotl'), false);
  assert.equal(s.vocabulary().has('replaced'), true);
  s.putVersion(owner, 'two.md', '# Axolotl');
  assert.deepEqual(results(), ['two.md']);
  assert.throws(() => s.tx(() => { s.index(s.find('two.md').id, 'nevermind'); throw Error('rollback'); }), /rollback/);
  assert.equal(s.vocabulary().has('nevermind'), false);
  assert.deepEqual(results(), ['two.md']);
  s.tx(() => s.index(s.find('two.md').id, 'narwhal'));
  assert.equal(s.count(null, { q: 'narwhl' }), 1);
  writer.ensureSearchIndex({ force: true });
  assert.equal(s.count(null, { q: 'narwhl' }), 0);
  assert.equal(s.vocabulary().has('narwhal'), false);
  assert.deepEqual(results(), ['two.md']);
  writer.apply(owner, 'two.md', 'trash');
  writer.apply(owner, 'two.md', 'purge');
  assert.equal(s.vocabulary().has('axolotl'), false);
  assert.deepEqual(results(), []);
});

for (const durable of [false, true]) {
  test((durable ? 'Durable Object' : 'store') + ' vocabulary stays current without repeated full reads', async (t) => {
    const s = durable ? new Store(new DurableSqlite(fakeStorage())) : (await fixture(t)).s;
    const owner = s.userForToken(s.createUser('editor')).id;
    const put = (slug, body) => s.putVersion(owner, slug, body);
    put('first.md', '---\naliases: [Sparrow]\n---\n# Café\n\nGarden garden');
    put('second.md', '# Garden');
    let reads = 0;
    const search = s.search;
    s.search = { ...search, terms(...args) { reads++; return search.terms(...args); } };
    const check = () => {
      const expected = nativeTerms(s);
      const v = s.vocabulary();
      assert.deepEqual(v.terms.toSorted(), expected.toSorted());
      for (const term of ['cafe', 'sparrow', 'garden', 'gardening', 'blueberry', 'first', 'second', 'moved', 'creme', '中文']) {
        assert.equal(v.has(term), expected.includes(term), term);
      }
      for (const word of ['gardn', 'bleuberry', 'sparow', 'cfe', 'crem', 'moed']) {
        assert.deepEqual(v.alternatives(word), alternatives(word, expected), word);
      }
    };
    check();
    put('first.md', '# Crème\n\nGardening 中文');
    check();
    s.restoreVersion(owner, 'first.md', 1);
    check();
    s.restoreVersion(owner, 'first.md', 2);
    check();
    s.tagPages(owner, ['first.md', 'second.md'], { add: ['blueberry'] });
    check();
    s.tagPages(owner, ['first.md'], { remove: ['blueberry'] });
    s.movePages(owner, [{ from: 'second.md', to: 'moved.md' }]);
    check();
    s.apply(owner, 'moved.md', 'trash');
    s.apply(owner, 'moved.md', 'purge');
    check();
    s.deleteUser('editor');
    check();
    assert.ok(reads <= 1, 'full vocabulary reads: ' + reads);
    s.ensureSearchIndex({ force: true });
    check();
  });
}
