// A stored skill is a page. Only an explicit, account-specific pin makes a
// version available as instructions. The handle identifies that choice across
// page moves, but knowing the handle never grants access.
import { createHash, randomBytes } from 'node:crypto';
import { parseDocument, visit } from 'yaml';
import { fileBytes } from './files.js';
import { ApiError } from './text.js';

export const SKILL_SCHEMA = `
CREATE TABLE IF NOT EXISTS skill_pins (
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    artifact_id INTEGER NOT NULL,
    n INTEGER NOT NULL,
    handle TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    frontmatter TEXT NOT NULL,
    PRIMARY KEY (user_id, artifact_id),
    UNIQUE (user_id, name),
    FOREIGN KEY (artifact_id, n) REFERENCES versions(artifact_id, n) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS skill_pins_by_page ON skill_pins (artifact_id);
CREATE TABLE IF NOT EXISTS skill_promotions (
    artifact_id INTEGER NOT NULL,
    n INTEGER NOT NULL,
    previous_n INTEGER,
    PRIMARY KEY (artifact_id),
    FOREIGN KEY (artifact_id, n) REFERENCES versions(artifact_id, n) ON DELETE CASCADE,
    FOREIGN KEY (artifact_id, previous_n) REFERENCES versions(artifact_id, n) ON DELETE CASCADE
);`;

const BUILTIN_NAMES = ['publish-analysis', 'address-feedback'];
export const skillHandle = uri => typeof uri === 'string'
  ? /^skill:\/\/html-server\/([a-f0-9]{24})\/v[1-9]\d*\/[a-z0-9-]{1,64}\/SKILL\.md$/.exec(uri)?.[1] : undefined;
// Claude Code tells the model where a skill's folder is, not its file. Take
// either form when recording, still for one exact version.
export const skillFileUri = uri => typeof uri === 'string' && /^skill:\/\/html-server\/[a-z0-9]+\/v[1-9]\d*\/[a-z0-9-]{1,64}$/.test(uri)
  ? uri + '/SKILL.md' : uri;
const maxSize = 1_000_000, maxHeader = 32 * 1024;
const digest = bytes => createHash('sha256').update(bytes).digest('hex');

// Markdown pages remain editable even when their frontmatter isn't a valid
// Agent Skill. Validate only when someone wants to distribute this version.
function skillHeader(bytes) {
  if (bytes.length > maxSize) throw new ApiError(400, 'Claude accepts a SKILL.md up to 1 MB.');
  const text = bytes.toString('utf8');
  const header = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(text);
  if (!header) throw new ApiError(400, 'Start SKILL.md with YAML frontmatter between --- lines, including name and description.');
  if (!text.slice(header[0].length).trim()) throw new ApiError(400, 'Add instructions after the skill frontmatter.');
  if (!Buffer.from(text).equals(bytes) || text.includes('\0')) throw new ApiError(400, 'Use UTF-8 text for SKILL.md.');
  let data;
  try {
    const doc = parseDocument(header[1], { stringKeys: true });
    if (doc.errors.length || doc.warnings.length) throw new Error();
    visit(doc, (_, node) => { if (node?.anchor) throw new Error(); });
    data = doc.toJS({ maxAliasCount: 0 });
    const json = JSON.stringify(data, (_, value) => {
      if (typeof value === 'number' && (!Number.isFinite(value) || Number.isInteger(value) && !Number.isSafeInteger(value))) throw new Error();
      if (typeof value === 'string' && (!value.isWellFormed() || value.includes('---'))) throw new Error();
      return value;
    });
    if (Buffer.byteLength(json) > maxHeader) throw new ApiError(400, 'Keep skill frontmatter under 32 KiB of JSON.');
  } catch (error) {
    if (error instanceof ApiError) throw error;
    throw new ApiError(400, 'Use valid YAML frontmatter without anchors, aliases or --- in values.');
  }
  const { name, description } = data ?? {};
  if (typeof name !== 'string' || name.length > 64 || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name) || name === 'anthropic-skills') {
    throw new ApiError(400, 'Use a skill name of 1–64 lowercase letters and digits with single hyphens between words, such as experiment-readout. The name anthropic-skills is reserved.');
  }
  if (typeof description !== 'string' || !description.trim() || description.length > 1024) {
    throw new ApiError(400, 'Give the skill a description of 1–1024 characters in the YAML frontmatter.');
  }
  return data;
}

// Keep the page path out of the URI. The final directory must match the
// skill name, even when the uploaded page was called reports.skill.md.
const skillUri = (key, name) => `skill://html-server/${key}/${name}/SKILL.md`;

function skillEntry(key, frontmatter, sha256, size) {
  const uri = skillUri(key, frontmatter.name);
  return { uri, frontmatter, resources: [{ uri, digest: 'sha256:' + sha256, size }] };
}

function entry(row) {
  return skillEntry(row.handle + '/v' + row.n, JSON.parse(row.frontmatter), row.sha256, row.size);
}

let bundled;
export function builtins() {
  // Both metadata and content come from the same in-process snapshot.
  return bundled ??= BUILTIN_NAMES.map(name => {
    const bytes = fileBytes(`src/skills/${name}/SKILL.md`);
    const header = skillHeader(bytes);
    if (header.name !== name) throw new Error('Unexpected built-in skill name');
    return { entry: skillEntry('builtin/v1', header, digest(bytes), bytes.length), text: bytes.toString('utf8') };
  });
}

export function builtinName(sha256) {
  return builtins().find(b => b.entry.resources[0].digest === 'sha256:' + sha256)?.entry.frontmatter.name;
}

function checkedVersion(store, page, { version, sha256 }) {
  if (!Number.isSafeInteger(version) || version < 1 || typeof sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(sha256)) {
    throw new ApiError(400, 'Provide the exact version and sha256 you reviewed.');
  }
  if (version > page.latest_version) throw new ApiError(404, 'no such version');
  const snapshot = store.readVersion(page, version);
  const bytes = snapshot.source;
  if (digest(bytes) !== sha256 || snapshot.sha256 !== sha256) {
    throw new ApiError(409, 'The skill source changed at this address. Review it again.');
  }
  const header = skillHeader(bytes);
  if (BUILTIN_NAMES.includes(header.name)) throw new ApiError(409, 'That name belongs to a built-in skill. Choose another name.');
  return header;
}

function checkBase(base, current) {
  if (!Number.isSafeInteger(base) || base < 0) throw new ApiError(400, 'Provide the current selection as base_version, or 0 for none.');
  if (base !== (current ?? 0)) throw new ApiError(409, 'The selected skill version changed. Reload this page and try again.');
}

export class Skills {
  constructor(store) { this.store = store; }

  status(page, userId) {
    const pin = userId == null ? null : this.store.one('SELECT n, name, handle FROM skill_pins WHERE user_id = ? AND artifact_id = ?', userId, page.id);
    const promotion = this.store.one('SELECT n, previous_n FROM skill_promotions WHERE artifact_id = ?', page.id);
    return {
      enabled_version: pin?.n ?? null, enabled_name: pin?.name ?? null,
      enabled_uri: pin ? skillUri(pin.handle + '/v' + pin.n, pin.name) : null,
      promoted_version: promotion?.n ?? null, previous_version: promotion?.previous_n ?? null,
    };
  }

  #page(userId, slug) {
    const page = this.store.exact(slug, userId);
    if (page.state !== 'active' || page.kind !== 'skill') throw new ApiError(400, 'Choose an active skill page.');
    return page;
  }

  // Recommending an older version rolls back the recommendation. Neither
  // operation publishes source or changes another account's selection.
  promote(userId, slug, input, remove = false) {
    const s = this.store;
    return s.tx(() => {
      const page = this.#page(userId, slug);
      if (page.owner_id !== userId) throw new ApiError(403, 'Only the owner can promote a skill.');
      const current = this.status(page, userId).promoted_version;
      checkBase(input.base_version, current);
      if (remove) s.run('DELETE FROM skill_promotions WHERE artifact_id = ?', page.id);
      else {
        checkedVersion(s, page, input);
        if (current !== input.version) {
          s.run(`INSERT INTO skill_promotions (artifact_id, n, previous_n) VALUES (?, ?, ?)
            ON CONFLICT (artifact_id) DO UPDATE SET previous_n = skill_promotions.n, n = excluded.n`,
          page.id, input.version, current);
        }
      }
      return this.status(page, userId);
    });
  }

  select(userId, slug, input, remove = false) {
    const s = this.store;
    return s.tx(() => {
      const page = this.#page(userId, slug);
      const current = this.status(page, userId).enabled_version;
      checkBase(input.base_version, current);
      if (remove) {
        s.run('DELETE FROM skill_pins WHERE user_id = ? AND artifact_id = ?', userId, page.id);
      } else {
        const header = checkedVersion(s, page, input);
        if (current !== input.version) {
          if (s.one('SELECT 1 FROM skill_pins WHERE user_id = ? AND name = ? AND artifact_id <> ?', userId, header.name, page.id)) {
            throw new ApiError(409, `You already enabled another skill named ${header.name}. Disable it first.`);
          }
          s.run(`INSERT INTO skill_pins (user_id, artifact_id, n, handle, name, frontmatter) VALUES (?, ?, ?, ?, ?, ?)
            ON CONFLICT (user_id, artifact_id) DO UPDATE SET n = excluded.n, handle = excluded.handle,
              name = excluded.name, frontmatter = excluded.frontmatter`,
          userId, page.id, input.version, randomBytes(12).toString('hex'), header.name, JSON.stringify(header));
          // Leave room in Claude's 100-entry, 512 KiB list for the bundled skills.
          const entries = this.list(userId);
          if (entries.length > 100 - BUILTIN_NAMES.length || Buffer.byteLength(JSON.stringify(entries)) > 500 * 1024) {
            throw new ApiError(409, 'Your Claude skill list is full. Disable another skill first.');
          }
        }
      }
      return this.status(page, userId);
    });
  }

  // Filter at query time on every lookup. A pin is never a replacement for
  // the current permission to read the underlying page.
  #rows(userId, handle, source = false) {
    const [active, args] = this.store.access(userId).pageFilter();
    return this.store.all(`SELECT a.slug, p.handle, p.n, p.frontmatter, v.sha256, v.size${source ? ', v.html' : ''}
      FROM skill_pins p JOIN artifacts a ON a.id = p.artifact_id
      JOIN versions v ON v.artifact_id = p.artifact_id AND v.n = p.n
      WHERE p.user_id = ? AND a.kind = 'skill' AND ${active}
      ${handle == null ? 'ORDER BY p.name' : 'AND p.handle = ?'}`,
    userId, ...args, ...(handle == null ? [] : [handle]));
  }

  list(userId) { return this.#rows(userId).map(entry); }

  // The client must name the exact skill it used. Other skills might have
  // been read concurrently, and a host might have cached the instructions.
  record(userId, input) {
    const { output_page, prompt, title, agent, model, note } = input, skill_uri = skillFileUri(input.skill_uri);
    if (Object.keys(input).some(k => !['skill_uri', 'builtin_sha256', 'output_page', 'prompt', 'title', 'agent', 'model', 'note', 'visibility'].includes(k))
      || (input.visibility !== undefined && input.visibility !== 'private')) {
      throw new ApiError(400, 'Use skill_uri with a private output link only. Use name and version for file uploads or sharing.');
    }
    if (typeof output_page?.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(output_page.sha256)) {
      throw new ApiError(400, 'Provide the exact output_page name, version and sha256.');
    }
    return this.store.runs.add(userId, null, { output_page, prompt, title, agent, model, note }, () => {
      const builtin = builtins().find(b => b.entry.uri === skill_uri);
      if (builtin) return this.#snapshot(userId, builtin, input.builtin_sha256);
      const handle = skillHandle(skill_uri);
      const row = handle && this.#rows(userId, handle)[0];
      if (!row || entry(row).uri !== skill_uri) throw new ApiError(404, 'no such enabled skill');
      return { name: row.slug, version: row.n, sha256: row.sha256 };
    });
  }

  // A built-in isn't a published page until someone records a run. Archive
  // exactly those bytes privately, in the run transaction. Reuse that version
  // even after a move or edit. Never write to an existing page.
  #snapshot(userId, builtin, sha256) {
    const { entry, text } = builtin;
    if ('sha256:' + sha256 !== entry.resources[0].digest) {
      throw new ApiError(409, 'The CLI and server have different built-in skill versions. Check the installation before recording.');
    }
    const s = this.store;
    const existing = s.one(`SELECT a.slug FROM artifacts a JOIN versions v ON v.artifact_id = a.id
      WHERE a.owner_id = ? AND a.state = 'active' AND a.kind = 'skill' AND a.visibility = 'private'
        AND v.n = 1 AND v.sha256 = ? AND (v.base_path LIKE 'mcp-skills/%' OR v.base_path LIKE 'mcp-skills-%/%')
      ORDER BY a.id LIMIT 1`, userId, sha256);
    if (existing) return { name: existing.slug, version: 1, sha256 };
    // A team can own the default folder. Keep personal records outside it,
    // including when the caller happens to be a member of that team.
    const suffix = randomBytes(6).toString('hex');
    const name = s.folderTeam('mcp-skills', { self: true })
      ? `mcp-skills-${suffix}/${entry.frontmatter.name}/SKILL.md`
      : `mcp-skills/${entry.frontmatter.name}-${suffix}/SKILL.md`;
    s.archiveSkill(userId, name, text);
    return { name, version: 1, sha256 };
  }

  // Forget consent on loss of access. Restoring a page or inviting someone
  // again should not unexpectedly put its instructions back into Claude.
  restrictUser(userId, pageId) {
    const [active, args] = this.store.access(userId).pageFilter();
    const page = pageId == null ? '' : 'AND artifact_id = ?';
    this.store.run(`DELETE FROM skill_pins WHERE user_id = ? ${page} AND NOT EXISTS
      (SELECT 1 FROM artifacts a WHERE a.id = skill_pins.artifact_id AND ${active})`,
    userId, ...(pageId == null ? [] : [pageId]), ...args);
  }

  restrictPage(id) {
    for (const { user_id } of this.store.all('SELECT user_id FROM skill_pins WHERE artifact_id = ?', id)) {
      this.restrictUser(user_id, id);
    }
  }

  get(userId, handle, source = false) {
    const [row] = this.#rows(userId, handle, source);
    if (!row) throw new ApiError(404, 'no such enabled skill');
    const result = entry(row);
    if (!source) return result;
    const bytes = Buffer.from(row.html);
    if (bytes.length !== row.size || digest(bytes) !== row.sha256) throw new ApiError(409, 'Skill source does not match the selected version.');
    return { uri: result.uri, text: bytes.toString('utf8'), mimeType: 'text/markdown' };
  }
}
