// Where a page opens, and what its kind is called. The server and the browser share this,
// and notes carry it inline (inlineScript in src/pages.js), so it imports nothing.

/** The kinds of page with a name of their own. `editor`: the review query that opens theirs.
 * `live`: opening the page opens that editor. `slides` is a page type rather than a kind. */
export const KINDS = {
  document: { label: 'Document', plural: 'Documents', editor: 'doc=1', live: true },
  sheet: { label: 'Sheet', plural: 'Sheets', editor: 'sheet=1', live: true },
  prompt: { label: 'Prompt', plural: 'Prompts', runs: true },
  skill: { label: 'Skill', plural: 'Skills', runs: true },
  slides: { label: 'Slides', plural: 'Slides', editor: 'edit=deck', type: true },
};
const kindOf = (kind) => Object.hasOwn(KINDS, kind ?? '') ? KINDS[kind] : {};
/** The kinds a list of pages can be narrowed to by name. */
export const NAMED_KINDS = Object.keys(KINDS).filter((kind) => !KINDS[kind].type);
export const kindLabel = (kind) => kindOf(kind).label ?? '';
export const opensInEditor = (kind) => !!kindOf(kind).live;

export const encodePath = (path) => path.split('/').map(encodeURIComponent).join('/');

/** An address with more to its query, whether or not it has one. Empty values are left out. */
function withQuery(address, params) {
  const more = new URLSearchParams(Object.entries(params).filter(([, value]) => value != null && value !== '')).toString();
  return more ? address + (address.includes('?') ? '&' : '?') + more : address;
}

/** The address of a page's editor. */
export const editingAddress = (slug, kind) => `/review/${encodePath(slug)}?${kindOf(kind).editor ?? 'edit=1'}`;

/** Which editor a review address asks for: a kind, 'note', or null for the review page itself. */
export function editorAsked(query) {
  for (const [kind, { editor }] of Object.entries(KINDS)) {
    if (!editor) continue;
    const [name, value] = editor.split('=');
    if (name === 'edit' ? query.get(name) === value : query.get(name)) return kind;
  }
  return query.get('edit') ? 'note' : null;
}

/**
 * The address that opens a page for one reader. A top-level navigation cannot carry a saved
 * API token, so a restricted page opens at its own address only with a single sign-on
 * `session`; without one, at its share link or in a trusted page that attaches the token.
 *
 * `version`: that version, to read. It is never the live editor, which only has the latest.
 * `share: false`: leave share links out, where the address is listed for later.
 * `alone`: just the page, where it would open among its comments. `query`: more parameters.
 */
export function openingAddress(page, { session, version, share = true, alone = false, query = {} } = {}) {
  const more = { v: version, ...query };
  if (page.visibility === 'public' || session) return withQuery(page.url, more);
  const kind = kindOf(page.kind), review = `/review/${encodePath(page.slug)}`;
  if (kind.runs) return withQuery(`${review}/runs`, more);
  if (kind.live && version == null) return withQuery(editingAddress(page.slug, page.kind), more);
  if (share && page.share_url) return withQuery(page.share_url, more);
  return withQuery(review, { ...more, open: alone ? 1 : null });
}
