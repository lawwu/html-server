// One publisher for the CLI and MCP. Callers read files and present the result.
// The server resolves team folders and checks the base version at commit.
import { ClientError, versionNumber } from './client.js';

const path = {
  page: (name) => '/api/artifacts/' + encodeURIComponent(name),
  bundle: (name) => '/api/bundles/' + encodeURIComponent(name),
  content: (name) => path.page(name) + '/content',
  type: (name) => '/api/types/' + encodeURIComponent(name),
};

/** Callers supply a team and their own visibility choice (CLI visibility or
 * MCP public, where false differs from omission). Return the committed page.
 * The request adapter rejects HTTP failures with a numeric status. */
export function publisher(client, request) {
  if (client !== 'cli' && client !== 'mcp') throw new TypeError('expected cli or mcp');
  const isMcp = client === 'mcp';

  function audience({ team, visibility, public: isPublic }, trace = false) {
    const q = new URLSearchParams();
    if (team) q.set('team', team);
    if (!isMcp) {
      if (visibility) q.set('visibility', visibility);
      else if (trace) q.set('visibility', team ? 'team' : 'private');
    } else if (isPublic === true) {
      q.set('visibility', 'public');
    } else {
      // New MCP pages may inherit a team audience. Traces need an explicit
      // choice. On updates new_visibility keeps the page's existing audience.
      const privateOnly = !team && (trace || isPublic === false);
      q.set('new_visibility', privateOnly ? 'private' : 'team-or-private');
    }
    return q;
  }

  async function exactPageExists(name) {
    try {
      const page = await request('GET', path.page(name) + '?summary=1', { auth: 'required' });
      if (typeof page?.slug !== 'string') throw new ClientError('could not check the page name');
      return page.slug === name;
    } catch (e) {
      if (e.status === 404) return false;
      throw e;
    }
  }

  async function write(name, kind, source, { note, base, made, category, history, sourceCheck }, q = new URLSearchParams(), method = 'PUT') {
    const upload = kind === 'page' || kind === 'bundle';
    if (!history) q.set('summary', '1');
    if (isMcp && upload) q.set('projection', 'publish');
    // A checked read proves the server supports new_visibility. Its snapshot
    // must still match inside the write transaction, including the audience.
    if (sourceCheck) q.set('base_check', sourceCheck);
    if (note) q.set('note', note);
    if (base != null) q.set('base', String(upload ? base : versionNumber(base)));

    const body = kind === 'page' ? source : JSON.stringify(source);
    const url = (route) => q.size ? route + '?' + q : route;
    if (made !== undefined || category !== undefined) {
      // This route always understands new_visibility. Keep raw bytes intact
      // and never retry a rejected write without its metadata.
      if (kind === 'type') throw new ClientError('a type page cannot carry attribution or a category');
      const line = Buffer.from(JSON.stringify({ kind, made, category }) + '\n');
      return request(method, url('/api/publish/' + encodeURIComponent(name)), {
        auth: 'required', body: Buffer.concat([line, Buffer.from(body)]),
      });
    }

    // Servers before team folders ignore new_visibility. They support
    // create-only typed pages, but a plain upload can also update a page.
    if (q.has('new_visibility') && (!upload || (!sourceCheck && !(await exactPageExists(name))))) {
      q.set('visibility', q.has('team') ? 'team' : 'private');
    }
    return request(method, url(path[kind](name)), { auth: 'required', body, json: kind !== 'page' });
  }

  return {
    /** A page's source bytes or a complete static folder, { files }. */
    page(name, source, options = {}) {
      const q = audience(options);
      if (options.kind) q.set('kind', options.kind);
      if (options.includeDigest) q.set('digest', '1');
      return write(name, source?.files ? 'bundle' : 'page', source, options, q);
    },
    /** MCP creation and all new traces require an unused name. For other
     * types, CLI new can append a version to an existing page of the same type. */
    fromType(name, type, content, { files, ...options } = {}) {
      const trace = type === 'trace';
      const method = isMcp || trace ? 'POST' : 'PUT';
      return write(name, 'content', { type, content, files }, options, audience(options, trace), method);
    },
    async updateContent(name, content, { note, base, upgrade, made } = {}) {
      // MCP reports a missing or untyped page before submitting new content.
      if (isMcp) await request('GET', path.content(name) + '?summary=1', { auth: 'required' });
      const source = { content, type_version: upgrade ? 'latest' : undefined };
      return write(name, 'content', source, { note, base, made });
    },
    typePage(name, { template, definition }, options = {}) {
      return write(name, 'type', { template, definition }, options, audience(options));
    },
  };
}
