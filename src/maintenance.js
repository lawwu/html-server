// A maintenance plan describes work done elsewhere. Only approved updates enter
// versions. Neither a pending proposal nor an ordinary upload counts as a check.
import { randomBytes } from 'node:crypto';
import { ACTIVE } from './lifecycle.js';
import { isMarkdown } from './markdown.js';
import { isNotebook, parseNotebook } from './notebook.js';
import { encodePath } from './paths.js';
import { readOptions } from './page-source.js';
import { ApiError } from './text.js';

const DAY = 86400;
const now = () => Date.now() / 1000;
const nonce = () => randomBytes(16).toString('hex');
const conflict = (message) => { throw new ApiError(409, message); };

function approvalBlock(page, proposal, days) {
  if (page.visibility !== proposal.visibility || page.team_id !== proposal.team_id) {
    return 'The audience changed. Reject this proposal and request an update for the new audience.';
  }
  if (now() >= proposal.submitted_at + days * DAY) {
    return 'These checks have expired. Reject the proposal and request a fresh check.';
  }
  return null;
}

function text(value, field, max) {
  if (typeof value !== 'string' || !value.trim() || value.length > max || value.includes('\0')) {
    throw new ApiError(400, `${field} must be 1–${max} characters of text`);
  }
  return value.trim();
}

function lines(value, field) {
  if (!Array.isArray(value) || !value.length || value.length > 20) throw new ApiError(400, `give 1–20 entries for ${field}`);
  const entries = value.map((item) => text(item, field, 1000));
  if (entries.some((item) => /[\r\n]/.test(item))) throw new ApiError(400, `give one line per entry for ${field}`);
  return entries;
}

function checkNotebook(source) {
  try {
    // The reader can show an error in place of a notebook. A proposal must
    // contain a notebook it can actually render, with no need to run a cell.
    const doc = JSON.parse(source);
    if ((Array.isArray(doc?.cells) || Array.isArray(doc?.worksheets)) && !parseNotebook(source).invalid) return;
  } catch { /* Malformed cells and outputs are invalid input too. */ }
  throw new ApiError(400, 'give a readable notebook with saved cells and outputs');
}

export function maintenanceSpec(input) {
  const fields = ['purpose', 'data_sources', 'instructions', 'freshness_days', 'validation_criteria'];
  if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some((k) => !fields.includes(k))) {
    throw new ApiError(400, `spec must contain ${fields.join(', ')}`);
  }
  if (!Number.isInteger(input.freshness_days) || input.freshness_days < 1 || input.freshness_days > 3650) {
    throw new ApiError(400, 'freshness_days must be a whole number from 1 to 3650');
  }
  return {
    purpose: text(input.purpose, 'purpose', 1000),
    data_sources: lines(input.data_sources, 'data_sources'),
    instructions: text(input.instructions, 'instructions', 8000),
    freshness_days: input.freshness_days,
    validation_criteria: lines(input.validation_criteria, 'validation_criteria'),
  };
}

// The last check at or before the displayed version, never one from its future.
// A different plan or a manual edit calls for a check even within the interval.
const STATUS = `SELECT v.artifact_id, v.n, v.note, m.freshness_days, c.n AS verified_version, c.verified_at,
    CASE WHEN c.n = v.n AND c.revision = m.revision THEN c.verified_at + m.freshness_days * ${DAY} END AS due_at
  FROM maintenance m JOIN versions v ON v.artifact_id = m.artifact_id
  LEFT JOIN version_verifications c ON c.artifact_id = m.artifact_id AND c.n =
    (SELECT MAX(x.n) FROM version_verifications x WHERE x.artifact_id = m.artifact_id AND x.n <= v.n)`;

const statusAt = (due, at) => due == null ? 'unverified' : at >= due ? 'overdue' : 'fresh';

export class Maintenance {
  constructor(store) { this.store = store; }

  // Only this small projection can go in reader chrome, including share links.
  status(page, n = page.latest_version) {
    const row = this.store.one(STATUS + ' WHERE m.artifact_id = ? AND v.n = ?', page.id, n);
    if (!row) return null;
    const { freshness_days, verified_at, verified_version, due_at, note } = row;
    const status = statusAt(due_at, now());
    return { status, stale: status !== 'fresh', freshness_days, verified_at, verified_version, due_at, change_summary: note };
  }

  ownerReview(page) {
    const p = this.store.one('SELECT id FROM maintenance_proposals WHERE artifact_id = ?', page.id);
    return p ? reviewUrl(page.slug, p.id) : null;
  }

  // No aliases or "did you mean" suggestions: an agent key must learn nothing
  // about pages outside its owner's active, opted-in set.
  #maintained(userId, slug) {
    const a = this.store.one(`SELECT a.*, t.name AS team, m.body AS spec, m.revision, m.freshness_days
      FROM artifacts a JOIN maintenance m ON m.artifact_id = a.id LEFT JOIN teams t ON t.id = a.team_id
      WHERE a.slug = ? AND a.owner_id = ? AND a.state = ?`, slug, userId, ACTIVE);
    if (!a) throw new ApiError(404, 'no such maintained page');
    return a;
  }

  // A random revision also guards against removal and recreation at the same name.
  configure(userId, slug, spec, revision) {
    return this.store.tx(() => {
      const a = this.store.owned(slug, userId);
      if (a.state !== ACTIVE) conflict('restore this page before maintaining it');
      const old = this.store.one('SELECT * FROM maintenance WHERE artifact_id = ?', a.id);
      if (old?.revision !== revision) conflict('maintenance instructions changed. Read them again before saving');
      if (spec == null) {
        if (!old) throw new ApiError(404, 'no maintenance plan');
        this.store.run('DELETE FROM maintenance WHERE artifact_id = ?', a.id);
        return { name: a.slug, removed: true };
      }
      const { freshness_days, ...body } = maintenanceSpec(spec);
      const json = JSON.stringify(body);
      if (old) {
        if (old.body === json && old.freshness_days === freshness_days) return this.read(userId, slug);
        if (this.store.one('SELECT 1 AS ok FROM maintenance_proposals WHERE artifact_id = ?', a.id)) {
          conflict('approve or reject the pending update before changing the instructions');
        }
      }
      this.store.run(`INSERT INTO maintenance (artifact_id, revision, freshness_days, body) VALUES (?, ?, ?, ?)
        ON CONFLICT(artifact_id) DO UPDATE SET revision = excluded.revision, freshness_days = excluded.freshness_days, body = excluded.body`,
      a.id, nonce(), freshness_days, json);
      return this.read(userId, slug);
    });
  }

  read(userId, slug, includeSource = false, sourceOffset = null) {
    const a = this.#maintained(userId, slug);
    const p = this.store.one('SELECT id, base_version, visibility, team_id, summary, checks, submitted_at FROM maintenance_proposals WHERE artifact_id = ?', a.id);
    return {
      name: a.slug, base_version: a.latest_version, spec_revision: a.revision,
      spec: { ...JSON.parse(a.spec), freshness_days: a.freshness_days }, freshness: this.status(a),
      pending: p ? { id: p.id, base_version: p.base_version, summary: p.summary, submitted_at: p.submitted_at,
        checks: JSON.parse(p.checks), blocked: approvalBlock(a, p, a.freshness_days), review_url: reviewUrl(a.slug, p.id) } : null,
      ...(includeSource ? { ...this.#source(a, sourceOffset),
        format: isMarkdown(a.slug) ? 'markdown' : isNotebook(a.slug) ? 'notebook' : 'html' } : {}),
    };
  }

  #source(a, offset) {
    const version = this.store.readVersion(a);
    if (offset == null) return { source: version.source.toString('utf8') };
    const { html, end, total } = version.readSource(readOptions({ offset }));
    return { source: html, next_source_offset: end < total ? end : null };
  }

  // Filter before paging. Pending pages are still stale until the owner accepts.
  stale(userId, limit = 50, offset = 0) {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200 || !Number.isSafeInteger(offset) || offset < 0) {
      throw new ApiError(400, 'give a limit of 1–200 and a non-negative offset');
    }
    const at = now();
    const rows = this.store.all(`SELECT a.slug, a.title, a.latest_version, p.id AS proposal_id,
        s.verified_at, s.verified_version, s.due_at
      FROM artifacts a JOIN (${STATUS}) s ON s.artifact_id = a.id AND s.n = a.latest_version
      LEFT JOIN maintenance_proposals p ON p.artifact_id = a.id
      WHERE a.owner_id = ? AND a.state = ? AND (s.due_at IS NULL OR s.due_at <= ?)
      ORDER BY COALESCE(s.due_at, 0), a.id LIMIT ? OFFSET ?`,
    userId, ACTIVE, at, limit + 1, offset);
    return {
      pages: rows.slice(0, limit).map((r) => ({
        name: r.slug, title: r.title, base_version: r.latest_version, pending: !!r.proposal_id,
        status: statusAt(r.due_at, at), verified_at: r.verified_at, verified_version: r.verified_version, due_at: r.due_at,
        ...(r.proposal_id ? { review_url: reviewUrl(r.slug, r.proposal_id) } : {}),
      })),
      next_offset: rows.length > limit ? offset + limit : null,
    };
  }

  propose(userId, slug, { base_version, spec_revision, source, summary, checks }) {
    return this.store.tx(() => {
      const a = this.#maintained(userId, slug);
      if (!Number.isSafeInteger(base_version) || base_version < 1 || !spec_revision) throw new ApiError(400, 'give base_version and spec_revision from get_maintenance');
      if (a.latest_version !== base_version || a.revision !== spec_revision) conflict('the version or maintenance instructions changed. Read get_maintenance again and reapply your changes');
      if (this.store.one('SELECT 1 AS ok FROM maintenance_proposals WHERE artifact_id = ?', a.id)) conflict('an update is already awaiting review');
      if (typeof source !== 'string' || !source.trim() || source.includes('\0')) throw new ApiError(400, 'give the complete updated source');
      if (isNotebook(slug)) checkNotebook(source);
      const criteria = JSON.parse(a.spec).validation_criteria;
      if (!Array.isArray(checks) || checks.length !== criteria.length) throw new ApiError(400, 'report one check for each validation criterion, in order');
      const results = checks.map((item, i) => {
        if (item?.passed !== true) throw new ApiError(400, `check ${i + 1} must pass before proposing an update`);
        return { passed: true, evidence: text(item.evidence, 'evidence', 2000) };
      });
      const id = nonce();
      this.store.run(`INSERT INTO maintenance_proposals (artifact_id, id, base_version, visibility, team_id, source, summary, checks, submitted_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`, a.id, id, base_version, a.visibility, a.team_id,
      Buffer.from(source), text(summary, 'summary', 500), JSON.stringify(results), now());
      this.store.notifications.proposed(a);
      return { name: a.slug, proposal_id: id, status: 'pending', base_version, review_url: reviewUrl(a.slug, id) };
    });
  }

  pending(userId, slug, id, { approving = false } = {}) {
    const a = this.#maintained(userId, slug);
    const p = this.store.one('SELECT * FROM maintenance_proposals WHERE artifact_id = ? AND id = ?', a.id, id);
    if (!p || p.base_version !== a.latest_version) conflict('this proposal is no longer current. Reload Review');
    if (approving) {
      const blocked = approvalBlock(a, p, a.freshness_days);
      if (blocked) conflict(blocked);
    }
    return { page: a, ...p, source: Buffer.from(p.source) };
  }

  decide(userId, slug, { proposal_id, decision }) {
    if (typeof proposal_id !== 'string' || !proposal_id) throw new ApiError(400, 'give the proposal_id you reviewed');
    // approveUpdate reads the exact proposal again inside its own transaction.
    if (decision === 'approve') return this.store.approveUpdate(userId, slug, proposal_id);
    if (decision !== 'reject') throw new ApiError(400, 'decision must be approve or reject');
    return this.store.tx(() => {
      const { page } = this.pending(userId, slug, proposal_id);
      this.store.run('DELETE FROM maintenance_proposals WHERE artifact_id = ? AND id = ?', page.id, proposal_id);
      this.store.notifications.settled(page.id);
      return { name: slug, status: 'rejected', latest_version: page.latest_version };
    });
  }

  // Called inside the regular publish transaction. An intervening edit makes
  // a draft obsolete. Approval stamps the time of the checks, not of the click.
  published(id, n, proposal) {
    if (proposal) {
      this.store.run('INSERT INTO version_verifications (artifact_id, n, revision, verified_at) VALUES (?, ?, ?, ?)',
        id, n, proposal.page.revision, proposal.submitted_at);
    }
    this.store.run('DELETE FROM maintenance_proposals WHERE artifact_id = ?', id);
    this.store.notifications.settled(id);
  }
}

const reviewUrl = (slug, id) => `/review/${encodePath(slug)}?proposal=${id}`;
