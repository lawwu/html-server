// Account permissions for a page. A /v/ link can authorize a render, never an
// account operation. It is checked separately by Store.renderShare.
import { MASK_EMAILS_FOR_ANONYMOUS } from './config.js';
import { ACTIVE, TRASHED } from './lifecycle.js';
import { pageUrl } from './paths.js';
import { ApiError } from './text.js';

const REVIEWERS = ['commenter', 'editor'];
export const ROLES = ['viewer', ...REVIEWERS];
export const SCOPES = ['shared', 'review'];

const SHARED = "(a.visibility = 'private' AND a.id IN (SELECT artifact_id FROM collaborators WHERE user_id = ?))";

// A reply is stored on its thread's version. Reading or reviewing an older
// version cannot clear the latest one. A new version needs no reset or fan-out.
const PENDING = `c.role IN ('${REVIEWERS.join("', '")}') AND c.reviewed_version < a.latest_version
  AND NOT EXISTS (SELECT 1 FROM versions v WHERE v.artifact_id = a.id AND v.n = a.latest_version AND v.author_id = c.user_id)
  AND NOT EXISTS (SELECT 1 FROM comments m WHERE m.artifact_id = a.id AND m.n = a.latest_version AND m.author_id = c.user_id)`;
// Start with the indexed invitations for one account. The queue and
// needs_review in an ordinary result set use this same set of page IDs.
const REVIEW_IDS = `SELECT c.artifact_id FROM collaborators c JOIN artifacts a ON a.id = c.artifact_id
  WHERE c.user_id = ? AND a.state = 'active' AND a.visibility = 'private' AND ${PENDING}`;

/** "alice@example.com" → "alice@…" for viewers who aren't signed in. */
export function displayName(name, viewerId) {
  if (!MASK_EMAILS_FOR_ANONYMOUS || viewerId != null || !name.includes('@')) return name;
  return `${name.split('@')[0]}@…`;
}

// One viewer per operation. Recheck access on the next request or room change.
export class ViewerAccess {
  #store; #id; #admin; #teams; #editing; #grants;

  constructor(store, id) {
    this.#store = store;
    this.#id = id ?? null;
  }

  get id() { return this.#id; }
  get #isAdmin() {
    return this.#admin ??= this.id != null && !!this.#store.one('SELECT is_admin FROM users WHERE id = ?', this.id)?.is_admin;
  }

  owns(a) { return this.id != null && a.owner_id === this.id; }

  #member(teamId) {
    return teamId != null && (this.#teams ??= this.#store.teamIds(this.id)).has(teamId);
  }

  #named(page) {
    // Store.changed() clears this cache before rechecking live connections.
    this.#grants ??= this.#store.cached(`collaborators:${this.id}`, () => new Map(this.#store.all(
      'SELECT artifact_id, role, grant_id FROM collaborators WHERE user_id = ?', this.id,
    ).map((g) => [g.artifact_id, g])));
    return this.#grants.get(page.id);
  }

  #needsReview(page) {
    // A detail, page bar or comment action needs exactly one live status.
    return !!this.#store.one(`${REVIEW_IDS} AND c.artifact_id = ?`, this.id, page.id);
  }

  page(a) {
    const viewer = this, signedIn = this.id != null;
    const active = a.state === ACTIVE;
    const owner = this.owns(a);
    const published = active && a.visibility === 'public';
    const privatePage = a.visibility === 'private';
    const team = signedIn && !owner && active && a.visibility === 'team' && a.team_id != null && (this.#isAdmin || this.#member(a.team_id));
    const grant = signedIn && !owner && active && privatePage ? this.#named(a) : null;
    const role = owner ? 'owner' : grant?.role ?? null;
    const read = owner || published || team || !!grant;
    const reviewer = REVIEWERS.includes(role);
    const comment = signedIn && active && read && role !== 'viewer';
    return {
      role, owner, read, reviewer, comment, grantId: grant?.grant_id,
      // Preserve the pre-existing editor and page-data rules outside private invitations.
      get openThreads() { return !!grant || this.edit; },
      get writeData() { return read && (!grant || this.edit); },
      get sync() { return this.edit && !grant; },
      get grantAssets() { return this.edit && !grant; },
      get needsReview() { return reviewer && viewer.#needsReview(a); },
      get edit() {
        return owner || role === 'editor' || (active && !privatePage && signedIn
          && (viewer.#member(a.team_id) || (published && (viewer.#editing ??= viewer.#store.editing) === 'open')));
      },
      // Owners retain metadata access in Trash. Content changes need an active page.
      get publish() { return active && this.edit; },
      get feature() { return viewer.#isAdmin && read && !grant; },
      changeComment: (authorId) => comment && (owner || authorId === viewer.id),
      move: owner && active,
      manage: owner && active && privatePage,
      // Team members and admins keep the existing team link. A private
      // collaborator must never learn the owner's independent share link.
      share: owner || team,
    };
  }

  linkTarget(name) {
    return this.#store.candidates(name).find((a) => a.state === ACTIVE && this.page(a).read) ?? null;
  }

  // SQL equivalents for rows aliased as a. Apply these before ranking,
  // counting or limiting results on both SQLite and PostgreSQL.
  teamFilter() {
    if (this.id == null) return ['0 = 1', []];
    return ['(a.team_id IS NOT NULL AND (a.team_id IN (SELECT m.team_id FROM team_members m WHERE m.user_id = ?)'
      + ' OR EXISTS (SELECT 1 FROM users au WHERE au.id = ? AND au.is_admin = 1)))', [this.id, this.id]];
  }

  pageFilter({ state = ACTIVE, scope } = {}) {
    if (scope) {
      if (!SCOPES.includes(scope)) throw new ApiError(400, `scope must be one of ${SCOPES.join(', ')}`);
      if (state !== ACTIVE) throw new ApiError(400, 'page scopes are for active pages only');
      if (this.id == null) throw new ApiError(401, 'sign in to see pages shared with you');
      if (scope === 'review') return [`a.id IN (${REVIEW_IDS})`, [this.id]];
      return [`a.state = ? AND ${SHARED}`, [ACTIVE, this.id]];
    }
    if (state === TRASHED) return ['a.state = ? AND a.owner_id = ?', [TRASHED, this.id ?? -1]];
    if (this.id == null) return ["a.state = ? AND a.visibility = 'public'", [ACTIVE]];
    const [team, args] = this.teamFilter();
    return [`a.state = ? AND (a.visibility = 'public' OR a.owner_id = ? OR (a.visibility = 'team' AND ${team}) OR ${SHARED})`,
      [ACTIVE, this.id, ...args, this.id]];
  }

  // Only reporting review status needs this check. Visibility and roles
  // still come from pageFilter and page. A review queue already applied
  // REVIEW_IDS in the listing statement, including for ranked searches.
  pendingFor(rows, scope) {
    if (scope === 'review') return new Set(rows.map(row => row.id));
    if (this.id == null) return;
    const ids = rows.filter(a => a.visibility === 'private' && !this.owns(a)).map(a => a.id);
    if (!ids.length) return;
    // For a long list, read the queue once and stay below the binding limit.
    if (ids.length > 90) return new Set(this.#store.all(REVIEW_IDS, this.id).map(r => r.artifact_id));
    return new Set(this.#store.all(`${REVIEW_IDS} AND c.artifact_id IN (${ids.map(() => '?').join(',')})`,
      this.id, ...ids).map(r => r.artifact_id));
  }

  // An API summary must never include an invitation's file credentials.
  summary(a, access = this.page(a), pending) {
    return {
      slug: a.slug,
      kind: a.kind,
      url: pageUrl(a.slug),
      path: a.slug,
      source_path: a.path || '',
      owner: displayName(a.owner, this.id),
      title: a.title,
      description: a.description,
      category: a.category,
      concept_type: a.concept_type || '',
      okf: a.okf || '',
      state: a.state,
      visibility: a.visibility,
      team: a.team ?? null,
      latest_version: a.latest_version,
      ...(a.bundled ? { bundled: true } : {}),
      role: access.role,
      ...(a.visibility === 'private' ? { can_edit: access.publish } : {}),
      needs_review: pending ? access.reviewer && pending.has(a.id) : access.needsReview,
      ...(access.share ? { share_url: `/v/${a.share_id}` } : {}),
      created_at: a.created_at,
      updated_at: a.updated_at,
      views: a.views ?? null,
      hearts: Number(a.hearts ?? 0),
      tags: a.tags_csv ? a.tags_csv.split(',').sort() : [],
      pinned: a.pinned_at != null,
    };
  }
}
