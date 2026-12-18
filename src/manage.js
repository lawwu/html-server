// Shared remote operations for the CLI and MCP. File access stays in the CLI;
// permissions and lifecycle transitions remain owned by the server.
import { MAX_BODY_BYTES } from './config.js';
import { api, ClientError, SERVER, versionNumber } from './client.js';
import { encodePath, visualPath } from './paths.js';
import { pageMarkdown } from './markdown-form.js';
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
  const page = await api(rotate ? 'POST' : 'GET', `/api/artifacts/${enc(name)}${rotate ? '/share' : '?summary=1'}`, { auth: 'required' });
  if (!page.share_url) throw new ClientError('only the owner can retrieve a share link');
  return { name: page.slug, share_url: SERVER + page.share_url };
}
/** A page's limited links (owner only), newest first. */
export const shareLinks = (name) => api('GET', `/api/artifacts/${enc(name)}/links`, { auth: 'required' });
/** Make a limited link: {expires_in, max_views, password, version, note}, at least one limit. */
export const createShareLink = (name, limits) => api('POST', `/api/artifacts/${enc(name)}/links`, { body: JSON.stringify(limits), json: true, auth: 'required' });
export const revokeShareLink = (id) => api('DELETE', `/api/links/${Number(id)}`, { auth: 'required' });
export async function readPage(name, version, { markdown = false, preview = false } = {}) {
  if (version != null) version = versionNumber(version);
  // Only one version's attribution. Older servers ignore this summary mode
  // and return their ordinary description with the complete version list.
  const page = await api('GET', `/api/artifacts/${enc(name)}?summary=version${version == null ? '' : '&v=' + version}`);
  const n = version ?? page.latest_version;
  const path = `/api/artifacts/${enc(page.slug)}/versions/${n}`;
  const format = markdown ? '?format=md' + (preview ? '&preview=1' : '') : '';
  const { bytes: source, type, headers } = await api('GET', path + format, { download: true });
  if (!markdown) return { page, version: n, source };
  // Older servers ignore format on this route and return the original source.
  const formatted = type?.startsWith('text/markdown')
    ? source.toString('utf8') : pageMarkdown(page, source, { url: SERVER + page.url, version: n });
  return { page, version: n, markdown: formatted, truncated: headers.get('x-source-truncated') === '1' };
}

// Runs use the exact same payload over HTTP, CLI, and MCP. The client never
// substitutes "latest" when contributing on behalf of an earlier execution.
function runPath(id) {
  if (typeof id !== 'string' || !/^[a-f0-9]{24}$/.test(id)) throw new ClientError('invalid run ID');
  return `/api/runs/${id}`;
}
export function addRun(name, data) {
  const body = JSON.stringify({ ...data, version: versionNumber(data.version) });
  if (Buffer.byteLength(body) > MAX_BODY_BYTES) throw new ClientError('encoded run upload too large');
  return api('POST', `/api/artifacts/${enc(name)}/runs`, { body, json: true, auth: 'required' });
}
export function listRuns(name, { version, limit, offset } = {}) {
  const query = new URLSearchParams();
  if (version != null) query.set('version', versionNumber(version));
  if (limit != null) query.set('limit', limit);
  if (offset != null) query.set('offset', offset);
  return api('GET', `/api/artifacts/${enc(name)}/runs?${query}`);
}
export const getRun = (id) => api('GET', runPath(id));
export async function runFile(id, file) {
  if (file !== 'trace' && !/^[1-9]\d?$/.test(String(file))) throw new ClientError('choose trace or an output number starting at 1');
  const { bytes } = await api('GET', runPath(id) + (file === 'trace' ? '/trace' : '/outputs/' + file), { download: true });
  return bytes;
}
export function setRunVisibility(id, visibility, shareTrace = false) {
  return api('POST', runPath(id) + '/visibility', {
    body: JSON.stringify({ visibility, share_trace: shareTrace }), json: true, auth: 'required',
  });
}
export const deleteRun = (id) => api('DELETE', runPath(id), { auth: 'required' });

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
/** One page type: a built-in's name or a type page's path; `template`: include its template. */
export function getType(name, { version, template = false } = {}) {
  const q = new URLSearchParams();
  if (version != null) q.set('v', String(versionNumber(version)));
  if (template) q.set('template', '1');
  return api('GET', `/api/types/${enc(name)}?${q}`);
}
export const visualUrl = (name, from, to) => SERVER + visualPath(name, from, to);

export async function diffVersions(name, { from, to, source, claims, files, file }) {
  if (claims && (files || source || file != null)) throw new ClientError('compare claims separately from source or files');
  if (files && (source || file != null)) throw new ClientError('choose a file list or a source diff');
  const query = new URLSearchParams();
  if (from != null) query.set('from', versionNumber(from));
  if (to != null) query.set('to', versionNumber(to));
  if (claims) query.set('of', 'claims');
  if (files || source) query.set('of', files ? 'files' : 'source');
  if (file != null) query.set('file', file);
  const result = await api('GET', `/api/artifacts/${enc(name)}/diff${query.size ? '?' + query : ''}`);
  if (claims) {
    if (!Array.isArray(result?.changes)) throw new ClientError('this server does not support claim comparisons');
    return { name, ...result, review_url: `${SERVER}/review/${encodePath(name)}?of=claims&from=${result.from}&to=${result.to}` };
  }
  if (!files) return result;
  if (!Array.isArray(result.files)) throw new ClientError('this server does not support changed-file summaries');
  return { name, ...result, visual_url: visualUrl(name, result.from, result.to) };
}
export const restoreVersion = (name, version) => api('POST', `/api/artifacts/${enc(name)}/versions/${versionNumber(version)}/restore?summary=1`, { auth: 'required' });
export const listAssets = () => api('GET', '/api/assets', { auth: 'required' });
export const putAsset = (name, body) => api('PUT', `/api/assets/${enc(name)}`, { body, auth: 'required' });
export const deleteAsset = (name) => api('DELETE', `/api/assets/${enc(name)}`, { auth: 'required' });
/** Open comments on your pages (or on one page you can edit or that was shared with you by name), newest first. `since`: seconds, or a date string. */
export async function openComments({ page, since } = {}) {
  const q = new URLSearchParams({ state: 'open' });
  if (page) q.set('page', page);
  if (since != null) q.set('since', String(since));
  return (await api('GET', `/api/comments?${q}`, { auth: 'required' })).comments;
}
function commentId(id) {
  if (!/^\d+$/.test(String(id)) || !Number.isSafeInteger(Number(id)) || Number(id) < 1) throw new ClientError('comment id must be a positive integer');
  return Number(id);
}
export function resolveComment(id, reopen = false) {
  return api('POST', `/api/comments/${commentId(id)}/resolve${reopen ? '?undo=1' : ''}`, { auth: 'required' });
}

const collaboratorsPath = (name) => `/api/artifacts/${enc(name)}/collaborators`;
export const listCollaborators = (name) => api('GET', collaboratorsPath(name), { auth: 'required' });
export const setCollaborator = (name, user, role) => api('PUT', collaboratorsPath(name), {
  auth: 'required', json: true, body: JSON.stringify({ name: user, role }),
});
export const revokeCollaborator = (name, user) => api('DELETE', `${collaboratorsPath(name)}?name=${enc(user)}`, { auth: 'required' });
export const markReviewed = (name, version) => api('POST', `/api/artifacts/${enc(name)}/reviewed`, {
  auth: 'required', json: true, body: JSON.stringify({ version: versionNumber(version) }),
});
export const addComment = (name, body, version, parent, quote, claim, { receipt = false } = {}) => api('POST', `/api/artifacts/${enc(name)}/comments${receipt ? '?projection=receipt' : ''}`, {
  auth: 'required', json: true, body: JSON.stringify({
    body, quote, claim, version: version == null ? undefined : versionNumber(version), parent: parent == null ? undefined : commentId(parent),
  }),
});
