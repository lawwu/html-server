// Pure-function tests: the lifecycle table, fuzzy matching, text extraction, diffs.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ACTIVE, EVENTS, InvalidTransition, NONE, PURGED, TRANSITIONS, TRASHED, transition } from '../src/lifecycle.js';
import {
  closeMatches, excerpts, expansions, extractLines, extractText, ftsMatch, ftsNear, ftsQuery, lcsSteps, myersSteps, opcodes, queryWords, scriptText, searchName, similarity, snippet, unifiedDiff,
} from '../src/text.js';
import { RateLimiter, clientAddress, isPrivateAddress } from '../src/rate-limit.js';
import { SearchLog, loggedQuery } from '../src/search-log.js';

test('lifecycle happy path', () => {
  let s = transition(NONE, 'create');
  s = transition(transition(transition(s, 'update'), 'trash'), 'restore');
  assert.equal(transition(transition(s, 'trash'), 'purge'), PURGED);
});

test('every pair not in the table is refused', () => {
  for (const state of [NONE, ACTIVE, TRASHED, PURGED]) {
    for (const event of EVENTS) {
      if (TRANSITIONS.has(`${state}:${event}`)) continue;
      assert.throws(() => transition(state, event), InvalidTransition, `${state} + ${event}`);
    }
  }
});

test('similarity matches difflib ratios', () => {
  assert.equal(similarity('ubr', 'uber'), 6 / 7);
  assert.equal(similarity('plna', 'plan'), 0.75);
  assert.ok(similarity('sheling', 'shells') < 0.75);
  assert.deepEqual(closeMatches('sheling', ['shelling', 'shells', 'uber']), ['shelling']);
});

test('fuzzy FTS query: prefix plus close words; 2 letters prefix only', () => {
  assert.equal(ftsQuery('Sheling ubr xl', ['shelling', 'shells', 'uber', 'bus', 'xl']),
    '("sheling"* OR "shelling") AND ("ubr"*) AND ("xl"*)'); // "ubr": too short to tell a typo from another word
});

test('a typo is guessed only for a word of five letters or more that finds nothing as typed', () => {
  assert.equal(ftsQuery('tirp', ['trip', 'tip']), '("tirp"*)'); // four letters
  assert.equal(ftsQuery('docker', ['docker', 'blocker']), '("docker"*)'); // a word pages have
  assert.equal(ftsQuery('block', ['blocker', 'black']), '("block"*)'); // the start of one: the prefix finds it
  assert.equal(ftsQuery('dokcer', ['docker', 'blocker']), '("dokcer"* OR "docker")');
  assert.equal(ftsQuery('crème', ['creme', 'crime']), '("crème"*)'); // known, as the index keeps it (accents off)
  assert.equal(ftsQuery('studies', ['studies', 'study', 'studios']), '("studies"* OR "study")'); // other forms still match a known word
});

test('words run together or apart: each also finds the other', () => {
  assert.equal(ftsQuery('back up', ['back', 'up', 'backup']), '("back"* OR "backup") AND ("up"* OR "backup")'); // the two words, or the one
  assert.equal(ftsQuery('back up', ['back', 'up']), '("back"*) AND ("up"*)'); // no page writes it as one
  assert.equal(ftsQuery('backup', ['back', 'up', 'backup']), '("backup"* OR "back up")'); // the one word, or the two as a phrase
  assert.equal(ftsQuery('ratelimit', ['rate', 'limit', 'rat', 'elimit']), '("ratelimit"* OR "rat elimit" OR "rate limit")');
  assert.equal(ftsQuery('into', ['in', 'to']), '("into"*)'); // under five letters: left whole
  assert.equal(ftsQuery('signs', ['sign', 's']), '("signs"* OR "sign")'); // a part of one letter is no word
  assert.equal(ftsQuery('"back up" -backup', ['back', 'up', 'backup']), '(("back up")) NOT (("backup"))'); // phrases and words left out: as typed
  assert.equal(ftsQuery('back up', ['back', 'up', 'backup'], { typos: false }), '("back"*) AND ("up"*)');
  const show = (s) => s.replace(/\u0001/g, '[').replace(/\u0002/g, ']');
  assert.equal(show(snippet('Remember to back up, and keep each backup.', queryWords('backup', ['back', 'up', 'backup']))), 'Remember to [back] [up], and keep each [backup].');
  assert.deepEqual(expansions(queryWords('backup', ['back', 'up', 'backup']), ['\u0001back\u0002 \u0001up\u0002']), [{ word: 'backup', matched: ['back up'] }]);
});

test('words a search does not insist on, and the ones that should be close together', () => {
  assert.equal(ftsQuery('how do I back up the server'), '("back"*) AND ("up"*) AND ("server"*)');
  assert.equal(ftsQuery('to be or not to be'), '("not"*)');
  assert.equal(ftsQuery('to be'), '("to"*) AND ("be"*)'); // nothing else to look for
  assert.equal(ftsQuery('"how to" install'), '("how to") AND ("install"*)'); // quoted: as typed
  assert.equal(ftsQuery('the -draft'), '(("the"*)) NOT (("draft"))');
  assert.equal(ftsQuery('plan -the'), '(("plan"*)) NOT (("the"))');
  const words = queryWords('how do I back up');
  assert.deepEqual(words.map((w) => !!w.optional), [true, true, true, false, false]);
  assert.equal(ftsMatch(words, { whole: true }), '("back") AND ("up")');
  assert.equal(ftsMatch(words, { any: true }), '("back"*) OR ("up"*)');
  assert.equal(ftsNear(words), 'NEAR("back"* "up"*, 4)');
  assert.equal(ftsNear(queryWords('sign in')), 'NEAR("sign"* "in"*, 4)'); // one word insisted on: close to the rest
  assert.equal(ftsNear(queryWords('"packing list" trip -draft')), 'NEAR("packing list" "trip"*, 4)');
  assert.equal(ftsNear(queryWords('alpha beta gamma')), 'NEAR("alpha"* "beta"* "gamma"*, 8)');
  assert.equal(ftsNear(queryWords('trip')), null);
  assert.equal(ftsNear(queryWords(Array.from({ length: 9 }, (_, i) => `w${i}`).join(' '))), null); // too many to check
});

test('user input is never FTS syntax', () => {
  assert.equal(ftsQuery('x" OR title:*'), '("x"*) AND ("title"*)'); // "or" is a word, and one the search doesn't insist on
  assert.equal(ftsQuery('NEAR(x y) title:x*'), '("near"*) AND ("x"*) AND ("y"*) AND ("title"*) AND ("x"*)');
  assert.throws(() => ftsQuery('  "* '), /empty search/);
});

test('a search: quoted phrases, words to leave out, and how long it may be', () => {
  assert.equal(ftsQuery('"Family Budget" plan'), '("family budget") AND ("plan"*)'); // a phrase: whole words, in order
  assert.equal(ftsQuery('"budgets"', ['budget']), '("budgets")'); // one quoted word: as typed, no other forms
  assert.equal(ftsQuery('budget -draft -"first pass"', ['drafts']), '(("budget"*)) NOT (("draft") OR ("first pass"))'); // left out: whole words
  assert.equal(ftsQuery('ACC-18 k-means'), '("acc"*) AND ("18"*) AND ("k"*) AND ("means"*)'); // a - inside a word leaves nothing out
  assert.equal(ftsQuery('"unclosed budget'), '("unclosed"*) AND ("budget"*)');
  assert.throws(() => ftsQuery('-draft -"old plan"'), /needs a word to find/);
  assert.throws(() => ftsQuery('x'.repeat(1001)), /at most 1000 characters/);
  assert.throws(() => ftsQuery(Array.from({ length: 33 }, (_, i) => `w${i}`).join(' ')), /at most 32 words/);
  assert.equal(queryWords(Array.from({ length: 32 }, (_, i) => `w${i}`).join(' ')).length, 32);
  assert.throws(() => ftsQuery(Array(33).fill('word').join('_')), /at most 32 words/);
  const words = queryWords('budgt plan -draft', ['budget']);
  assert.equal(ftsMatch(words, { any: true }), '(("budgt"* OR "budget") OR ("plan"*)) NOT (("draft"))'); // any of the words, still without those left out
  assert.equal(ftsMatch(words, { exact: true, positive: true }), '("budgt"*) AND ("plan"*)');
});

test('text extraction drops scripts and styles, keeps block lines', () => {
  const doc = '<!doctype html><title>T &amp; U</title><style>p{}</style><h1>Head</h1><p>One <b>bold</b> line</p>'
    + '<script>var x = "<p>no</p>";</script><ul><li>a</li><li>b&nbsp;c</li></ul>';
  assert.deepEqual(extractText(doc), { title: 'T & U', body: 'T & U Head One bold line a b c' });
  assert.deepEqual(extractLines(doc), ['T & U', 'Head', 'One bold line', 'a', 'b c']);
});

test('unified diff matches Python difflib output', () => {
  const split = (s) => [...s];
  // Expected strings generated with difflib.unified_diff(a, b, 'v1', 'v2', lineterm='').
  assert.equal(unifiedDiff(split('abcdefghij'), [...split('abcDefghij'), 'k'], 'v1', 'v2'),
    '--- v1\n+++ v2\n@@ -1,10 +1,11 @@\n a\n b\n c\n-d\n+D\n e\n f\n g\n h\n i\n j\n+k\n'); // 6-line gap: one hunk
  assert.equal(unifiedDiff(split('abcdefghijklmn'), [...split('abcDefghijklmn'), 'o'], 'v1', 'v2'),
    '--- v1\n+++ v2\n@@ -1,7 +1,7 @@\n a\n b\n c\n-d\n+D\n e\n f\n g\n@@ -12,3 +12,4 @@\n l\n m\n n\n+o\n');
  assert.equal(unifiedDiff(split('abc'), split('abc'), 'v1', 'v2'), '');
});

test('extractLinks: links to pages on this server, in the forms people write them', async () => {
  const { extractLinks } = await import('../src/text.js');
  const doc = `<a href="/pages/plan.html">a</a> <a href='/budget'>b</a> <a href=notes.html>c</a> <a href="./faq.html#q2">d</a>
    <a href="https://example.com/x.html">e</a> <a href="mailto:a@b.c">f</a> <a href="/api/artifacts">g</a> <a href="#top">h</a>
    <a href="/pages/plan.html?v=2">dup</a> <a href="sub/dir.html">i</a>`;
  assert.deepEqual(extractLinks(doc), ['plan.html', 'budget', 'notes.html', 'faq.html', 'sub/dir.html']);
});

test('a typo near the start of a longer word still finds it', () => {
  assert.deepEqual(closeMatches('gardn', ['garden', 'gardening', 'grocery']), ['garden', 'gardening']);
  assert.deepEqual(closeMatches('archtect', ['architecture', 'banana']), ['architecture']); // typo mid-word, 4+ letters
  assert.deepEqual(closeMatches('cat', ['catalog']), []); // too short to guess
});

test('words a typed word starts leave the typo slots to real typos', () => {
  // The prefix query covers "graphs" and "graphic", so they mustn't use up the few close words.
  assert.deepEqual(closeMatches('graph', ['graphs', 'graphic', 'graphite', 'grape', 'grapy'], 2, 0.75, (w) => w.startsWith('graph')), ['grapy', 'grape']);
  assert.equal(ftsQuery('graph', ['graphs', 'graphic', 'graphite', 'grape']), '("graph"*)'); // and a word that starts others isn't a typo
  assert.equal(ftsQuery('rotate share', ['rate', 'are', 'shore']), '("rotate"*) AND ("share"* OR "shore")'); // two letters short is no typo
});

test('other forms of a word match it, when some page uses them', () => {
  assert.equal(ftsQuery('studies', ['study', 'studied', 'student']), '("studies"* OR "study" OR "studied")');
  assert.equal(ftsQuery('running', ['run', 'runs', 'ran']), '("running"* OR "run" OR "runs")');
  assert.equal(ftsQuery('policy', ['policies']), '("policy"* OR "policies")');
  assert.equal(ftsQuery('thing', ['the', 'thin']), '("thing"* OR "thin")'); // "th" + ing isn't a word: no "the"
  assert.equal(ftsQuery('studies', ['study'], { typos: false }), '("studies"*)'); // as typed only
});

test('snippets: the stretch with the most of the query, centred, matches marked', () => {
  const show = (s) => s.replace(/\u0001/g, '[').replace(/\u0002/g, ']');
  const fox = queryWords('fox dog', []);
  assert.equal(show(snippet('Lorem ipsum dolor sit amet, the quick brown fox jumps over the lazy dog near the riverbank today.', fox, 8)),
    '…brown [fox] jumps over the lazy [dog] near…');
  assert.equal(snippet('Nothing to see here at all, just words that go on.', fox, 6), 'Nothing to see here at all…'); // no match: the opening
  assert.equal(show(snippet('[Draft] Family budget: monthly budget review.', queryWords('budgt', ['budget']))),
    '[Draft] Family [budget]: monthly [budget] review.'); // a typo's match, and the whole text when it's short
  assert.equal(show(snippet('Ünïcödé café crème brûlée', queryWords('creme cafe', []))), 'Ünïcödé [café] [crème] brûlée'); // accents fold
  assert.equal(show(snippet('Ünïcödé café crème', queryWords('Crème', []))), 'Ünïcödé café [crème]'); // typed with them, too
  assert.equal(show(snippet('art in the article, not artful', queryWords('"art" -article', []))), '[art] in the article, not artful'); // a phrase's words whole; nothing left out is marked
});

test('excerpts: several passages of a page, none overlapping, in the page\'s order', () => {
  const show = (list) => list.map((s) => s.replace(/\u0001/g, '[').replace(/\u0002/g, ']'));
  const filler = (n) => Array.from({ length: n }, (_, i) => `w${i}`).join(' ');
  const text = `Intro on budget here. ${filler(30)} The plan and the budget together, the best part. ${filler(30)} A last word on the plan.`;
  const words = queryWords('budget plan', []);
  assert.deepEqual(show(excerpts(text, words, 3, 6)), [
    'Intro on [budget] here. w0 w1…', '…The [plan] and the [budget] together…', '…A last word on the [plan].']);
  assert.deepEqual(show(excerpts(text, words, 1, 6)), ['…The [plan] and the [budget] together…']); // the best one first
  assert.deepEqual(excerpts('nothing of the kind', words, 3), []);
  const phrase = queryWords('"packing list"');
  const packing = `Packing boxes, packing tape. ${filler(40)} Final packing list for Monday.`;
  assert.deepEqual(show(excerpts(packing, phrase, 2, 4)), ['…Final [packing] [list] for…']);
  assert.equal(excerpts(text, words, 5, 6).length, 3); // only as many as hold a match
});

test('expansions: the words a search matched other than as typed, read from its results', () => {
  const words = queryWords('budgt studies plan', ['budget', 'study', 'secretword']);
  assert.deepEqual(expansions(words, ['Family \u0001Budget\u0002', null, 'a \u0001study\u0002 of \u0001plans\u0002']),
    [{ word: 'budgt', matched: ['budget'] }, { word: 'studies', matched: ['study'] }]); // "plans" starts with what was typed
  assert.deepEqual(expansions(words, ['nothing marked']), []);
});

test('text that scripts write is searchable; code, comments and one-word strings are not', () => {
  const doc = `<script>
    const tickets = [{ title: 'Rotate a share link', state: 'open' }]; // it's a comment, not a "string"
    el.innerHTML = \`<h2>Weekly totals</h2><p>Spent \${n} dollars</p>\`;
    css = 'color: red; margin: 0'; sel = '.controls button'; ns = 'http://www.w3.org/2000/svg';
  </script><script src="lib.js">'Not this one'</script>
  <script type="text/babel">const App = () => <div className="p-4"><h1>Support queue</h1></div>;</script>`;
  assert.deepEqual(scriptText(doc).split('\n'), ['Rotate a share link', 'Weekly totals', 'Spent dollars', 'Support queue']);
});

test('a page is also found by its name: file name, its words apart and together, aliases and tags', () => {
  assert.equal(searchName('ObsidianFlavoredMarkdown.md', 'OFM', ['ofm syntax', 'markdown']),
    'ObsidianFlavoredMarkdown Obsidian Flavored Markdown ofm syntax markdown');
  assert.equal(searchName('kmeans-step-through.html', 'k-means, one step at a time'), 'kmeans step through kmeans');
});

test('Myers\' diff finds a shortest edit, as the table does, in memory for the lines alone', () => {
  let seed = 11;
  const rand = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
  const kept = (a, b, steps) => { // checks the steps turn a into b; returns how many lines they keep
    let i = 0, j = 0, n = 0;
    for (const s of steps) {
      if (s === 'e') { assert.equal(a[i++], b[j++]); n++; } else if (s === 'd') i++; else j++;
    }
    assert.deepEqual([i, j], [a.length, b.length]);
    return n;
  };
  for (let t = 0; t < 2000; t++) {
    const alpha = 1 + Math.floor(rand() * 6);
    const a = Array.from({ length: Math.floor(rand() * 40) }, () => String(Math.floor(rand() * alpha)));
    const b = rand() < 0.5 ? Array.from({ length: Math.floor(rand() * 40) }, () => String(Math.floor(rand() * alpha)))
      : a.flatMap((x) => (rand() < 0.15 ? [] : rand() < 0.1 ? [x, 'new'] : [x]));
    assert.equal(kept(a, b, myersSteps(a, b)), kept(a, b, lcsSteps(a, b)), `${a} | ${b}`);
  }
  // 40,000 lines, a few edits far apart: what used to take a 6 GB table.
  const big = Array.from({ length: 40000 }, (_, i) => `line ${i}`);
  const edited = big.map((l, i) => (i === 100 ? 'changed' : i === 39900 ? 'also changed' : l));
  assert.deepEqual(opcodes(big, edited).filter((c) => c[0] !== 'equal'), [['replace', 100, 101, 100, 101], ['replace', 39900, 39901, 39900, 39901]]);
  // Versions with almost nothing in common: given up on within the work limit.
  assert.throws(() => opcodes(big, big.map((l) => `${l}!`)), (e) => e.status === 422 && /too many changes to show/.test(e.message));
});

test('browser uploads suggest a name the server takes (public/upload.js)', async () => {
  const { cleanName } = await import('../public/upload.js');
  const { SLUG_RE } = await import('../src/config.js');
  const cases = {
    'Trip Plan.html': 'Trip-Plan.html',
    '  weekly   review.md ': 'weekly-review.md',
    'Über uns (draft).md': 'Über-uns-draft.md',
    '日本語 メモ.md': '日本語-メモ.md',
    '_notes.md': 'notes.md',
    'report #3.ipynb': 'report-3.ipynb',
    '???': 'page.html',
  };
  for (const [from, to] of Object.entries(cases)) {
    assert.equal(cleanName(from), to, from);
    assert.match(cleanName(from), SLUG_RE, from);
  }
  const long = cleanName(`${'a'.repeat(150)}.html`);
  assert.equal(long, `${'a'.repeat(95)}.html`); // shortened, keeping its extension
  assert.match(long, SLUG_RE);
});

test('type pages: built from a template and definition, read back, and refused when pages could not be made from them', async () => {
  const { buildTypePage, typeDefinition, typedContent, renderTemplate, isBuiltInName } = await import('../src/types.js');
  const { REPORT_TEMPLATE, REPORT_DEFINITION } = await import('./type-fixture.js');
  const page = buildTypePage({ template: REPORT_TEMPLATE, definition: { ...REPORT_DEFINITION, description: 'a </script> in it' } }).toString('utf8');
  // The page shows its example, unmarked as a typed page, and carries its definition.
  assert.match(page, /<title>Weekly report<\/title>[^]*<meta name="description" content="a &lt;\/script&gt; in it">[^]*<meta name="category" content="page-type">/);
  assert.match(page, /"title":"Week 47"/); // the example it draws
  assert.match(page, /<meta name="html-server-type" content="">/);
  assert.equal(typedContent(page), null);
  const d = typeDefinition(page);
  assert.deepEqual([d.title, d.description, d.schema, d.example, d.template], ['Weekly report', 'a </script> in it', REPORT_DEFINITION.schema, REPORT_DEFINITION.example, REPORT_TEMPLATE]);
  assert.equal(typeDefinition('<title>plain</title>'), null);
  assert.deepEqual([isBuiltInName('slides'), isBuiltInName('templates/report.html')], [true, false]);

  // A page drawn from it names the type page's path and version, and reads back.
  const typed = renderTemplate({ name: 'teams/a&b/report.html', version: 3, schema: d.schema, template: d.template }, { title: 'W1', items: ['x'] });
  assert.match(typed.toString(), /content="teams\/a&amp;b\/report\.html@3"/);
  assert.deepEqual(typedContent(typed), { type: 'teams/a&b/report.html', type_version: 3, content: { title: 'W1', items: ['x'] } });

  const refused = (template, definition) => { try { buildTypePage({ template, definition }); } catch (e) { return [e.status, e.message]; } return null; };
  const ok = REPORT_DEFINITION;
  assert.match(refused('', ok)[1], /needs a template/);
  assert.match(refused(REPORT_TEMPLATE, null)[1], /needs a definition/);
  assert.match(refused(REPORT_TEMPLATE, { ...ok, title: '' })[1], /definition\.title is required/);
  assert.match(refused(REPORT_TEMPLATE, { ...ok, schema: { type: 'array' } })[1], /must describe an object/);
  assert.match(refused(REPORT_TEMPLATE, { ...ok, example: undefined })[1], /example is required/);
  assert.deepEqual(refused(REPORT_TEMPLATE, { ...ok, example: { title: 'x' } }), [400, "the example doesn't follow the schema: example.items is required"]);
  assert.match(refused(REPORT_TEMPLATE.replace('{{content}}', ''), ok)[1], /must hold the content/);
  assert.match(refused(REPORT_TEMPLATE.replace('content="{{type}}"', 'content=""'), ok)[1], /must say which type/);
  assert.match(refused(REPORT_TEMPLATE.replace('</head>', ''), ok)[1], /<\/head>/);
  assert.match(refused(page, ok)[1], /is a type page already/);
});

test('rate limit: a burst up to the limit, then one more as each comes back, per client', () => {
  let now = 1000;
  const limiter = new RateLimiter({ now: () => now });
  for (let i = 0; i < 60; i++) assert.equal(limiter.take('a', 60), 0);
  assert.equal(limiter.take('a', 60), 1); // one a second comes back at 60 a minute
  assert.equal(limiter.take('b', 60), 0); // another client is counted apart
  now += 0.5;
  assert.equal(limiter.take('a', 60), 1);
  now += 0.5;
  assert.deepEqual([limiter.take('a', 60), limiter.take('a', 60)], [0, 1]);
  now += 3600; // a long quiet gives back the limit and no more
  for (let i = 0; i < 60; i++) assert.equal(limiter.take('a', 60), 0);
  assert.equal(limiter.take('a', 60), 1);
  const slow = new RateLimiter({ now: () => now });
  for (let i = 0; i < 6; i++) slow.take('a', 6);
  assert.equal(slow.take('a', 6), 10); // six a minute: the next in ten seconds
});

test('rate limit: the address a request counts under, behind a proxy and not', () => {
  const address = (remoteAddress, forwarded) => clientAddress({ socket: { remoteAddress }, headers: forwarded == null ? {} : { 'x-forwarded-for': forwarded } });
  for (const a of ['127.0.0.1', '10.1.2.3', '172.16.0.1', '172.31.9.9', '192.168.1.5', '169.254.1.1', '::1', 'fd00::1', 'fe80::1', '::ffff:10.0.0.1']) assert.ok(isPrivateAddress(a), a);
  for (const a of ['203.0.113.7', '172.32.0.1', '11.0.0.1', '2001:db8::1', '::ffff:203.0.113.7', '']) assert.ok(!isPrivateAddress(a), a);
  // Reached directly: the socket's address, whatever the header claims.
  assert.equal(address('203.0.113.7', '198.51.100.1'), '203.0.113.7');
  assert.equal(address('::ffff:203.0.113.7'), '203.0.113.7');
  // Behind a proxy: the last address a proxy added that isn't another proxy's.
  assert.equal(address('127.0.0.1', '203.0.113.7'), '203.0.113.7');
  assert.equal(address('10.0.0.2', 'made-up, 198.51.100.1, 203.0.113.7, 10.0.0.9'), '203.0.113.7');
  assert.equal(address('127.0.0.1', '192.168.1.20, 10.0.0.9'), '192.168.1.20'); // a client on the proxy's own network
  assert.equal(address('127.0.0.1'), '127.0.0.1');
  assert.equal(address('127.0.0.1', ' , '), '127.0.0.1');
  // IPv6 counts by its /64.
  assert.equal(address('2001:db8:0:1:aaaa:bbbb:cccc:dddd'), '2001:db8:0:1');
  assert.equal(address('2001:0db8::1'), '2001:db8:0:0');
  assert.equal(address('::1', '2001:db8:5::9'), '2001:db8:5:0');
});

test('search log: typing counts as the search it ends on, each client apart', () => {
  let now = 5000;
  const log = new SearchLog({ now: () => now });
  const queries = (settled) => settled.map((s) => `${s.query}${s.empty ? ' (nothing)' : ''}`);
  assert.equal(loggedQuery('  Budget   2026 '), 'budget 2026');
  assert.equal(loggedQuery('x'.repeat(500)).length, 200);
  // "b", "bu", "bud"… as the box sends them, then backing up a letter: all one search.
  for (const q of ['b', 'bu', 'bud', 'budg', 'budge', 'budget', 'budge']) { assert.deepEqual(log.note('ann', q, false), []); now += 0.2; }
  assert.deepEqual(log.note('ben', 'Zebra', true), []); // someone else's search doesn't end hers
  // A search that doesn't carry on from the last one settles it.
  assert.deepEqual(queries(log.note('ann', 'holiday rota', true)), ['budge']);
  // Nothing more for a while settles the rest, the longest waiting first, at the time each was made.
  const benAt = now;
  now += 31;
  const settled = log.settled();
  assert.deepEqual(queries(settled), ['zebra (nothing)', 'holiday rota (nothing)']);
  assert.equal(settled[0].at, benAt);
  assert.deepEqual(log.settled(), []);
  // After the wait, carrying on from the last search is a new one; and the same search twice in a row is one.
  log.note('ann', 'bud', false);
  now += 31;
  assert.deepEqual(queries(log.note('ann', 'budget', false)), ['bud']);
  assert.deepEqual(log.note('ann', 'budget', false), []);
  now += 31;
  assert.deepEqual(queries(log.settled()), ['budget']);
});
