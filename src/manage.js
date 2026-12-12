// Shared remote operations for the CLI and MCP. File access stays in the CLI;
// permissions and lifecycle transitions remain owned by the server.
import { api, ClientError, SERVER } from './client.js';
const enc = encodeURIComponent;
export async function listTrash() {
  const pages = [];
  for (let offset = 0; ; offset += 500) {
    const batch = await api('GET', `/api/artifacts?state=trashed&limit=500&offset=${offset}`, { auth: 'required' });
    pages.push(...batch);
    if (batch.length < 500) return pages;
  }
}
export const restorePage = (name) => api('POST', `/api/artifacts/${enc(name)}/restore`, { auth: 'required' });
/**
 * Say how a page's version was made (the latest, unless `v`): {prompt, model, tool, skills, trace}.
 * Nothing given is nothing sent: a server from before 0.29.0 has no such route.
 */
export async function setMade(name, made, v) {
  if (!made || !Object.values(made).some((x) => (Array.isArray(x) ? x.length : x))) return null;
  return api('PUT', `/api/artifacts/${enc(name)}/made${v ? `?v=${v}` : ''}`, { body: JSON.stringify(made), json: true, auth: 'required' });
}

/** Put a page in one of the site's categories ('' for none). Nothing given is nothing sent. */
export async function setCategory(name, category) {
  if (category == null) return null;
  return api('PUT', `/api/artifacts/${enc(name)}/category`, { body: JSON.stringify({ category }), json: true, auth: 'required' });
}

/** The site's own categories, each with the line saying what belongs in it. */
export async function siteCategories() {
  return (await api('GET', '/api/categories')).filter((c) => c.listed).map((c) => ({ name: c.category, description: c.description, pages: c.count }));
}

export async function sharePage(name, rotate = false) {
  const page = await api(rotate ? 'POST' : 'GET', `/api/artifacts/${enc(name)}${rotate ? '/share' : ''}`, { auth: 'required' });
  if (!page.share_url) throw new ClientError('only the owner can retrieve a share link');
  return { name: page.slug, share_url: SERVER + page.share_url };
}
function versionNumber(value) {
  const n = Number(value);
  if (!/^\d+$/.test(String(value)) || !Number.isSafeInteger(n) || n < 1) throw new ClientError('version must be a positive integer');
  return n;
}
export async function readPage(name, version) {
  if (version != null) version = versionNumber(version);
  const page = await api('GET', `/api/artifacts/${enc(name)}`);
  const n = version ?? page.latest_version;
  const source = await api('GET', `/api/artifacts/${enc(page.slug)}/versions/${n}`, { bytes: true });
  return { page, version: n, source };
}
/** A page's data in one scope ('shared' | 'each' | 'mine'), optionally one key's. */
export async function pageData(name, { scope = 'shared', key } = {}) {
  const q = new URLSearchParams({ scope });
  if (key != null) q.set('key', key);
  return (await api('GET', `/api/artifacts/${enc(name)}/data?${q}`)).items;
}
export const setPageData = (name, key, value, { scope = 'shared', ifRev } = {}) => api('PUT', `/api/artifacts/${enc(name)}/data`, {
  body: JSON.stringify({ scope, key, value, ...(ifRev != null ? { if_rev: ifRev } : {}) }), auth: 'required', json: true,
});
/** Several values at once, all or none: items `{key, value, if_rev}` or `{key, delete: true}`. */
export const setPageDataMany = (name, items, { scope = 'shared' } = {}) => api('PUT', `/api/artifacts/${enc(name)}/data`, {
  body: JSON.stringify({ scope, items }), auth: 'required', json: true,
});
export async function deletePageData(name, key, { scope = 'shared' } = {}) {
  const q = new URLSearchParams({ scope });
  if (key != null) q.set('key', key);
  return api('DELETE', `/api/artifacts/${enc(name)}/data?${q}`, { auth: 'required' });
}
export const listTypes = () => api('GET', '/api/types');
export const pageContent = (name, version) => api('GET', `/api/artifacts/${enc(name)}/content${version != null ? `?v=${versionNumber(version)}` : ''}`);
/** Publish with optional metadata. Fail together on servers that lack this route.
 * Plain uploads keep their original API and work against older servers too. */
export function publish(name, query, body, { kind = 'page', made, category, create = false } = {}) {
  const method = create ? 'POST' : 'PUT';
  const suffix = enc(name) + (query.size ? `?${query}` : '');
  if (made !== undefined || category !== undefined) {
    const line = Buffer.from(JSON.stringify({ kind, made, category }) + '\n');
    return api(method, `/api/publish/${suffix}`, { body: Buffer.concat([line, Buffer.from(body)]), auth: 'required' });
  }
  const path = kind === 'content' ? `artifacts/${enc(name)}/content?${query}` : `${kind === 'bundle' ? 'bundles' : 'artifacts'}/${suffix}`;
  return api(method, `/api/${path}`, { body, json: kind !== 'page', auth: 'required' });
}

/** Make a page from a type (`type` given) or give one new content. `visibility`: 'public' | 'team' | 'private' | undefined to keep; `team`: a team you're in. */
export function putContent(name, { type, content, files, note, visibility, team, newVisibility, base, upgrade = false, create = false, made, category } = {}) {
  const q = new URLSearchParams();
  if (note) q.set('note', note);
  if (visibility) q.set('visibility', visibility);
  if (newVisibility) q.set('new_visibility', newVisibility);
  if (team) q.set('team', team);
  if (base != null) q.set('base', String(versionNumber(base)));
  const body = JSON.stringify({ ...(type ? { type } : {}), ...(upgrade ? { type_version: 'latest' } : {}), content, ...(files ? { files } : {}) });
  return publish(name, q, body, { kind: 'content', create, made, category });
}
/** One page type: a built-in's name or a type page's path; `template`: include its template. */
export function getType(name, { version, template = false } = {}) {
  const q = new URLSearchParams();
  if (version != null) q.set('v', String(versionNumber(version)));
  if (template) q.set('template', '1');
  return api('GET', `/api/types/${enc(name)}?${q}`);
}
/** Publish a page type of your own (a type page) from its template and definition `{ title, description, schema, example }`. */
export function publishType(name, { template, definition, note, visibility, team, newVisibility, base } = {}) {
  const q = new URLSearchParams();
  if (note) q.set('note', note);
  if (visibility) q.set('visibility', visibility);
  if (newVisibility) q.set('new_visibility', newVisibility);
  if (team) q.set('team', team);
  if (base != null) q.set('base', String(versionNumber(base)));
  return api('PUT', `/api/types/${enc(name)}?${q}`, { body: JSON.stringify({ template, definition }), auth: 'required', json: true });
}
export const restoreVersion = (name, version) => api('POST', `/api/artifacts/${enc(name)}/versions/${versionNumber(version)}/restore`, { auth: 'required' });
export const listAssets = () => api('GET', '/api/assets', { auth: 'required' });
export const putAsset = (name, body) => api('PUT', `/api/assets/${enc(name)}`, { body, auth: 'required' });
export const deleteAsset = (name) => api('DELETE', `/api/assets/${enc(name)}`, { auth: 'required' });
/** Open comments on your pages (or on one page you may edit), newest first. `since`: seconds, or a date string. */
export async function openComments({ page, since } = {}) {
  const q = new URLSearchParams({ state: 'open' });
  if (page) q.set('page', page);
  if (since != null) q.set('since', String(since));
  return (await api('GET', `/api/comments?${q}`, { auth: 'required' })).comments;
}
export function resolveComment(id, reopen = false) {
  if (!/^\d+$/.test(String(id)) || !Number.isSafeInteger(Number(id)) || Number(id) < 1) throw new ClientError('comment id must be a positive integer');
  return api('POST', `/api/comments/${id}/resolve${reopen ? '?undo=1' : ''}`, { auth: 'required' });
}
