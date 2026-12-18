// node --expose-gc scripts/bench-search.js [samples] [pages] [--browser]
// TEST_DATABASE_URL selects a disposable PostgreSQL schema, as in npm test.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';

const args = process.argv.slice(2).filter((a) => a !== '--browser');
const samples = Number(args[0] || 50), pages = Number(args[1] || 10_000);
if (!Number.isSafeInteger(samples) || samples < 1 || !Number.isSafeInteger(pages) || pages < samples * 2) {
  throw Error('Use positive integer sample and page counts, with at least two pages per sample');
}
const dir = mkdtempSync(join(tmpdir(), 'bench-search-'));
process.env.HTML_SERVER_HOME = dir;
const { Vocabulary, queryWords, snippet } = await import('../src/text.js');
const { backend, onPostgres, testDatabase } = await import('../test/fixture.js');
const db = await testDatabase(dir);

// Deterministic, mostly distinct words, plus common prose, repeated titles, a
// range of match frequencies, private pages and hits near the ends of bodies.
let seed = 42;
function token() {
  let s = '';
  for (let i = 0, n = 5 + (seed % 9); i < n; i++) {
    seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
    s += String.fromCharCode(97 + ((seed >>> 16) % 26));
  }
  return s;
}
const prose = 'We reviewed the plan for this month and compared our findings with the previous report. ';
const typos = [];
function populate(store) {
  const owner = store.userForToken(store.createUser('owner')).id;
  store.tx(() => {
    for (let i = 1; i <= pages; i++) {
      const words = Array.from({ length: 12 }, token);
      typos.push(words[0].slice(0, 2) + (words[0][2] === 'z' ? 'a' : 'z') + words[0].slice(3));
      const title = (i % 17 === 0 ? 'Garden budget' : i % 3 ? 'Project report' : 'Review') + ' ' + i;
      const slug = `notes/report-${i}.html`;
      const body = `${title} ${prose.repeat(2 + i % 13)}${words.join(' ')}`
        + (i % 7 ? '' : ' budget planning') + (i % 41 ? '' : ' gardening studies');
      const id = store.run('INSERT INTO artifacts (owner_id, slug, title, state, share_id, visibility, latest_version, created_at, updated_at)'
        + " VALUES (?,?,?,'active',?,?,1,?,?)", owner, slug, title, String(i), i % 11 ? 'public' : 'private', i, i).lastInsertRowid;
      store.index(Number(id), body);
    }
  });
  if (onPostgres) store.db.raw('VACUUM ANALYZE artifacts_fts, artifacts, users');
  return owner;
}

function report(name, times) {
  times.sort((a, b) => a - b);
  const p = (n) => times[Math.ceil(n * times.length) - 1].toFixed(2).padStart(9);
  console.log(name.padEnd(36), p(0.5), p(0.95));
}

function measure(name, fn) {
  const times = [];
  for (let i = 0; i < samples; i++) {
    const t = performance.now();
    fn(i);
    times.push(performance.now() - t);
  }
  report(name, times);
}

// Start with a new document and an empty dialog cache on each trial. Stop
// when the dialog inserts its results, before layout or paint.
async function browserSearch(base) {
  const { chromium } = await import('playwright');
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    for (const q of ['th', 'rep', 'gardning']) {
      const times = [];
      for (let i = 0; i <= samples; i++) {
        await page.goto(base + '/docs');
        await page.keyboard.press('Control+k');
        await page.locator('.search-modal input').waitFor();
        const ms = await page.evaluate((q) => new Promise((resolve, reject) => {
          const input = document.querySelector('.search-modal input');
          const results = document.querySelector('.search-results');
          const status = document.querySelector('.search-status');
          const timeout = setTimeout(() => reject(Error('No search response for ' + q)), 10000);
          const observer = new MutationObserver(() => {
            if (status.textContent === 'Searching…') return;
            if (status.textContent && status.textContent !== 'No matches.') reject(Error(status.textContent));
            else resolve(performance.now() - start);
            clearTimeout(timeout);
            observer.disconnect();
          });
          observer.observe(results, { childList: true });
          observer.observe(status, { childList: true });
          input.value = q;
          const start = performance.now();
          input.dispatchEvent(new Event('input', { bubbles: true }));
        }), q);
        if (i) times.push(ms);
      }
      report('Chromium input to results / ' + q, times);
    }
  } finally {
    await browser.close();
  }
}

// Include server logging, loopback HTTP and JSON parsing.
async function httpSearch(store) {
  const { makeServer } = await import('../src/server.js');
  const server = makeServer(store);
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  try {
    const base = `http://127.0.0.1:${server.address().port}`;
    for (const q of ['th', 'rep', 'gardning']) {
      const url = `${base}/api/search?q=${q}&limit=12&projection=brief`;
      const times = [];
      for (let i = 0; i <= samples; i++) {
        const t = performance.now();
        const response = await fetch(url);
        const data = await response.json();
        if (i) times.push(performance.now() - t);
        if (!response.ok || data.query !== q || !Array.isArray(data.results)) throw Error('Search request failed');
      }
      report('HTTP / ' + q, times);
    }
    if (process.argv.includes('--browser')) await browserSearch(base);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

try {
  const s = db.open();
  const owner = populate(s);
  console.log(`${backend}, ${process.version}, ${pages} pages, ${s.search.terms(s).length} terms, ${samples} samples (ms)`);
  console.log(''.padEnd(36), '      p50       p95');
  // Cold = fresh connection, prepared statements and JS caches. Exclude
  // startup/migrations, leave the OS and database page caches alone.
  for (const [method, q] of [['list', 'th'], ['count', 'th'], ['list', 'gardning']]) {
    const times = [];
    for (let i = 0; i < samples; i++) {
      const fresh = db.open();
      const t = performance.now();
      fresh[method](null, { q, limit: 12 });
      times.push(performance.now() - t);
      await fresh.close();
      fresh.vocab = null; // The PostgreSQL fixture retains closed handles until drop().
    }
    report('cold ' + method + ' / ' + q, times);
    global.gc?.();
  }
  const vocab = s.vocabulary();
  measure('new typos / expansion only', (i) => queryWords(typos[i], vocab));
  measure('new typos / list', (i) => s.list(null, { q: typos[i + samples], limit: 12 }));
  for (const q of ['t', 'th', 'rep', 'garden', 'gardning', 'budget studies', 'the']) {
    const opts = { q, limit: 12 };
    s.list(null, opts);
    measure('warm / ' + q, () => s.list(null, opts));
  }
  for (const q of ['th', 'budgt']) {
    const opts = { q, limit: 48 };
    // A different offset on each call forces a new rank and sort every time.
    measure('new rank 48, no snippets / ' + q, (i) => s.list(null, { ...opts, snippets: 0, offset: i + 1 }));
    measure('count / ' + q, () => s.count(null, opts));
    s.list(null, opts);
    measure('warm list 48 + count / ' + q, () => { s.list(null, opts); s.count(null, opts); });
  }
  const text = prose.repeat(650) + 'gardening budget', words = queryWords('gardning budget', vocab);
  measure('snippet / 10k words, last hit', () => snippet(text, words));
  const write = [], after = [];
  for (let i = 0; i < samples; i++) {
    const t = performance.now();
    s.putVersion(owner, 'edit.html', '<title>Garden</title> ' + token());
    const end = performance.now();
    s.list(null, { q: 'gardning', limit: 12 });
    write.push(end - t);
    after.push(performance.now() - end);
  }
  report('write / putVersion', write);
  report('first list after write / gardning', after);
  await httpSearch(s);

  // Unlike a local edit, the reader has no page delta. Check a new term
  // that can only match via typo correction before accepting the timing.
  const writer = db.open(), remote = [];
  try {
    for (let i = 0; i < samples; i++) {
      const [term, q] = i % 2 ? ['platypus', 'platypusx'] : ['axolotl', 'axoltl'];
      writer.putVersion(owner, 'peer.md', '# ' + term);
      const t = performance.now();
      const hits = s.list(null, { q, limit: 12 });
      const ms = performance.now() - t;
      if (!hits.some((p) => p.slug === 'peer.md')) {
        console.log('first list after external write      stale result');
        break;
      }
      remote.push(ms);
    }
    if (remote.length === samples) report('first list after external write', remote);
  } finally {
    await writer.close();
  }
  await s.close();

  const ids = new Vocabulary(Array.from({ length: 110_000 }, (_, i) => 'token' + String(i).padStart(6, '0')));
  ids.alternatives('warmup');
  measure('typo / 110k similar identifiers', () => {
    ids.memo.clear();
    ids.alternatives('tokne');
  });
} finally {
  await db.drop();
  rmSync(dir, { recursive: true, force: true });
}
