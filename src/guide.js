// The guide (the package's guide/*.md), which every server shows at /docs/guide/<name>, and
// the search over it and the other docs pages. Read from the package, like the gallery: it
// is this version's guide, it isn't in the database, and it never mixes with anyone's pages.
import { marked } from 'marked';
import { REPO_URL } from './config.js';
import { fileText, listFiles } from './files.js';
import { renderMarkdown } from './markdown.js';
import { Vocabulary, bracketHits, decodeEntities, excerpts, foldWord, highlightTitle, queryWords, requiredTerms, snippet } from './text.js';

// The order to read them in. A page missing here still shows, under "More".
const SECTIONS = [
  ['Start here', ['install', 'publishing', 'pages', 'site', 'managing-pages']],
  ['Make and maintain pages', ['documents', 'sheets', 'versions', 'page-types', 'sql-workspace', 'whiteboard', 'slides', 'page-data', 'prompts-and-skills', 'traces', 'living-artifacts', 'mcp-maintenance', 'sync', 'okf']],
  ['People and access', ['collaborators', 'notifications', 'users', 'teams', 'sso']],
  ['Run a server', ['docker', 'cloudflare', 'postgresql', 'operations']],
  ['Reference', ['api', 'design', 'development']],
];

let cache = null;

/** The guide by section: [{ title, pages: [{ name, title, url, md }] }]. Read once. */
export function guideSections() {
  if (cache) return cache;
  let files = [];
  try { files = listFiles('guide'); } catch { /* no guide folder */ }
  const left = new Map(files.filter((f) => /^[a-z0-9-]+\.md$/.test(f)).sort().map((f) => {
    const name = f.slice(0, -3);
    // Files beside the guide's folder (the changelog, the glossary) are on GitHub.
    const md = fileText(`guide/${f}`).replace(/\]\(\.\.\/([\w./-]+)/g, `](${REPO_URL}/blob/main/$1`);
    return [name, { name, title: md.match(/^#\s+(.+)$/m)?.[1].trim() || name, url: `/docs/guide/${name}`, md }];
  }));
  const take = (name) => { const page = left.get(name); left.delete(name); return page ? [page] : []; };
  const sections = SECTIONS.map(([title, names]) => ({ title, pages: names.flatMap(take) }));
  return cache = [...sections, { title: 'More', pages: [...left.values()] }].filter((s) => s.pages.length);
}

export const guidePage = (name) => guideSections().flatMap((s) => s.pages).find((p) => p.name === name) ?? null;

/** Links between guide pages ("sso.md#setup"), as renderMarkdown resolves them. */
const guideLinks = {
  path: 'guide/page.md',
  resolve(name) {
    const page = guidePage(name.match(/^guide\/([a-z0-9-]+)\.md$/)?.[1]);
    return page && { url: page.url, exists: true };
  },
};
export const renderGuide = (md, { title } = {}) => renderMarkdown(md, { ...guideLinks, title });

// A section longer than this is answered as its passages around the words, not whole.
const MAX_SECTION_CHARS = 6000;

const plainText = (html) => decodeEntities(html.replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
const words = (text) => (text.match(/[\p{L}\p{N}]+/gu) || []).map(foldWord);

/** One document cut at its headings: [{ page, title, url, md, text }], the opening under the document's own title. */
function cutSections({ title: page, url, md }) {
  const parts = [{ depth: 1, md: '' }];
  for (const token of marked.lexer(md)) {
    if (token.type === 'heading' && token.depth > 1) parts.push({ depth: token.depth, md: '' });
    parts.at(-1).md += token.raw;
  }
  return parts.map((part) => {
    const html = renderGuide(part.md);
    const [heading, id, inner] = html.match(/<h[1-6] id="([^"]*)">([\s\S]*?)<\/h[1-6]>/) || [''];
    const own = part.depth > 1;
    return { page, title: own ? plainText(inner) : page, url: own ? `${url}#${id}` : url, md: part.md.trim(), text: plainText(html.replace(heading, '')) };
  }).filter((s) => s.text);
}

/**
 * Searches docs pages ([{ title, url, md }]) by section, so a result opens at the heading
 * that answers. Words match as they do in the page search: by prefix, other forms, small
 * typos, "quoted phrases" and -left-out words.
 */
export class DocsSearch {
  constructor(docs) {
    this.sections = docs.flatMap(cutSections);
    for (const s of this.sections) {
      s.words = { page: words(s.page), title: words(s.title), text: words(s.text) };
    }
    this.vocabulary = new Vocabulary(new Set(this.sections.flatMap((s) => [...s.words.page, ...s.words.title, ...s.words.text])));
  }

  /** The best sections, at most two from one page: { match, results: [{ title, page, url, title_highlight, snippet, md, partial? }] }. */
  search(q, { limit = 5, any = false, typos = true } = {}) {
    const terms = queryWords(q, this.vocabulary, { typos });
    const wanted = requiredTerms(terms), unwanted = terms.filter((t) => t.not);
    const kept = this.sections.filter((s) => !unwanted.some((t) => Object.values(s.words).some((field) => count(field, t))));
    const rank = (all) => kept.map((s) => {
      const scores = wanted.map((t) => score(s, t));
      return { s, found: scores.filter(Boolean).length, score: scores.reduce((a, b) => a + b, 0) };
    }).filter((r) => (all ? r.found === wanted.length : r.found)).sort((a, b) => b.found - a.found || b.score - a.score);
    let match = 'all', ranked = rank(true);
    if (!ranked.length && any) { match = 'any'; ranked = rank(false); }
    const taken = new Map(), results = [];
    for (const { s } of ranked) {
      if (results.length >= limit) break;
      const n = taken.get(s.page) ?? 0;
      if (n >= 2) continue;
      taken.set(s.page, n + 1);
      results.push({ title: s.title, page: s.page, url: s.url,
        title_highlight: bracketHits(highlightTitle(s.title, terms)), snippet: bracketHits(snippet(s.text, terms)),
        ...(s.md.length > MAX_SECTION_CHARS ? { md: excerpts(s.text, terms, 5).join('\n\n').replace(/[\u0001\u0002]/g, ''), partial: true } : { md: s.md }) });
    }
    return { match, results };
  }
}

/** How often a term is in a list of words, a whole word counting twice as much as the start of one. */
function count(list, { word, also = [], phrase, not }) {
  const run = (parts, prefix) => {
    let n = 0;
    for (let i = 0; i + parts.length <= list.length; i++) {
      if (!parts.every((p, j) => list[i + j] === p || (prefix && j === parts.length - 1 && list[i + j].startsWith(p)))) continue;
      n += list[i + parts.length - 1] === parts.at(-1) ? 2 : 1;
    }
    return n;
  };
  return run(words(word), !phrase && !not) + also.reduce((n, a) => n + run(words(a), false), 0);
}

const score = (s, term) => {
  const title = count(s.words.title, term), page = count(s.words.page, term), text = count(s.words.text, term);
  // A heading that says it beats a page that says it, which beats a passing mention. Long sections don't win by length.
  return Math.min(title, 2) * 10 + Math.min(page, 2) * 4 + (text ? 1 + 6 * text / (text + 4 + s.words.text.length / 100) : 0);
};
