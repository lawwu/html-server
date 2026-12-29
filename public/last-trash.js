// The page just moved to the trash, so the trash can offer to restore that exact one
// (public/trash.js). Kept in this tab: a private name or link never goes in an address.
const KEY = 'last-trash';
const mark = (page) => JSON.stringify([page.slug, page.updated_at]);

export function rememberTrashed(page) {
  try { sessionStorage.setItem(KEY, mark(page)); } catch { /* Restore is still available */ }
}
export function wasJustTrashed(page) {
  try { return sessionStorage.getItem(KEY) === mark(page); } catch { return false; }
}
export function forgetTrashed(page) {
  if (wasJustTrashed(page)) try { sessionStorage.removeItem(KEY); } catch { /* no storage */ }
}
