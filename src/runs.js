// Evidence of one use of a prompt, a skill or both. A run never writes a page.
// References bind to immutable versions, including an optional published result.
import { randomBytes } from 'node:crypto';
import { isInstruction, MAX_BODY_BYTES } from './config.js';
import { pageUrl, validatePath } from './paths.js';
import { displayName } from './permissions.js';
import { ApiError } from './text.js';

export const RUN_SCHEMA = `
CREATE TABLE IF NOT EXISTS agent_runs (
    id TEXT NOT NULL PRIMARY KEY,
    author_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at REAL NOT NULL,
    title TEXT NOT NULL,
    agent TEXT NOT NULL,
    model TEXT NOT NULL,
    note TEXT NOT NULL,
    visibility TEXT NOT NULL CHECK (visibility IN ('private', 'shared')),
    share_trace INTEGER NOT NULL CHECK (share_trace IN (0, 1)),
    skill_id INTEGER,
    skill_version INTEGER,
    prompt_id INTEGER,
    prompt_version INTEGER,
    output_id INTEGER,
    output_version INTEGER,
    CHECK (skill_id IS NOT NULL OR prompt_id IS NOT NULL),
    CHECK ((skill_id IS NULL) = (skill_version IS NULL)),
    CHECK ((prompt_id IS NULL) = (prompt_version IS NULL)),
    CHECK ((output_id IS NULL) = (output_version IS NULL)),
    FOREIGN KEY (skill_id, skill_version) REFERENCES versions(artifact_id, n) ON DELETE CASCADE,
    FOREIGN KEY (prompt_id, prompt_version) REFERENCES versions(artifact_id, n) ON DELETE CASCADE,
    FOREIGN KEY (output_id, output_version) REFERENCES versions(artifact_id, n) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS runs_by_skill ON agent_runs (skill_id, skill_version, created_at);
CREATE INDEX IF NOT EXISTS runs_by_prompt ON agent_runs (prompt_id, prompt_version, created_at);
CREATE INDEX IF NOT EXISTS runs_by_output ON agent_runs (output_id, output_version, created_at);
CREATE INDEX IF NOT EXISTS runs_by_author ON agent_runs (author_id);
CREATE TABLE IF NOT EXISTS run_files (
    run_id TEXT NOT NULL REFERENCES agent_runs(id) ON DELETE CASCADE,
    slot INTEGER NOT NULL,
    name TEXT NOT NULL,
    size INTEGER NOT NULL,
    data BLOB NOT NULL,
    PRIMARY KEY (run_id, slot)
);`;

function text(value = '', field, limit) {
  if (typeof value !== 'string' || value.length > limit || value.includes('\0') || !value.isWellFormed()) {
    throw new ApiError(400, `${field} must be text up to ${limit} characters`);
  }
  return value.trim();
}

// Slot 0 is reserved for the trace. It has separate sharing rules, even its name.
function upload(file, slot) {
  const name = text(file?.name, 'file name', 240);
  if (!name || name === '.' || name === '..' || /[/\\\x00-\x1f\x7f]/.test(name)) {
    throw new ApiError(400, 'each file needs a name without a directory or control characters');
  }
  let data;
  if (typeof file.content === 'string' && file.content.isWellFormed() && file.base64 === undefined) {
    data = Buffer.from(file.content);
  } else if (typeof file.base64 === 'string' && file.content === undefined) {
    data = Buffer.from(file.base64, 'base64');
    if (data.toString('base64') !== file.base64) throw new ApiError(400, 'invalid base64 file');
  } else {
    throw new ApiError(400, 'provide each file as either UTF-8 content or base64');
  }
  if (!data.length) throw new ApiError(400, 'empty file');
  if (!slot && (!data.equals(Buffer.from(data.toString())) || data.includes(0) || !data.toString().trim())) {
    throw new ApiError(400, 'the trace must be nonempty UTF-8 text, JSON, or JSONL');
  }
  return { name, slot, data };
}

function sharing({ visibility = 'private', share_trace = false }, trace, output) {
  if (!['private', 'shared'].includes(visibility) || typeof share_trace !== 'boolean') {
    throw new ApiError(400, 'use private or shared visibility and a boolean share_trace');
  }
  if (share_trace && (!trace || visibility !== 'shared')) throw new ApiError(400, 'sharing a trace requires a shared run with a trace');
  if (visibility === 'shared' && !output && !share_trace) throw new ApiError(400, 'choose an output or share the trace to share this run');
  return [visibility, Number(share_trace)];
}

// Read permission is the intersection of all the linked pages' audiences. Apply the
// same check before pagination and on every file request. Share links confer no role.
function readableRuns(store, viewer = null) {
  const [active, args] = store.access(viewer).pageFilter();
  const pages = ['skill', 'prompt', 'output'].map((key) =>
    `(r.${key}_id IS NULL OR EXISTS (SELECT 1 FROM artifacts a WHERE a.id = r.${key}_id AND ${active}))`);
  return [`(r.author_id = ? OR r.visibility = 'shared') AND ${pages.join(' AND ')}`, [viewer, ...args, ...args, ...args]];
}

function ref(slug, version) {
  return { slug, version, url: `${pageUrl(slug)}?v=${version}` };
}

function metadata(r, viewer) {
  const own = r.author_id === viewer;
  const run = {
    id: r.id, title: r.title, author: displayName(r.author, viewer), created_at: r.created_at,
    agent: r.agent, model: r.model, note: r.note, visibility: r.visibility,
    can_share: own, can_delete: own || (viewer != null && [r.skill_owner, r.prompt_owner].includes(viewer)),
    outputs: [],
  };
  if (r.skill) run.skill = ref(r.skill, r.skill_version);
  if (r.prompt) run.prompt = ref(r.prompt, r.prompt_version);
  if (r.output) run.output_page = ref(r.output, r.output_version);
  run.url = `${(run.skill ?? run.prompt).url}&run=${r.id}`;
  return run;
}

export class AgentRuns {
  constructor(store) { this.store = store; }

  #pin(userId, { name, version, sha256 }, kind) {
    const page = this.store.exact(validatePath(name), userId);
    if (kind === 'output' ? isInstruction(page.kind) : !isInstruction(page.kind) || kind && page.kind !== kind) {
      throw new ApiError(400, kind === 'output' ? 'link a published result as the output' : `expected a ${kind || 'prompt or skill'} page`);
    }
    const access = this.store.access(userId).page(page);
    if (kind === 'output' && !access.owner) throw new ApiError(403, 'you can only link your own output page');
    if (!access.comment) throw new ApiError(403, 'you need permission to comment to contribute a run');
    if (!Number.isSafeInteger(version) || version < 1) throw new ApiError(400, 'provide an exact positive version number for each page');
    if (version > page.latest_version) throw new ApiError(404, 'no such version');
    // A permanently deleted name can be reused, even with the same version number.
    if (sha256 !== undefined) {
      const snapshot = this.store.one('SELECT sha256 FROM versions WHERE artifact_id = ? AND n = ?', page.id, version);
      if (snapshot?.sha256 !== sha256) throw new ApiError(409, 'the page source changed at this address. Check the version before uploading.');
    }
    return { id: page.id, kind: page.kind, version };
  }

  add(userId, name, input, skillSource) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new ApiError(400, 'provide a run object');
    const { outputs = [], trace, output_page: page } = input;
    if (!Array.isArray(outputs) || outputs.length > 16) throw new ApiError(400, 'provide an array of up to 16 output files');
    const files = outputs.map((file, i) => upload(file, i + 1));
    if (new Set(files.map((f) => f.name)).size !== files.length) throw new ApiError(400, 'output file names must be unique');
    if (trace !== undefined) files.push(upload(trace, 0));
    if (!files.length && !page) throw new ApiError(400, 'attach an output or a trace');
    if (files.reduce((n, f) => n + f.data.length, 0) > MAX_BODY_BYTES) throw new ApiError(413, 'run files too large');
    const access = sharing(input, trace, outputs.length || page);
    // The title can be shared later, independently of the trace and its name.
    const title = text(input.title, 'title', 240) || (outputs.length ? files[0].name : text(page?.name, 'page name', 500)) || 'Agent trace';
    const agent = text(input.agent, 'agent', 100), model = text(input.model, 'model', 100), note = text(input.note, 'note', 4000);
    return this.store.tx(() => {
      const pin = skillSource ? this.#pin(userId, skillSource(), 'skill')
        : this.#pin(userId, { name, version: input.version, sha256: input.sha256 });
      if (input[pin.kind] !== undefined) throw new ApiError(400, `this run already has a ${pin.kind}`);
      const links = { [pin.kind]: pin };
      for (const key of ['prompt', 'skill']) {
        if (input[key] !== undefined) links[key] = this.#pin(userId, input[key] ?? {}, key);
      }
      const output = page === undefined ? null : this.#pin(userId, page ?? {}, 'output');
      if (skillSource) {
        // A lost response to post-publication recording can be retried
        // without duplicating the run or touching the published result.
        const existing = this.store.one(`SELECT id FROM agent_runs r WHERE r.visibility = 'private' AND author_id = ? AND skill_id = ?
          AND skill_version = ? AND output_id = ? AND output_version = ?
          AND ${links.prompt ? 'prompt_id = ? AND prompt_version = ?' : 'prompt_id IS NULL'}
          AND NOT EXISTS (SELECT 1 FROM run_files f WHERE f.run_id = r.id) ORDER BY created_at, id LIMIT 1`,
        userId, pin.id, pin.version, output.id, output.version, ...(links.prompt ? [links.prompt.id, links.prompt.version] : []));
        if (existing) return { ...this.get(existing.id, userId), reused: true };
      }
      const id = randomBytes(12).toString('hex');
      this.store.run(`INSERT INTO agent_runs (id, author_id, created_at, title, agent, model, note, visibility, share_trace,
        skill_id, skill_version, prompt_id, prompt_version, output_id, output_version) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      id, userId, Date.now() / 1000, title, agent, model, note, ...access, links.skill?.id ?? null, links.skill?.version ?? null,
      links.prompt?.id ?? null, links.prompt?.version ?? null, output?.id ?? null, output?.version ?? null);
      for (const { slot, name, data } of files) {
        this.store.run('INSERT INTO run_files (run_id, slot, name, size, data) VALUES (?,?,?,?,?)', id, slot, name, data.length, data);
      }
      return this.get(id, userId);
    });
  }

  #query(viewer, filter, values, limit = 1, offset = 0) {
    const [read, args] = readableRuns(this.store, viewer);
    const rows = this.store.all(`SELECT r.*, u.name AS author, s.slug AS skill, p.slug AS prompt, o.slug AS output,
        s.owner_id AS skill_owner, p.owner_id AS prompt_owner FROM agent_runs r JOIN users u ON u.id = r.author_id
        LEFT JOIN artifacts s ON r.skill_id = s.id LEFT JOIN artifacts p ON r.prompt_id = p.id LEFT JOIN artifacts o ON r.output_id = o.id
        WHERE ${filter} AND ${read} ORDER BY r.created_at DESC, r.id DESC LIMIT ? OFFSET ?`, ...values, ...args, limit, offset);
    if (!rows.length) return [];
    const runs = new Map(rows.map((r) => [r.id, metadata(r, viewer)]));
    const files = this.store.all(`SELECT f.run_id, f.slot, f.name, f.size, r.share_trace FROM run_files f
      JOIN agent_runs r ON f.run_id = r.id WHERE f.run_id IN (${rows.map(() => '?').join(',')})
      AND (f.slot > 0 OR r.author_id = ? OR r.share_trace = 1) ORDER BY f.slot`, ...runs.keys(), viewer);
    for (const f of files) {
      const run = runs.get(f.run_id);
      const file = { name: f.name, size: f.size, url: `/api/runs/${f.run_id}/` + (f.slot ? `outputs/${f.slot}` : 'trace') };
      if (f.slot) run.outputs.push(file);
      else run.trace = { ...file, shared: !!f.share_trace };
    }
    return [...runs.values()];
  }

  list(name, viewer = null, version, limit = 50, offset = 0) {
    const page = this.store.readable(name, viewer);
    if (version != null && (version < 1 || version > page.latest_version)) throw new ApiError(404, 'no such version');
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 90 || !Number.isSafeInteger(offset) || offset < 0) {
      throw new ApiError(400, 'use a limit of 1–90 and a nonnegative offset');
    }
    const column = isInstruction(page.kind) ? page.kind : 'output';
    return this.#query(viewer, `r.${column}_id = ?` + (version == null ? '' : ` AND r.${column}_version = ?`),
      version == null ? [page.id] : [page.id, version], limit, offset);
  }

  // Gallery cards show the latest version's count, history shows every version.
  // Batch by type rather than running a separate query for each card.
  counts(pages, viewer, { includeOutputs = false, version } = {}) {
    const counts = new Map();
    if (!includeOutputs && !pages.some((page) => isInstruction(page.kind))) return counts;
    const [read, args] = readableRuns(this.store, viewer);
    for (const kind of includeOutputs ? ['skill', 'prompt', 'output'] : ['skill', 'prompt']) {
      const ids = pages.filter((p) => kind === 'output' ? !isInstruction(p.kind) : p.kind === kind).map((p) => p.id);
      for (const id of ids) counts.set(id, new Map());
      // Leave room for the access checks under the Worker's 100 parameter limit.
      const batchSize = 100 - args.length - 1;
      for (let i = 0; i < ids.length; i += batchSize) {
        const batch = ids.slice(i, i + batchSize);
        const rows = this.store.all(`SELECT r.${kind}_id AS id, r.${kind}_version AS n, COUNT(*) AS total FROM agent_runs r
          WHERE r.${kind}_id IN (${batch.map(() => '?').join(',')}) AND ${read}
          ${version == null ? '' : `AND r.${kind}_version = ?`} GROUP BY r.${kind}_id, r.${kind}_version`,
        ...batch, ...args, ...(version == null ? [] : [version]));
        for (const row of rows) counts.get(row.id).set(row.n, row.total);
      }
    }
    return counts;
  }

  get(id, viewer = null) {
    const [run] = this.#query(viewer, 'r.id = ?', [id]);
    if (!run) throw new ApiError(404, 'no such run');
    return run;
  }

  file(id, slot, viewer = null) {
    const [read, args] = readableRuns(this.store, viewer);
    const file = this.store.one(`SELECT f.name, f.data FROM run_files f JOIN agent_runs r ON f.run_id = r.id
      WHERE r.id = ? AND f.slot = ? AND ${read} AND (f.slot > 0 OR r.author_id = ? OR r.share_trace = 1)`,
    id, slot, ...args, viewer);
    if (!file) throw new ApiError(404, 'no such file');
    return file;
  }

  setVisibility(id, userId, input) {
    return this.store.tx(() => {
      const run = this.get(id, userId);
      if (!run.can_share) throw new ApiError(403, 'only the author can share a run');
      if (!input?.visibility) throw new ApiError(400, 'provide visibility');
      const access = sharing(input, run.trace, run.outputs.length || run.output_page);
      if (input.visibility === 'shared') {
        // A past contribution is not a grant to publish after a role downgrade.
        for (const pin of [run.skill, run.prompt].filter(Boolean)) {
          const page = this.store.exact(pin.slug, userId);
          if (!this.store.access(userId).page(page).comment) throw new ApiError(403, 'you need permission to comment to share a run');
        }
      }
      this.store.run('UPDATE agent_runs SET visibility = ?, share_trace = ? WHERE id = ?', ...access, id);
      return this.get(id, userId);
    });
  }

  remove(id, userId) {
    this.store.tx(() => {
      // Contributors can always withdraw their own data, even after losing page access.
      if (!this.store.one('SELECT id FROM agent_runs WHERE id = ? AND author_id = ?', id, userId)
        && !this.get(id, userId).can_delete) throw new ApiError(403, 'only the author or page owner can delete a run');
      this.store.run('DELETE FROM agent_runs WHERE id = ?', id);
    });
  }
}
