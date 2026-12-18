// Keep native links, server-rendered fragments and live filtering in agreement.
// Page numbers apply only until a filter changes. Searching a folder includes
// subfolders temporarily and leaves the reader's depth choice alone.
export function galleryParams({ q, category, kind, conceptType, team, scope, view, sort, recursive, page }, changes = {}) {
  const state = { q, category, kind, concept_type: conceptType, team, scope, view, sort, recursive: recursive ? '1' : '', page, ...changes };
  if (state.view === 'grid') delete state.view;
  if (!state.q && state.sort === 'relevance') delete state.sort;
  return new URLSearchParams(Object.entries(state).filter(([, value]) => value));
}

export function galleryHref(base, params) {
  return params.size ? base + '?' + params : base;
}
