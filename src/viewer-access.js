// One viewer, one synchronous operation. A membership, promotion or revocation
// between requests must be visible on the next read, including in a live room.
import { MASK_EMAILS_FOR_ANONYMOUS } from './config.js';
import { ACTIVE, TRASHED } from './lifecycle.js';
import { pageUrl } from './paths.js';

/** "alice@example.com" → "alice@…" for viewers who aren't signed in. */
export function displayName(name, viewerId) {
  if (!MASK_EMAILS_FOR_ANONYMOUS || viewerId != null || !name.includes('@')) return name;
  return `${name.split('@')[0]}@…`;
}

export class ViewerAccess {
  #store; #id; #admin; #teams; #editing;

  constructor(store, id) {
    this.#store = store;
    this.#id = id ?? null;
  }

  get id() { return this.#id; }
  get admin() {
    return this.#admin ??= this.id != null && !!this.#store.one('SELECT is_admin FROM users WHERE id = ?', this.id)?.is_admin;
  }

  owns(a) { return this.id != null && a.owner_id === this.id; }

  #member(teamId) {
    return teamId != null && (this.#teams ??= this.#store.teamIds(this.id)).has(teamId);
  }

  #readsTeamPage(a) {
    return a.visibility === 'team' && a.team_id != null && (this.admin || this.#member(a.team_id));
  }

  canRead(a) {
    return this.owns(a) || (a.state === ACTIVE && (a.visibility === 'public' || this.#readsTeamPage(a)));
  }

  // An admin can read every team's pages. Editing still requires membership
  // unless the viewer owns the page or the site allows open public editing.
  canEdit(a) {
    if (this.id == null) return false;
    if (this.owns(a)) return true;
    if (a.state !== ACTIVE || a.visibility === 'private') return false;
    return this.#member(a.team_id) || (a.visibility === 'public' && (this.#editing ??= this.#store.editing) === 'open');
  }

  // A browser tab sends no token. A team's readers need the share URL to open
  // its team-only pages. A public page's share URL stays with its owner.
  canShare(a) { return this.owns(a) || (a.state === ACTIVE && this.#readsTeamPage(a)); }

  linkTarget(name) {
    return this.#store.candidates(name).find((a) => a.state === ACTIVE && this.canRead(a)) ?? null;
  }

  // SQL equivalents for rows aliased as a. Apply these before ranking,
  // counting or limiting results on both SQLite and PostgreSQL.
  teamFilter() {
    if (this.id == null) return ['0 = 1', []];
    return ['(a.team_id IS NOT NULL AND (a.team_id IN (SELECT m.team_id FROM team_members m WHERE m.user_id = ?)'
      + ' OR EXISTS (SELECT 1 FROM users au WHERE au.id = ? AND au.is_admin = 1)))', [this.id, this.id]];
  }

  pageFilter({ state = ACTIVE, publicPages = true, via } = {}) {
    if (state === TRASHED) return ['a.state = ? AND a.owner_id = ?', [TRASHED, this.id ?? -1]];
    const terms = [], args = [ACTIVE];
    if (publicPages) terms.push("a.visibility = 'public'");
    if (this.id != null) {
      const [team, values] = this.teamFilter();
      terms.push('a.owner_id = ?', `(a.visibility = 'team' AND ${team})`);
      args.push(this.id, ...values);
    }
    // Only an asset grant may use a validated share instead of normal access.
    if (via) { terms.push('a.share_id = ?'); args.push(via); }
    return [`a.state = ? AND (${terms.join(' OR ') || '0 = 1'})`, args];
  }

  summary(a) {
    return {
      slug: a.slug,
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
      ...(this.canShare(a) ? { share_url: `/v/${a.share_id}` } : {}),
      created_at: a.created_at,
      updated_at: a.updated_at,
      views: a.views ?? null,
      hearts: Number(a.hearts ?? 0),
      tags: a.tags_csv ? a.tags_csv.split(',').sort() : [],
      pinned: a.pinned_at != null,
    };
  }
}
