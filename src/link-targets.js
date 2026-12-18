import { PAGE_EXT_RE } from './config.js';
import { linkCandidates } from './markdown.js';

// Different links can share a fallback name. Keep their union per page.
export function linkNames(links) {
  const names = new Set();
  for (const to of links) for (const name of linkCandidates(to)) names.add(name.toLowerCase());
  return names;
}

// Match spelling in the database, including PostgreSQL's ICU collation.
// A slot identifies the requested spelling even when multiple inputs match
// one row. Only the slot numbers enter SQL, and every statement fits Workers.
function lookup(store, requests, from, match, order = '') {
  const fields = 'a.id, a.slug, a.owner_id, a.state, a.visibility, a.team_id';
  // PostgreSQL can otherwise choose an ICU hash join over every name for
  // each batch. A correlated subquery keeps the indexed lookup per term.
  const query = store.db.backend === 'postgres'
    ? `SELECT r.slot, a.* FROM requested r CROSS JOIN LATERAL
        (SELECT ${fields} FROM ${from} WHERE ${match} OFFSET 0) a`
    : `SELECT r.slot, ${fields} FROM requested r CROSS JOIN ${from} WHERE ${match}`;
  for (let i = 0; i < requests.length; i += 90) {
    const part = requests.slice(i, i + 90);
    const values = part.map((_, j) => `(${j},?)`).join(',');
    const rows = store.all(`WITH requested(slot, term) AS (VALUES ${values}) ${query} ${order}`, ...part.map(([term]) => term));
    for (const { slot, ...page } of rows) part[slot][1].push(page);
  }
}

// Return all possible targets of each link, in preference order. The graph
// needs even private and trashed alternatives so a later visibility change
// can reveal the next choice without reindexing the site.
export function candidateLists(store, names) {
  const spellings = names.map(linkCandidates);
  const words = new Map(), paths = [], keys = [], aliases = [];
  for (const list of spellings) for (const n of list) {
    if (words.has(n)) continue;
    const forms = [n, `${n}.html`, `${n}.md`, `${n}.ipynb`];
    const addresses = [], bare = [], spaced = [], literal = [];
    if (!PAGE_EXT_RE.test(n)) {
      forms.push(`${n}/index.md`, `${n}/index.markdown`);
      keys.push([n.toLowerCase(), bare]);
    }
    for (const form of forms) paths.push([form, addresses]);
    const space = n.replace(/-/g, ' ');
    aliases.push([space, spaced]);
    if (space !== n) aliases.push([n, literal]);
    words.set(n, { forms, addresses, bare, spaced, literal });
  }
  lookup(store, paths, 'artifacts a', 'a.slug = r.term COLLATE NOCASE');
  lookup(store, paths, 'page_addresses p JOIN artifacts a ON a.id = p.artifact_id', 'p.path = r.term COLLATE NOCASE');
  lookup(store, keys, 'artifacts a', 'a.name_key = r.term', 'ORDER BY length(a.slug), a.id');
  lookup(store, aliases, 'aliases al JOIN artifacts a ON a.id = al.artifact_id', 'al.alias = r.term COLLATE NOCASE', 'ORDER BY a.id');
  for (const { forms, addresses } of words.values()) {
    const lower = forms.map(f => f.toLowerCase());
    const place = a => {
      const i = forms.indexOf(a.slug);
      return i === -1 ? forms.length + lower.indexOf(a.slug.toLowerCase()) : i;
    };
    addresses.sort((x, y) => place(x) - place(y) || x.id - y.id);
  }
  return spellings.map(list => {
    const out = new Map();
    for (const word of list) {
      const { addresses, bare, spaced, literal } = words.get(word);
      for (const group of [addresses, bare, spaced, literal]) for (const a of group) if (!out.has(a.id)) out.set(a.id, a);
    }
    return [...out.values()];
  });
}
