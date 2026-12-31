// Only the old router's explicit "no route" allows a fallback. A denial,
// stale version or uncertain write must never trigger a second attempt.
import { createHash } from 'node:crypto';
import { api, ClientError } from './client.js';
import { MAX_BODY_BYTES } from './config.js';
import { readPage } from './manage.js';
import { completeWindow, patchSource, readOptions, sourceWindow } from './page-source.js';

const missingRoute = e => e.status === 404 && e.message === 'no route';
const enc = encodeURIComponent;

export async function readSource(name, args) {
  const opts = readOptions(args);
  try {
    // Keep search literals out of URLs and access logs.
    const data = await api('POST', '/api/source/' + enc(name), { json: true, body: JSON.stringify(opts) });
    if (!data?.page?.slug || !Number.isSafeInteger(data.version) || !data.sha256) {
      throw new ClientError('unexpected source response', undefined, { code: 'invalid_response' });
    }
    // The first servers with this route could split a character at either edge.
    if (typeof data.html === 'string' && !data.html.isWellFormed()) return { ...data, ...completeWindow(data) };
    return data;
  } catch (e) { if (!missingRoute(e)) throw e; }

  if (opts.metadata_only) {
    const page = await api('GET', '/api/artifacts/' + enc(name) + '?summary=1');
    return { page, version: page.latest_version };
  }
  const { page, version, source } = await readPage(name, opts.version);
  const sha256 = createHash('sha256').update(source).digest('hex');
  const result = { page, version, sha256 };
  if (opts.if_sha256 != null) result.unchanged = sha256 === opts.if_sha256;
  return result.unchanged ? result : { ...result, ...sourceWindow(opts, null, () => source) };
}

export async function patchPage(name, args, includeDigest = false) {
  const body = JSON.stringify(args);
  // A pair of large replacement strings can exceed the request limit even
  // when the result fits. Keep those edits on the guarded upload path.
  if (Buffer.byteLength(body) <= MAX_BODY_BYTES) {
    try {
      return await api('PATCH', '/api/artifacts/' + enc(name) + (includeDigest ? '?digest=1' : ''), { auth: 'required', json: true, body });
    } catch (e) { if (!missingRoute(e)) throw e; }
  }
  const { base_version: base, edits, dry_run, note } = args;
  // Bind the source read to the destination, version and audience at publication.
  const { results: [plan] } = await api('POST', '/api/upload-plan', {
    auth: 'required', json: true, body: JSON.stringify({ files: [{ kind: 'page', path: name }] }),
  });
  if (plan.error) throw new ClientError(plan.error, plan.status);
  if (!plan.check || plan.path !== name || !plan.base) throw new Error('use the exact name of an existing page');
  if (plan.base !== base) throw new Error('stale base_version. Read v' + plan.base + ' before editing.');
  const { page, source } = await readPage(name, base);
  if (page.slug !== name) throw new Error('use the exact page name: ' + page.slug);
  if (!page.can_edit) throw new Error('you need editor access to patch this page');
  if (page.latest_version !== base) throw new Error('stale base_version. Read v' + page.latest_version + ' before editing.');
  const { text, preview } = patchSource(source, edits);
  if (dry_run) return { name, base_version: base, dry_run, preview, bytes: Buffer.byteLength(text) };
  const query = new URLSearchParams({ base: String(base), note, summary: '1' });
  if (includeDigest) { query.set('projection', 'publish'); query.set('digest', '1'); }
  if (args.base_check) query.set('base_check', args.base_check);
  return api('PUT', '/api/artifacts/' + enc(name) + '?' + query, { body: text, auth: 'required', uploadCheck: plan.check });
}
