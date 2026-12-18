// Text helpers: HTML → visible text (for search and diffs), fuzzy word matching,
// FTS5 query building, search snippets, and line diffs (unified + grouped for the
// side-by-side view).
import {
  RESERVED_SLUGS, DIFF_CONTEXT_LINES, DIFF_MAX_CELLS, DIFF_MAX_STEPS, EXCERPT_WORDS, FUZZY_CUTOFF, FUZZY_MAX_EXPANSIONS, FUZZY_MIN_LEN, MAX_QUERY_CHARS, MAX_QUERY_WORDS,
  MAX_PROXIMITY_TERMS, MAX_SPLITS, MAX_WORD_FORMS, PAGE_EXT_RE, PROXIMITY_WORDS, SCRIPT_TEXT_CHARS, SNIPPET_WORDS, SPLIT_MIN_LEN, SPLIT_PART_MIN, STOPWORDS, TYPO_MIN_LEN,
} from './config.js';
import { linkPath } from './paths.js';

export class ApiError extends Error {
  constructor(status, message, details) {
    super(message);
    this.status = status;
    this.details = details; // optional public recovery information, never the underlying exception
  }
}

// --- HTML → text --------------------------------------------------------------
// A regex pass, not a full parser: good enough to index and diff what a reader
// sees. Script/style/noscript bodies are dropped; block elements become line breaks.
const BLOCK = new Set(['p', 'div', 'li', 'br', 'tr', 'td', 'th', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'section',
  'article', 'header', 'footer', 'table', 'ul', 'ol', 'pre', 'blockquote', 'hr', 'dt', 'dd', 'title']);
const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', mdash: '—', ndash: '–',
  hellip: '…', rsquo: '’', lsquo: '‘', ldquo: '“', rdquo: '”', middot: '·', bull: '•', copy: '©', times: '×' };

export function decodeEntities(s) {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => {
    if (e[0] === '#') {
      const code = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      try { return String.fromCodePoint(code); } catch { return m; }
    }
    return ENTITIES[e.toLowerCase()] ?? m;
  });
}

function visibleText(doc) {
  return decodeEntities(doc
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(script|style|noscript)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, ' ')
    .replace(/<[!?][^>]*>/g, ' ')
    .replace(/<\/?([a-zA-Z][\w-]*)\b[^>]*>/g, (_, tag) => (BLOCK.has(tag.toLowerCase()) ? '\n' : '')));
}

/** { title from <title>, visible text on one line } for indexing. */
export function extractText(doc) {
  const m = doc.match(/<title\b[^>]*>([\s\S]*?)<\/title\s*>/i);
  const title = m ? decodeEntities(m[1]).replace(/\s+/g, ' ').trim() : '';
  return { title, body: visibleText(doc).replace(/\s+/g, ' ').trim() };
}

/** The content of <meta name="NAME" content="...">, or ''. */
export function metaContent(doc, name) {
  for (const tag of doc.match(/<meta\b[^>]*>/gi) || []) {
    if (new RegExp(`\\bname\\s*=\\s*["']?${name}["'\\s>/]`, 'i').test(tag)) {
      const m = tag.match(/\bcontent\s*=\s*(?:"([^"]*)"|'([^']*)')/i);
      if (m) return (m[1] ?? m[2]).trim();
    }
  }
  return '';
}

/**
 * The pages a page links to on this server: href values like "/pages/x.html",
 * "/x.html" or a bare relative "x.html" / "./x". Returns candidate slugs (deduplicated);
 * whether each one exists is decided when the graph is drawn, so a link to a page
 * uploaded later starts counting then.
 */
export function extractLinks(doc, { isSlug = () => true, basePath = '' } = {}) {
  const out = new Set();
  for (const m of doc.matchAll(/\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi)) {
    let href = (m[1] ?? m[2] ?? m[3] ?? '').trim().replace(/[?#].*$/, '');
    if (!href || /^[a-z][a-z0-9+.-]*:|^\/\//i.test(href)) continue; // other sites, mailto:, data:, …
    try { href = decodeURIComponent(href); } catch { continue; }
    const slug = linkPath(href, basePath);
    if (slug && !RESERVED_SLUGS.has(slug.split('/')[0].toLowerCase()) && isSlug(slug)) out.add(slug);
  }
  return [...out];
}

/** Visible text, one line per block element: what a reader would call "the content". */
export function extractLines(doc) {
  return visibleText(doc).split('\n').map((l) => l.replace(/\s+/g, ' ').trim()).filter(Boolean);
}

// Pages that draw themselves (a board of tickets, a quiz, a chart's messages) keep much
// of their text in their scripts. The string literals there that read as prose (two or
// more words, not CSS, markup or code) are kept for search; one-word strings are mostly
// keys, classes and event names, so they're left out. Comments are matched first, so a
// quote inside one doesn't start a string. A script past LIBRARY_BYTES is taken to be a
// library pasted in, whose messages aren't the page's.
const JS_STRINGS = /\/\*[\s\S]*?\*\/|\/\/[^\n]*|(["'`])((?:\\[\s\S]|(?!\1)[^\\])*)\1/g;
const CODE_LIKE = new RegExp([
  /^[.#[(:@/]|^(?:px|r?em)\b|[{};=<>|\\]|&&|=>/, // selectors, markup, code
  /\[[\w-]+[\]=~|^$*]|\p{L},\p{L}|\d(?:px|r?em|v[hw]|ms|deg)\b|^[\w-]+:\s*\S+$/, // attribute selectors, font lists, lengths, declarations
  /\b(?:rgba?|hsla?|calc|var|url|translate\w*|rotate|scale|cubic-bezier)\(/,
].map((r) => r.source).join('|'), 'u');
const LIBRARY_BYTES = 100 * 1024;
const unescapeJs = (s) => s.replace(/\\(?:u\{([0-9a-f]+)\}|u([0-9a-f]{4})|x([0-9a-f]{2})|([\s\S]))/gi, (_, u1, u2, x, c) => {
  if (c != null) return 'nrtfvb'.includes(c) ? ' ' : c;
  try { return String.fromCodePoint(parseInt(u1 ?? u2 ?? x, 16)); } catch { return ' '; }
});
const prose = (s, minWords) => (s.match(/(?:^|\s)\S*\p{L}{2}/gu) || []).length >= minWords && !CODE_LIKE.test(s)
  && (s.match(/[\p{L}\s]/gu) || []).length >= s.length * 0.7;

/** Prose from a page's inline scripts, one string per line (and JSX text, in text/babel ones). */
export function scriptText(doc) {
  const out = new Set();
  let size = 0;
  const keep = (s, minWords = 2) => {
    s = s.replace(/\s+/g, ' ').trim();
    if (size < SCRIPT_TEXT_CHARS && !out.has(s) && prose(s, minWords)) { out.add(s); size += s.length; }
  };
  for (const [, attrs, code] of doc.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi)) {
    if (/\bsrc\s*=/i.test(attrs) || code.length > LIBRARY_BYTES) continue;
    const type = (attrs.match(/\btype\s*=\s*["']?([^"'\s>]+)/i)?.[1] || '').toLowerCase();
    if (/template|html/.test(type)) { visibleText(code).split('\n').forEach((l) => keep(l, 1)); continue; }
    if (/babel|jsx/.test(type)) for (const [, t] of code.matchAll(/>([^<>{}]+)</g)) keep(decodeEntities(t), 1);
    for (const [, quote, body] of code.matchAll(JS_STRINGS)) {
      if (!quote) continue; // a comment
      const text = quote === '`' ? body.replace(/\$\{[^}]*\}/g, ' ') : body; // `${n} pages` reads as " pages"
      visibleText(unescapeJs(text)).split('\n').forEach((l) => keep(l));
    }
  }
  return [...out].join('\n');
}

/**
 * What a page is called, for the search index: its file name as words
 * ("kmeans-step-through.html" → "kmeans step through"), joined-up words also apart
 * ("ObsidianFlavoredMarkdown" → "Obsidian Flavored Markdown"), hyphenated title words
 * also together ("k-means" → "kmeans"), then `more` (its aliases and tags).
 */
export function searchName(slug, title, more = []) {
  const name = slug.replace(PAGE_EXT_RE, '').replace(/[-_.]+/g, ' ');
  const apart = `${name} ${title}`.split(/\s+/).map((w) => [w, w.replace(/(\p{Ll}|\p{N})(?=\p{Lu})|(\p{Lu})(?=\p{Lu}\p{Ll})/gu, '$1$2 ')])
    .filter(([w, split]) => split !== w).map(([, split]) => split);
  const joined = (title.match(/\p{L}+(?:-\p{L}+)+/gu) || []).map((w) => w.replace(/-/g, ''));
  return [name, ...apart, ...joined, ...more].join(' ');
}

// --- Fuzzy matching -------------------------------------------------------------
// Ratcliff/Obershelp similarity, as in Python's difflib.SequenceMatcher.ratio():
// 2 * matching characters / total characters, where matches are found by taking
// the longest common substring and recursing on both sides of it.
let rowA = new Uint16Array(64), rowB = new Uint16Array(64); // reused: this runs for many words per search
function matching(a, b) {
  if (!a.length || !b.length) return 0;
  if (rowA.length <= b.length) [rowA, rowB] = [new Uint16Array(b.length + 1), new Uint16Array(b.length + 1)];
  let best = 0, ai = 0, bi = 0, prev = rowA, cur = rowB;
  prev.fill(0, 0, b.length + 1);
  for (let i = 1; i <= a.length; i++) {
    cur[0] = 0;
    for (let j = 1; j <= b.length; j++) {
      if (a[i - 1] !== b[j - 1]) { cur[j] = 0; continue; }
      cur[j] = prev[j - 1] + 1;
      if (cur[j] > best) { best = cur[j]; ai = i - best; bi = j - best; }
    }
    [prev, cur] = [cur, prev];
  }
  if (!best) return 0;
  return best + matching(a.slice(0, ai), b.slice(0, bi)) + matching(a.slice(ai + best), b.slice(bi + best));
}

export function similarity(a, b) {
  return a.length + b.length ? (2 * matching(a, b)) / (a.length + b.length) : 1;
}

// Per call to closeMatches: how many of each character the typed word has, and how many
// of those the word being tried has used.
const NEED = new Int32Array(65536), USED = new Int32Array(65536);
const better = (score, term, hit) => !hit || score > hit[0] || (score === hit[0] && term > hit[1]);

/**
 * Up to n words from vocab at least `cutoff` similar to word, best first, leaving out any
 * that `skip` says to. A word also counts if its *beginning* is close to what was typed,
 * so a typo while still typing ("gardn") finds the longer word ("gardening"); those rank
 * just below whole-word matches. Most words are ruled out without working out the ratio:
 * the characters it matches can't outnumber the characters the two words share.
 */
export function closeMatches(word, vocab, n = FUZZY_MAX_EXPANSIONS, cutoff = FUZZY_CUTOFF, skip = null) {
  const len = word.length, hits = [];
  const limit = n < 0 ? Infinity : Math.trunc(n);
  if (!limit) return [];
  let prefix, prefixScore;
  for (let i = 0; i < len; i++) NEED[word.charCodeAt(i)]++;
  for (const w of vocab) {
    // Even a perfect subsequence can't match more than the shorter length.
    // Very long terms can still match at the start. Never scan their tails.
    if (!len && !w.length) continue;
    const last = hits[limit - 1];
    const longest = w.length === len && word !== w ? len - 1 : Math.min(len, w.length);
    const wholeMax = (2 * longest) / (len + w.length);
    const startMax = w.length > len && len >= 4 ? (w.startsWith(word) ? 1 : (len - 1) / len) * 0.98 : 0;
    const bound = Math.max(wholeMax, startMax);
    if (bound < cutoff || !better(bound, w, last)) continue;
    const end = wholeMax >= cutoff ? w.length : len;
    let shared = 0, sharedStart = 0;
    for (let i = 0; i < end; i++) {
      const c = w.charCodeAt(i);
      if (USED[c] < NEED[c]) { USED[c]++; shared++; }
      if (i === len - 1) sharedStart = shared;
    }
    for (let i = 0; i < end; i++) USED[w.charCodeAt(i)] = 0;
    const whole = Math.min(wholeMax, (2 * shared) / (len + w.length));
    const start = startMax && Math.min(startMax, (sharedStart / len) * 0.98);
    const upper = Math.max(whole, start);
    if (upper < cutoff || !better(upper, w, last) || skip?.(w)) continue;
    // The prefix is only a fallback. Never raise the whole-word cutoff
    // to the current best score, or the fallback can change the ranking.
    let r = whole >= cutoff ? similarity(word, w) : 0;
    if (r < cutoff && start >= cutoff) {
      if (!prefix || !w.startsWith(prefix)) {
        prefix = w.slice(0, len);
        prefixScore = similarity(word, prefix) * 0.98;
      }
      r = prefixScore;
    }
    if (r >= cutoff && better(r, w, last)) {
      // Only the best few are needed. Preserve descending lexical tie breaks.
      let i = hits.length;
      while (i && better(r, w, hits[i - 1])) i--;
      hits.splice(i, 0, [r, w]);
      if (hits.length > limit) hits.pop();
    }
  }
  for (let i = 0; i < len; i++) NEED[word.charCodeAt(i)] = 0;
  return hits.slice(0, n).map(([, w]) => w);
}

/**
 * Other forms of an English word, by rule rather than from a dictionary: "studies" →
 * study, studied; "running" → run; "make" → making. Most aren't words; callers keep the
 * ones some page uses.
 */
export function wordForms(word) {
  const stems = new Set([word]);
  if (word.length >= 4) {
    if (word.endsWith('ies')) stems.add(word.slice(0, -3) + 'y');
    if (word.endsWith('es')) stems.add(word.slice(0, -2));
    if (word.endsWith('s') && !word.endsWith('ss')) stems.add(word.slice(0, -1));
    if (word.endsWith('ied')) stems.add(word.slice(0, -3) + 'y');
    if (word.endsWith('ed') && !word.endsWith('eed')) stems.add(word.slice(0, -2)).add(word.slice(0, -1));
    if (word.endsWith('ing')) stems.add(word.slice(0, -3)).add(word.slice(0, -3) + 'e');
  }
  for (const s of [...stems]) if (/([^aeiouslz])\1$/.test(s)) stems.add(s.slice(0, -1)); // plott → plot, runn → run
  const forms = new Set();
  for (const s of stems) {
    if (s.length < 3 || !/[aeiouy]/.test(s.slice(0, -1))) continue; // "thing" isn't "th" + ing
    forms.add(s).add(`${s}s`).add(`${s}es`).add(`${s}ed`).add(`${s}ing`);
    if (s.endsWith('e')) forms.add(`${s}d`).add(`${s.slice(0, -1)}ing`);
    if (/[^aeiou]y$/.test(s)) forms.add(`${s.slice(0, -1)}ies`).add(`${s.slice(0, -1)}ied`);
    if (/^[^aeiou]*[aeiou][^aeiouwxy]$/.test(s)) forms.add(`${s}${s.at(-1)}ing`).add(`${s}${s.at(-1)}ed`); // plot → plotting
  }
  forms.delete(word);
  return [...forms];
}

// One bit per distinct UTF-16 code unit, modulo 32. Collisions only admit
// extra candidates. similarity() uses UTF-16 code units too.
function letters(word) {
  let mask = 0;
  for (let i = 0; i < word.length; i++) mask |= 1 << (word.charCodeAt(i) & 31);
  return mask;
}

// Bulk vocabulary reads avoid allocating a database result object for every
// term. Neither tokenizer includes whitespace in a term. A missing count is 1.
export function unpackTerms(text, counts) {
  if (!text) return [];
  const terms = text.split('\n');
  for (let i = 0; i < terms.length; i++) {
    const term = terms[i], space = term.indexOf(' ');
    if (space === -1) counts?.push(1);
    else {
      counts?.push(Number(term.slice(space + 1)));
      terms[i] = term.slice(0, space);
    }
  }
  return terms;
}

/** Indexed words, with optional document frequencies for incremental updates. */
export class Vocabulary {
  constructor(terms, counts) {
    this.terms = Array.isArray(terms) ? terms : [...terms];
    this.counts = counts;
    this.positions = null;
    this.masks = null;
    this.memo = new Map();
  }

  // A Map entry for every string costs more to build than all the masks.
  // Keep small buckets of array offsets and compare the full term on lookup.
  bucket(word) {
    let hash = 0;
    for (let i = 0; i < word.length; i++) hash = (31 * hash + word.charCodeAt(i)) | 0;
    return this.positions[hash & 4095] ??= [];
  }

  position(word) {
    if (!this.positions) {
      this.positions = [];
      for (let i = 0; i < this.terms.length; i++) this.bucket(this.terms[i]).push(i);
    }
    return this.bucket(word).find((i) => this.terms[i] === word);
  }

  has(word) { return this.position(fold(word)) != null; }

  /** Each input contains a page's distinct terms, as tokenized by the database. */
  replace(before, after) {
    for (const term of before) if (!after.has(term)) this.#adjust(term, -1);
    for (const term of after) if (!before.has(term)) this.#adjust(term, 1);
  }

  replaceCounts(before, after) {
    for (const [term, count] of before) {
      const delta = (after.get(term) ?? 0) - count;
      if (delta) this.#adjust(term, delta);
    }
    for (const [term, count] of after) if (!before.has(term)) this.#adjust(term, count);
  }

  #adjust(term, delta) {
    const i = this.position(term);
    if (i != null) {
      this.counts[i] += delta;
      if (this.counts[i]) return;
      // Keep the scan dense. Order doesn't matter, as ties compare the words.
      const last = this.terms.length - 1;
      const bucket = this.bucket(term);
      bucket.splice(bucket.indexOf(i), 1);
      if (i !== last) {
        const moved = this.bucket(this.terms[last]);
        moved[moved.indexOf(last)] = i;
      }
      this.terms[i] = this.terms[last];
      this.counts[i] = this.counts[last];
      if (this.masks) { this.masks[i] = this.masks[last]; this.masks.pop(); }
      this.terms.pop();
      this.counts.pop();
      this.memo.clear();
    } else {
      this.bucket(term).push(this.terms.length);
      this.terms.push(term);
      this.counts.push(delta);
      this.masks?.push(letters(term));
      this.memo.clear();
    }
  }

  *candidates(word) {
    const masks = this.masks ??= this.terms.map(letters);
    const len = word.length, mask = letters(word);
    // A candidate is at least len - 1 long. A whole match thus needs at
    // least cutoff * (2*len - 1) / 2 characters. A prefix needs even more.
    // Each missing bit rules out at least one character from both matches.
    const missing = len - Math.ceil(FUZZY_CUTOFF * (2 * len - 1) / 2);
    // Visit likely tie winners first. Neither pruning nor correctness depends
    // on the ordering (incremental removals can move terms).
    const reverse = this.terms[0] < this.terms[masks.length - 1];
    for (let j = 0; j < masks.length; j++) {
      const i = reverse ? masks.length - j - 1 : j;
      let bits = mask & ~masks[i], left = missing;
      while (bits && left-- > 0) bits &= bits - 1;
      if (bits) continue;
      const t = this.terms[i];
      if (t.length >= len - 1 && !t.startsWith(word)) yield t;
    }
  }

  /** Whether some page has this word or a longer word it starts: what the prefix query finds as typed. */
  begins(word) {
    const w = fold(word);
    if (this.has(w)) return true;
    for (const t of this.terms) if (t.startsWith(w)) return true;
    return false;
  }

  /**
   * Indexed words a typed word matches besides the ones it starts: its other forms,
   * then close misspellings. A misspelling may be a letter short, not more: "rotate"
   * holds "rate", and "share" holds "are", but nobody typing those meant them. And a
   * misspelling is only looked for when the word is long enough to tell one (TYPO_MIN_LEN)
   * and finds nothing as typed: "docker", on a site with pages about Docker, doesn't
   * also mean "blocker".
   */
  alternatives(word) {
    let alts = this.memo.get(word);
    if (!alts) {
      const forms = wordForms(word).filter((w) => !w.startsWith(word) && this.has(w)).slice(0, MAX_WORD_FORMS);
      const typos = word.length >= TYPO_MIN_LEN && !this.begins(word);
      alts = [...forms, ...(typos ? closeMatches(word, this.candidates(word), FUZZY_MAX_EXPANSIONS, FUZZY_CUTOFF,
        forms.length ? (w) => forms.includes(w) : null) : [])];
      if (this.memo.size >= 1000) this.memo.clear();
      this.memo.set(word, alts);
    }
    return alts;
  }

  /**
   * A word run together, as the two indexed words it may be: "ratelimit" → ["rate limit"],
   * each to be matched as a phrase. None for a short word or one that doesn't come apart
   * into words pages use.
   */
  splits(word) {
    const out = [];
    if (word.length < SPLIT_MIN_LEN) return out;
    for (let k = SPLIT_PART_MIN; k <= word.length - SPLIT_PART_MIN && out.length < MAX_SPLITS; k++) {
      if (this.has(word.slice(0, k)) && this.has(word.slice(k))) out.push(`${word.slice(0, k)} ${word.slice(k)}`);
    }
    return out;
  }
}

// A search as typed: words, "quoted phrases", and either with a - before it to leave pages
// out. The - counts only at the start of a word, so "ACC-18" and "k-means" are still two
// words each; a quote that never closes is ignored.
const QUERY_PART = /(?:(?<=^|\s)(-))?(?:"([^"]*)"|([\p{L}\p{N}_]+))/gu;

/**
 * The terms of a query, lowercased. A plain word has `also`: what it matches besides the
 * indexed words it's a prefix of (none with `typos: false`): its other forms and close
 * misspellings (not for 1-2 letter words), the word it makes with the one typed next to
 * it ("back up" → "backup"), and the two words it may be, run together ("backup" →
 * "back up", matched as a phrase). A quoted phrase has `phrase`, its words, which match
 * whole and in that order, with no typos. `not` marks a term whose pages are left out
 * (`-draft`, `-"first draft"`); it matches whole words only. `optional` marks a plain
 * word the search doesn't insist on (STOPWORDS), when it has other words to find.
 */
export function queryWords(q, vocab = [], { typos = true, hasTerm } = {}) {
  if (q.length > MAX_QUERY_CHARS) throw new ApiError(400, `a search is at most ${MAX_QUERY_CHARS} characters`);
  const terms = [];
  let count = 0;
  for (const [, minus, quoted, plain] of q.toLowerCase().matchAll(QUERY_PART)) {
    const not = minus ? { not: true } : {};
    if (plain) terms.push({ word: plain, also: [], ...not });
    else {
      const phrase = quoted.match(/[\p{L}\p{N}_]+/gu);
      if (!phrase) continue;
      terms.push({ word: phrase.join(' '), also: [], phrase, ...not });
    }
    // Underscores also separate tokens in both full-text indexes.
    count += terms.at(-1).word.match(/[\p{L}\p{N}]+/gu)?.length || 1;
    if (count > MAX_QUERY_WORDS) throw new ApiError(400, `a search is at most ${MAX_QUERY_WORDS} words`);
  }
  if (!terms.length) throw new ApiError(400, 'empty search');
  if (terms.every((t) => t.not)) throw new ApiError(400, 'a search needs a word to find, not only words to leave out');
  const plain = (t) => t && !t.not && !t.phrase;
  if (terms.some((t) => !t.not && !(plain(t) && STOPWORDS.has(t.word)))) {
    for (const t of terms) if (plain(t) && STOPWORDS.has(t.word)) t.optional = true;
  }
  if (!typos) return terms;
  // A store can supply the vocabulary on demand. Parse and validate first.
  // A joined pair of short words may still need an exact membership check.
  let v;
  const vocabulary = () => {
    if (!v) {
      const value = typeof vocab === 'function' ? vocab() : vocab;
      v = value instanceof Vocabulary ? value : new Vocabulary(value);
    }
    return v;
  };
  const has = (word) => !v && hasTerm ? hasTerm(fold(word)) : vocabulary().has(word);
  for (const t of terms) {
    if (!plain(t) || t.optional || t.word.length < FUZZY_MIN_LEN) continue;
    if (t.word.length < TYPO_MIN_LEN && t.word.length < SPLIT_MIN_LEN) {
      // Nothing to scan. Only a handful of possible grammatical forms.
      t.also = wordForms(t.word).filter((w) => !w.startsWith(t.word) && has(w)).slice(0, MAX_WORD_FORMS);
    } else {
      const words = vocabulary();
      t.also = [...words.alternatives(t.word), ...words.splits(t.word)];
    }
  }
  // Two words typed next to each other that pages write as one: either may be it. (With
  // both taking it, a page matches by having the two words or the one, as it should.)
  terms.forEach((t, i) => {
    const next = terms[i + 1];
    if (!plain(t) || !plain(next) || (t.optional && next.optional) || !has(t.word + next.word)) return;
    for (const one of [t, next]) if (!one.optional && !one.also.includes(t.word + next.word)) one.also = [...one.also, t.word + next.word];
  });
  return terms;
}

/** The terms a page must match: not the ones left out, nor the ones the search doesn't insist on. */
export const requiredTerms = (words) => words.filter((w) => !w.not && !w.optional);

// `whole`: the word itself, not the longer words it starts.
const ftsTerm = ({ word, also, phrase, not }, whole = false) => (phrase ? `("${phrase.join(' ')}")` : not || whole ? `("${word}")`
  : `(${[`"${word}"*`, ...also.map((w) => `"${w}"`)].join(' OR ')})`);

/**
 * queryWords as an FTS5 query: every word must match (with `any`, at least one), as a
 * prefix or as one of its alternatives (with `exact`, as typed only; with `whole`, as a
 * word of its own), and no page with a term marked `not` (left out of the query with
 * `positive`, for a query inside another). Optional words aren't asked for.
 */
export function ftsMatch(words, { any = false, exact = false, whole = false, positive = false } = {}) {
  const want = requiredTerms(words).map((w) => ftsTerm(exact || whole ? { ...w, also: [] } : w, whole)).join(any ? ' OR ' : ' AND ');
  const without = positive ? [] : words.filter((w) => w.not).map(ftsTerm);
  return without.length ? `(${want}) NOT (${without.join(' OR ')})` : want;
}

/**
 * The terms of a search that should be close together, for ranking: the ones it insists
 * on, or all it looks for when it insists on only one ("sign in": "in" is optional, but a
 * page that says "sign in" is the better answer). Null when there aren't two, or too many.
 */
export function proximityTerms(words) {
  const required = requiredTerms(words);
  const terms = required.length > 1 ? required : words.filter((w) => !w.not);
  return terms.length > 1 && terms.length <= MAX_PROXIMITY_TERMS ? terms : null;
}

/** queryWords as an FTS5 NEAR query: the words (as typed, or longer words they start) and phrases within a few words of each other. Null when there is nothing to be near. */
export function ftsNear(words) {
  const terms = proximityTerms(words);
  if (!terms) return null;
  return `NEAR(${terms.map((t) => (t.phrase ? `"${t.phrase.join(' ')}"` : `"${t.word}"*`)).join(' ')}, ${PROXIMITY_WORDS * (terms.length - 1)})`;
}

/**
 * Plain words in, an FTS5 query out (user input is never FTS syntax).
 * Every word must match (AND): as a prefix ("ube" → "uber"), as another form of it
 * that a page uses ("studies" → "study"), or as an indexed word close enough to be a
 * typo of it ("sheling" → "shelling").
 */
export const ftsQuery = (q, vocab = [], opts) => ftsMatch(queryWords(q, vocab, opts));

// --- Search snippets ----------------------------------------------------------------
// The few words of a page around what matched, matches marked. Made here from the
// indexed text, not with FTS5's snippet(): that runs the query again for each page,
// which for a short prefix ("th" covers thousands of words) costs more than the search.
const WORD = /[\p{L}\p{N}\p{Co}]+/gu; // what FTS5's unicode61 tokenizer counts as a word
const fold = (s) => (/[^\x00-\x7f]/.test(s) ? s.normalize('NFD').replace(/\p{M}/gu, '') : s).toLowerCase();
/** A word as the search index keeps it: lowercase, accents off (what unicode61's remove_diacritics does). */
export const foldWord = fold;

/** Positions of the words in the text and the query terms that matched them. */
function locate(text, words) {
  const tokens = [], at = [];
  for (const m of text.matchAll(WORD)) {
    tokens.push(fold(m[0]));
    at.push(m.index, m.index + m[0].length);
  }
  const hit = new Array(tokens.length).fill(-1);
  for (const [index, term] of words.entries()) {
    if (term.not || term.optional) continue;
    const parts = fold(term.word).match(WORD);
    if (!parts) continue;
    const last = parts.length - 1, alternatives = new Set(term.also.map(fold));
    for (let i = 0; i + last < tokens.length; i++) {
      const end = tokens[i + last];
      if (term.phrase ? end !== parts[last] : !(end.startsWith(parts[last]) || alternatives.has(end))) continue;
      if (!parts.every((part, n) => n === last || tokens[i + n] === part)) continue;
      for (let n = i; n <= i + last; n++) if (hit[n] < 0) hit[n] = index;
    }
    // An alternative of several words ("rate limit" for "ratelimit"): those words, whole and in order.
    for (const alt of alternatives) {
      const several = alt.includes(' ') && alt.match(WORD);
      if (!several) continue;
      for (let i = 0; i + several.length <= tokens.length; i++) {
        if (!several.every((part, n) => tokens[i + n] === part)) continue;
        for (let n = i; n < i + several.length; n++) if (hit[n] < 0) hit[n] = index;
      }
    }
  }
  return { at, hit };
}

/** The whole text, with the same matches marked as in a snippet. */
export function highlightTitle(text, words) {
  const found = locate(text, words);
  return found.hit.length ? cut(text, found, 0, found.hit.length) : text;
}

/**
 * The `size` words of hit[lo, hi) holding the most different terms, then the most
 * matches; the first such, with its matches centred. { start, end, score }, score 0
 * (and the opening words) where nothing matches.
 */
function bestWindow(hit, terms, size, lo = 0, hi = hit.length) {
  const count = new Array(terms).fill(0);
  let start = lo, bestScore = 0, distinct = 0, total = 0;
  for (let i = lo; i < hi; i++) {
    if (hit[i] >= 0) { if (!count[hit[i]]++) distinct++; total++; }
    const out = i - size;
    if (out >= lo && hit[out] >= 0) { if (!--count[hit[out]]) distinct--; total--; }
    const score = distinct * (size + 1) + total;
    if (score > bestScore) { bestScore = score; start = Math.max(lo, i - size + 1); }
  }
  if (bestScore) { // centre the matches in it
    let first = -1, last = -1;
    for (let i = start; i < Math.min(hi, start + size); i++) if (hit[i] >= 0) { if (first < 0) first = i; last = i; }
    start = Math.max(lo, Math.min(hi - size, first - Math.floor((size - (last - first + 1)) / 2)));
  }
  return { start, end: Math.min(hi, start + size), score: bestScore };
}

/** Words [start, end) of `text` as written, matches between \u0001 and \u0002 and '…' where it was cut. */
function cut(text, { at, hit }, start, end) {
  const n = hit.length;
  let s = start ? '…' : text.slice(0, at[0]);
  for (let i = start; i < end; i++) {
    if (i > start) s += text.slice(at[2 * i - 1], at[2 * i]);
    const w = text.slice(at[2 * i], at[2 * i + 1]);
    s += hit[i] >= 0 ? `\u0001${w}\u0002` : w;
  }
  return s + (end < n ? '…' : text.slice(at[2 * n - 1]));
}

/**
 * About `size` words of `text` with as many of the query's words (from queryWords) as it
 * can hold, matches between \u0001 and \u0002 and '…' where it was cut, as FTS5's
 * snippet() gives. Where nothing matches, its opening words.
 */
export function snippet(text, words, size = SNIPPET_WORDS) {
  const matchers = [];
  for (const term of words) {
    if (term.not || term.optional) continue;
    const word = fold(term.word);
    if (term.phrase || !/^[\p{L}\p{N}\p{Co}]+$/u.test(word) || term.also.some((a) => a.includes(' '))) {
      return locatedSnippet(text, words, size, locate(text, words));
    }
    matchers.push({ word, also: term.also.map(fold) });
  }
  return simpleSnippet(text, matchers, size);
}

function simpleSnippet(text, words, size) {
  if (!text) return '';
  if (size <= 0) {
    const i = text.search(WORD);
    return i === -1 ? '' : text.slice(0, i) + '…';
  }
  const match = (t) => {
    for (let i = 0; i < words.length; i++) {
      if (t.startsWith(words[i].word) || words[i].also.includes(t)) return i;
    }
    return -1;
  };
  // ASCII folding never changes offsets. For all other text fold individual
  // tokens, keeping the indices of the original string for highlighting.
  const ascii = !/[^\x00-\x7f]/.test(text);
  const input = ascii ? text.toLowerCase() : text;
  const tokens = ascii ? /[a-z0-9]+/g : WORD;
  const width = Math.min(size, text.length);
  const hit = new Int32Array(width), at = new Int32Array(width), count = new Int32Array(words.length);
  let n = 0, first = 0, best = 0, distinct = 0, total = 0;
  let start = 0, from = 0, to = 0;
  // Only keep the last window, and the character bounds of the winner.
  // A score can only improve on a hit, which is then its rightmost hit.
  for (let m; (m = tokens.exec(input)); n++) {
    const k = n % width;
    if (n >= width && hit[k] >= 0) { if (!--count[hit[k]]) distinct--; total--; }
    at[k] = m.index;
    hit[k] = match(ascii ? m[0] : fold(m[0]));
    if (hit[k] >= 0) {
      if (!count[hit[k]]++) distinct++;
      total++;
      const score = distinct * (width + 1) + total;
      if (score > best) {
        best = score;
        first = Math.max(first, n - width + 1);
        while (hit[first % width] < 0) first++;
        start = Math.max(0, first - Math.floor((width - (n - first + 1)) / 2));
        from = start ? at[start % width] : 0;
      }
    }
    if (n === start + width - 1) to = tokens.lastIndex;
  }
  if (!n) return '';
  if (start + width > n) { // End of text: shift the winner back to fill the window.
    start = Math.max(0, n - width);
    from = start ? at[start % width] : 0;
  }
  const cut = start + width < n;
  const marked = text.slice(from, cut ? to : text.length).replace(WORD, (w) => match(fold(w)) >= 0 ? '\u0001' + w + '\u0002' : w);
  return (start ? '…' : '') + marked + (cut ? '…' : '');
}

function locatedSnippet(text, words, size, found) {
  if (!found.hit.length) return '';
  const { start, end } = bestWindow(found.hit, words.length, size);
  return cut(text, found, start, end);
}

/**
 * Up to `count` passages of `text`, each about `size` words and marked as snippet() marks
 * them: the best one, then the best of what is left on either side of those taken, so no
 * two overlap. In the order the page has them; none where nothing matches.
 */
export function excerpts(text, words, count, size = EXCERPT_WORDS, found = locate(text, words)) {
  const free = [[0, found.hit.length]], taken = [];
  while (taken.length < count) {
    let best = null;
    free.forEach(([lo, hi], i) => {
      const w = bestWindow(found.hit, words.length, size, lo, hi);
      if (w.score > (best?.score ?? 0)) best = { ...w, i };
    });
    if (!best) break;
    const [lo, hi] = free[best.i];
    free.splice(best.i, 1, ...[[lo, best.start], [best.end, hi]].filter(([a, b]) => b > a));
    taken.push(best);
  }
  return taken.sort((a, b) => a.start - b.start).map((w) => cut(text, found, w.start, w.end));
}

/** A card and its longer passages can share one scan of the body. */
export function searchPassages(text, words, count) {
  if (!count) return { snippet: snippet(text, words) || null, excerpts: [] };
  const found = locate(text, words);
  return { snippet: locatedSnippet(text, words, SNIPPET_WORDS, found) || null,
    excerpts: excerpts(text, words, count, EXCERPT_WORDS, found) };
}

/**
 * The words a search matched other than as typed, from what its results show (`marked`:
 * titles, snippets and excerpts with their \u0001 \u0002 markers): [{ word, matched }] for
 * each typed word that found a page through a typo or another form of it. Read from the
 * results, never from the index, so it can't name a word of a page the viewer can't see.
 */
export function expansions(words, marked) {
  const seen = new Set();
  for (const s of marked) for (const [, w] of (s || '').matchAll(/\u0001([^\u0002]*)\u0002/g)) seen.add(fold(w));
  return words.filter((w) => !w.not && w.also.length)
    .map((w) => ({ word: w.word, matched: w.also.filter((a) => fold(a).split(' ').every((part) => seen.has(part)) && !fold(a).startsWith(fold(w.word))) }))
    .filter((e) => e.matched.length);
}

// --- Line diffs -------------------------------------------------------------------
/** difflib-style opcodes: [tag, i1, i2, j1, j2] with tag equal|replace|delete|insert. */
export function opcodes(a, b) {
  // Trim the common prefix and suffix first: usually most of the document.
  let pre = 0;
  while (pre < a.length && pre < b.length && a[pre] === b[pre]) pre++;
  let suf = 0;
  while (suf < a.length - pre && suf < b.length - pre && a[a.length - 1 - suf] === b[b.length - 1 - suf]) suf++;
  const A = a.slice(pre, a.length - suf), B = b.slice(pre, b.length - suf);
  // What's left: a table of longest common subsequences when it's small enough, else Myers'
  // diff, which takes time in proportion to how much changed and memory to the lines alone.
  const steps = A.length * B.length <= DIFF_MAX_CELLS ? lcsSteps(A, B) : myersSteps(A, B);

  const codes = [];
  const push = (tag, i1, i2, j1, j2) => {
    if (i1 === i2 && j1 === j2) return;
    const last = codes.at(-1);
    if (last && last[0] === tag) { last[2] = i2; last[4] = j2; return; }
    if (last && tag !== 'equal' && last[0] !== 'equal') { last[0] = 'replace'; last[2] = i2; last[4] = j2; return; }
    codes.push([tag, i1, i2, j1, j2]);
  };
  push('equal', 0, pre, 0, pre);
  let x = pre, y = pre;
  for (const s of steps) {
    if (s === 'e') { push('equal', x, x + 1, y, y + 1); x++; y++; }
    else if (s === 'd') { push('delete', x, x + 1, y, y); x++; }
    else { push('insert', x, x, y, y + 1); y++; }
  }
  push('equal', x, x + suf, y, y + suf);
  return codes;
}

/** The steps ('e' keep, 'd' delete, 'i' insert) from A to B, read off a table of longest common subsequences. */
export function lcsSteps(A, B) {
  const n = A.length, m = B.length, w = m + 1;
  const L = new (Math.min(n, m) < 65536 ? Uint16Array : Uint32Array)((n + 1) * w);
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      L[i * w + j] = A[i] === B[j] ? L[(i + 1) * w + j + 1] + 1 : Math.max(L[(i + 1) * w + j], L[i * w + j + 1]);
    }
  }
  const steps = [];
  let i = 0, j = 0;
  while (i < n && j < m) {
    if (A[i] === B[j]) { steps.push('e'); i++; j++; }
    else if (L[(i + 1) * w + j] >= L[i * w + j + 1]) { steps.push('d'); i++; }
    else { steps.push('i'); j++; }
  }
  while (i++ < n) steps.push('d');
  while (j++ < m) steps.push('i');
  return steps;
}

/**
 * The same steps by Myers' O(ND) diff, in linear space (Myers 1986, "An O(ND) Difference
 * Algorithm and Its Variations", section 4b): find the middle snake of the shortest edit
 * script, then solve each side of it the same way. Past `budget` steps of work it gives up:
 * versions that far apart get "too many changes to show" rather than holding up the server.
 */
export function myersSteps(A, B, budget = DIFF_MAX_STEPS) {
  const steps = [], size = A.length + B.length + 2;
  const vf = new Int32Array(2 * size + 1), vb = new Int32Array(2 * size + 1);
  let spent = 0;

  // The middle snake of A[a0, a1) and B[b0, b1), both non-empty: [x, y, u, v], where it runs
  // from (x, y) to (u, v) along matching lines.
  function middle(a0, a1, b0, b1) {
    const n = a1 - a0, m = b1 - b0, delta = n - m, odd = (delta & 1) === 1;
    vf[size + 1] = 0;
    vb[size + 1] = 0;
    for (let d = 0; d <= Math.ceil((n + m) / 2); d++) {
      for (let k = -d; k <= d; k += 2) { // forward, from the start
        let x = k === -d || (k !== d && vf[size + k - 1] < vf[size + k + 1]) ? vf[size + k + 1] : vf[size + k - 1] + 1;
        let y = x - k;
        const x0 = x, y0 = y;
        while (x < n && y < m && A[a0 + x] === B[b0 + y]) { x++; y++; }
        vf[size + k] = x;
        if ((spent += 1 + x - x0) > budget) tooMany();
        if (odd && k >= delta - (d - 1) && k <= delta + (d - 1) && x + vb[size + delta - k] >= n) return [a0 + x0, b0 + y0, a0 + x, b0 + y];
      }
      for (let k = -d; k <= d; k += 2) { // backward, from the end
        let x = k === -d || (k !== d && vb[size + k - 1] < vb[size + k + 1]) ? vb[size + k + 1] : vb[size + k - 1] + 1;
        let y = x - k;
        const x0 = x, y0 = y;
        while (x < n && y < m && A[a1 - 1 - x] === B[b1 - 1 - y]) { x++; y++; }
        vb[size + k] = x;
        if ((spent += 1 + x - x0) > budget) tooMany();
        if (!odd && k >= delta - d && k <= delta + d && x + vf[size + delta - k] >= n) return [a1 - x, b1 - y, a1 - x0, b1 - y0];
      }
    }
    throw new Error('no middle snake'); // unreachable: the two searches always meet
  }

  (function solve(a0, a1, b0, b1) {
    while (a0 < a1 && b0 < b1 && A[a0] === B[b0]) { steps.push('e'); a0++; b0++; }
    let suffix = 0;
    while (a1 > a0 && b1 > b0 && A[a1 - 1] === B[b1 - 1]) { a1--; b1--; suffix++; }
    if (a0 === a1) for (let j = b0; j < b1; j++) steps.push('i');
    else if (b0 === b1) for (let i = a0; i < a1; i++) steps.push('d');
    else {
      const [x, y, u, v] = middle(a0, a1, b0, b1);
      solve(a0, x, b0, y);
      for (let i = x; i < u; i++) steps.push('e');
      solve(u, a1, v, b1);
    }
    for (let i = 0; i < suffix; i++) steps.push('e');
  })(0, A.length, 0, B.length);
  return steps;
}

const tooMany = () => { throw new ApiError(422, 'too many changes to show: these versions differ almost everywhere; compare their sources instead'); };

/** Hunks of opcodes with `n` lines of context, as difflib.get_grouped_opcodes. */
export function groupedOpcodes(a, b, n = DIFF_CONTEXT_LINES) {
  let codes = opcodes(a, b);
  if (!codes.length) codes = [['equal', 0, 1, 0, 1]];
  codes = codes.map((c) => [...c]);
  if (codes[0][0] === 'equal') {
    const [t, i1, i2, j1, j2] = codes[0];
    codes[0] = [t, Math.max(i1, i2 - n), i2, Math.max(j1, j2 - n), j2];
  }
  const last = codes.length - 1;
  if (codes[last][0] === 'equal') {
    const [t, i1, i2, j1, j2] = codes[last];
    codes[last] = [t, i1, Math.min(i2, i1 + n), j1, Math.min(j2, j1 + n)];
  }
  const groups = [];
  let group = [];
  for (let [t, i1, i2, j1, j2] of codes) {
    if (t === 'equal' && i2 - i1 > 2 * n) {
      group.push([t, i1, Math.min(i2, i1 + n), j1, Math.min(j2, j1 + n)]);
      groups.push(group);
      group = [];
      i1 = Math.max(i1, i2 - n);
      j1 = Math.max(j1, j2 - n);
    }
    group.push([t, i1, i2, j1, j2]);
  }
  if (group.length && !(group.length === 1 && group[0][0] === 'equal')) groups.push(group);
  return groups;
}

function unifiedRange(start, stop) {
  let begin = start + 1;
  const len = stop - start;
  if (len === 1) return `${begin}`;
  if (!len) begin -= 1;
  return `${begin},${len}`;
}

/** A unified diff (empty string when nothing changed), like `diff -u`. */
export function unifiedDiff(a, b, fromLabel, toLabel, n = DIFF_CONTEXT_LINES) {
  const out = [];
  for (const group of groupedOpcodes(a, b, n)) {
    if (!out.length) out.push(`--- ${fromLabel}`, `+++ ${toLabel}`);
    const first = group[0], lastOp = group.at(-1);
    out.push(`@@ -${unifiedRange(first[1], lastOp[2])} +${unifiedRange(first[3], lastOp[4])} @@`);
    for (const [t, i1, i2, j1, j2] of group) {
      if (t === 'equal') { for (const l of a.slice(i1, i2)) out.push(' ' + l); continue; }
      if (t === 'replace' || t === 'delete') for (const l of a.slice(i1, i2)) out.push('-' + l);
      if (t === 'replace' || t === 'insert') for (const l of b.slice(j1, j2)) out.push('+' + l);
    }
  }
  return out.length ? out.join('\n') + '\n' : '';
}

// Search highlighting. SQLite marks matched words with \u0001…\u0002 (characters that
// never appear in page text), and cards turn them into <mark>, so a title like
// "[Draft] plan" can't be mistaken for a highlight. The API spells them [ and ].
export const HIT = Symbol('search hits'); // on a search result: { title, snippet } with raw markers
export const markHits = (escaped) => escaped.replace(/\u0001/g, '<mark>').replace(/\u0002/g, '</mark>');
export const bracketHits = (s) => s.replace(/\u0001/g, '[').replace(/\u0002/g, ']');

export const escapeHtml = (s) =>
  String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
