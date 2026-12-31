// The server decides whether a page opts in. Review also hears declarations
// from untrusted frames, so check the same grammar before showing its button.
export function validViewSpec(spec) {
  return typeof spec === 'string' && /^[a-z][\w-]{0,39}(?:,[a-z][\w-]{0,39}){0,15}$/i.test(spec);
}

/** A #place in the address that means something to the site around a page, never to the page. */
const isOurs = (hash) => /^#(?:comments|comment-\d+|ctitle|main-content)$/.test(hash);

/** The part of an address's #place that is the page's (its tab, slide or section), or ''.
 * With a view declared, only the parts it names. */
export function pageHash(hash, spec = '') {
  if (typeof hash !== 'string' || !/^#./.test(hash) || hash.length > 2048 || isOurs(hash)) return '';
  return spec ? viewHash(spec, hash) : hash;
}

// What the server reads in a page's address. The rest of the query is the page's.
const SERVER_QUERY = ['v', 'embed', 'bar', 'frame', 'raw', 'preview', 'srcdoc', 'compare', 'toc'];

/** The page's own part of an address's query. */
export function pageQuery(search) {
  const params = new URLSearchParams(typeof search === 'string' && search.length <= 2048 ? search : '');
  for (const key of SERVER_QUERY) params.delete(key);
  return params.toString();
}

/** An address's query with the page's part replaced: a page never sets what the server reads. */
export function withPageQuery(search, query) {
  const params = new URLSearchParams(search);
  for (const key of [...params.keys()]) if (!SERVER_QUERY.includes(key)) params.delete(key);
  const all = [query, params.toString()].filter(Boolean).join('&');
  return all && '?' + all;
}

export function viewHash(spec, hash) {
  if (!validViewSpec(spec) || typeof hash !== 'string' || !hash.startsWith('#') || hash.length > 2048) return '';
  if (spec === 'anchor') return /^#[\w.-]{1,160}$/.test(hash) ? hash : '';
  const params = new URLSearchParams(hash.slice(1)), result = new URLSearchParams();
  for (const key of spec.split(',')) {
    const values = params.getAll(key);
    if (values.length === 1 && /^[\w.-]{1,160}$/.test(values[0])) result.set(key, values[0]);
  }
  return result.size ? '#' + result : '';
}
