// Account permissions for a page. A /v/ link can authorize a render, never an
// account operation. It is checked separately by Store.renderShare.
import { ACTIVE, TRASHED } from './lifecycle.js';
import { ApiError } from './text.js';

const REVIEWERS = ['commenter', 'editor'];
export const ROLES = ['viewer', ...REVIEWERS];
export const SCOPES = ['shared', 'review'];

// Set form of the read rule below. Apply before ranking, counts and pagination
// on both SQL backends. Site admins can read a team page without being a member.
export const TEAM_READER = '(a.team_id IN (SELECT m.team_id FROM team_members m WHERE m.user_id = ?)'
  + ' OR EXISTS (SELECT 1 FROM users au WHERE au.id = ? AND au.is_admin = 1))';
const SHARED = "(a.visibility = 'private' AND a.id IN (SELECT artifact_id FROM collaborators WHERE user_id = ?))";
export const CAN_READ = `(a.visibility = 'public' OR a.owner_id = ? OR (a.visibility = 'team' AND ${TEAM_READER}) OR ${SHARED})`;
export const viewerArgs = (id) => Array(4).fill(id ?? -1);

// A reply is stored on its thread's version. Reading or reviewing an older
// version cannot clear the latest one. A new version needs no reset or fan-out.
const PENDING = `c.role IN ('${REVIEWERS.join("', '")}') AND c.reviewed_version < a.latest_version
  AND NOT EXISTS (SELECT 1 FROM versions v WHERE v.artifact_id = a.id AND v.n = a.latest_version AND v.author_id = c.user_id)
  AND NOT EXISTS (SELECT 1 FROM comments m WHERE m.artifact_id = a.id AND m.n = a.latest_version AND m.author_id = c.user_id)`;
// Start with the indexed invitations for one account. The queue and
// needs_review in an ordinary result set use this same set of page IDs.
const REVIEW_IDS = `SELECT c.artifact_id FROM collaborators c JOIN artifacts a ON a.id = c.artifact_id
  WHERE c.user_id = ? AND a.state = 'active' AND a.visibility = 'private' AND ${PENDING}`;

export function pageFilter(viewerId, state = ACTIVE, scope) {
  if (scope) {
    if (!SCOPES.includes(scope)) throw new ApiError(400, `scope must be one of ${SCOPES.join(', ')}`);
    if (state !== ACTIVE) throw new ApiError(400, 'page scopes are for active pages only');
    if (viewerId == null) throw new ApiError(401, 'sign in to see pages shared with you');
    if (scope === 'review') return [`a.id IN (${REVIEW_IDS})`, [viewerId]];
    return [`a.state = ? AND ${SHARED}`, [ACTIVE, viewerId]];
  }
  if (state === TRASHED) return ['a.state = ? AND a.owner_id = ?', [TRASHED, viewerId ?? -1]];
  return [`a.state = ? AND ${CAN_READ}`, [ACTIVE, ...viewerArgs(viewerId)]];
}

// One evaluator per operation or result set. Consult memberships only when
// needed. Never cache pending reviews across requests (comments can change).
export function permissionsFor(store, id) {
  const signedIn = id != null;
  let admin, teams, grants, pending;
  const isAdmin = () => signedIn && (admin ??= !!store.one('SELECT is_admin FROM users WHERE id = ?', id)?.is_admin);
  const member = (team) => signedIn && team != null && (teams ??= store.teamIds(id)).has(team);
  const named = (page) => {
    // Store.changed() clears this cache before rechecking live connections.
    grants ??= store.cached(`collaborators:${id}`, () => new Map(store.all(
      'SELECT artifact_id, role, grant_id FROM collaborators WHERE user_id = ?', id,
    ).map((g) => [g.artifact_id, g])));
    return grants.get(page.id);
  };
  const needsReview = (page) => {
    pending ??= new Set(store.all(REVIEW_IDS, id).map((r) => r.artifact_id));
    return pending.has(page.id);
  };
  return (a) => {
    const active = a.state === ACTIVE;
    const owner = signedIn && a.owner_id === id;
    const published = active && a.visibility === 'public';
    const privatePage = a.visibility === 'private';
    const team = active && a.visibility === 'team' && a.team_id != null && (isAdmin() || member(a.team_id));
    const grant = signedIn && !owner && active && privatePage ? named(a) : null;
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
      get needsReview() { return reviewer && needsReview(a); },
      get edit() {
        return owner || role === 'editor' || (active && !privatePage && signedIn
          && (member(a.team_id) || (published && store.editing === 'open')));
      },
      // Owners retain metadata access in Trash. Content changes need an active page.
      get publish() { return active && this.edit; },
      get feature() { return isAdmin() && read && !grant; },
      changeComment: (authorId) => comment && (owner || authorId === id),
      move: owner && active,
      manage: owner && active && privatePage,
      // Team members and admins keep the existing team link. A private
      // collaborator must never learn the owner's independent share link.
      share: owner || team,
    };
  };
}
