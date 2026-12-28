// Each person's own notifications: what other people did that concerns them, newest first,
// each read or unread. Written in the transaction that made it happen, so a change that
// fails tells nobody, and nobody is told of what they did themself.
//
// A row names the page, comment and team; what it says of them is looked up when it is
// read, under the reader's access at that moment. Losing access to a page hides its
// notifications and their count, as it hides the page.
import { encodePath } from './paths.js';
import { displayName } from './permissions.js';
import { ApiError } from './text.js';

/** The newest kept for each person. */
export const NOTIFICATIONS_KEPT = 500;
export const NOTIFICATIONS_SHOWN = 20;
export const NOTIFICATIONS_MAX = 100; // in one answer, or marked by id in one request
const EXCERPT = 160;

const now = () => Date.now() / 1000;
const excerpt = (body) => {
  const s = body.replace(/\s+/g, ' ').trim();
  return s.length > EXCERPT ? `${s.slice(0, EXCERPT - 1).replace(/[\uD800-\uDBFF]$/, '')}…` : s;
};

const FROM = `FROM notifications x
  LEFT JOIN artifacts a ON a.id = x.artifact_id
  LEFT JOIN users actor ON actor.id = x.actor_id
  LEFT JOIN teams t ON t.id = x.team_id
  LEFT JOIN comments m ON m.id = x.comment_id
  LEFT JOIN maintenance_proposals p ON p.artifact_id = x.artifact_id AND x.type = 'update.proposed'`;

/** Where a notification leads. Review works for every reader, with a saved token too. */
function target(r) {
  if (r.slug == null) return `/?team=${encodeURIComponent(r.team)}`;
  const review = `/review/${encodePath(r.slug)}`;
  if (r.comment_id != null) return `${review}?v=${r.n}#comment-${r.comment_id}`;
  return r.proposal ? `${review}?proposal=${r.proposal}` : review;
}

export class Notifications {
  constructor(store) { this.store = store; }

  /** Tell `users` (ids) of something `by` did. Call it inside the transaction that did it. */
  #tell(users, { type, by = null, page = null, version = null, comment = null, team = null, role = null }) {
    for (const user of new Set(users)) {
      if (user === by) continue;
      this.store.run('INSERT INTO notifications (user_id, type, actor_id, artifact_id, n, comment_id, team_id, role, at) VALUES (?,?,?,?,?,?,?,?,?)',
        user, type, by, page, version, comment, team, role, now());
      this.store.run('DELETE FROM notifications WHERE user_id = ? AND id <= (SELECT id FROM notifications WHERE user_id = ? ORDER BY id DESC LIMIT 1 OFFSET ?)',
        user, user, NOTIFICATIONS_KEPT);
    }
  }

  /** The owner invited someone to a private page, or changed their role (`was`). */
  invited(page, user, by, role, was) {
    if (role === was) return;
    // Correcting an invitation nobody has read yet is still that invitation.
    const old = this.store.all("SELECT id, type FROM notifications WHERE user_id = ? AND artifact_id = ? AND type IN ('page.invited', 'page.role') AND read_at IS NULL", user, page.id);
    const type = !was || old.some((r) => r.type === 'page.invited') ? 'page.invited' : 'page.role';
    this.#tell([user], { type, by, page: page.id, role });
    for (const { id } of old) this.store.run('DELETE FROM notifications WHERE id = ?', id);
  }

  /** An invitation withdrawn is no longer news, now or if the page opens to them again. */
  uninvited(page, user) {
    this.store.run("DELETE FROM notifications WHERE user_id = ? AND artifact_id = ? AND type IN ('page.invited', 'page.role')", user, page.id);
  }

  joinedTeam(team, user, by, role, was) {
    if (role !== was) this.#tell([user], { type: was ? 'team.role' : 'team.added', by, team, role });
  }

  leftTeam(team, user) { this.store.run('DELETE FROM notifications WHERE user_id = ? AND team_id = ?', user, team); }

  /**
   * A new version of a page: for its owner, and while it is private the people invited to it.
   * Each keeps one unread notification a page, of its latest version, however often an agent publishes.
   */
  published(page, visibility, version, by) {
    const people = visibility === 'private' ? this.store.all('SELECT user_id FROM collaborators WHERE artifact_id = ?', page.id).map((r) => r.user_id) : [];
    const users = [page.owner_id, ...people].filter((id) => id !== by);
    if (!users.length) return;
    this.#tell(users, { type: 'page.published', by, page: page.id, version });
    this.store.run(`DELETE FROM notifications WHERE artifact_id = ? AND type = 'page.published' AND read_at IS NULL AND n < ?
      AND user_id IN (${users.map(() => '?').join(',')})`, page.id, version, ...users);
  }

  /** A comment is for the page's owner; a reply also for everyone else in its thread. */
  commented(page, { id, version, parent }, by) {
    const thread = parent ? this.store.all('SELECT DISTINCT author_id FROM comments WHERE id = ? OR parent_id = ?', parent, parent).map((r) => r.author_id) : [];
    this.#tell([page.owner_id, ...thread], { type: parent ? 'comment.replied' : 'comment.added', by, page: page.id, version, comment: id });
  }

  /** Someone else resolved a comment: for its author, until it is reopened. */
  resolved(comment, by, resolved) {
    this.store.run("DELETE FROM notifications WHERE comment_id = ? AND type = 'comment.resolved'", comment.id);
    if (resolved) this.#tell([comment.author_id], { type: 'comment.resolved', by, page: comment.artifact_id, version: comment.n, comment: comment.id });
  }

  /** An agent proposed an update to a maintained page: the owner's to decide, whoever's key it used. */
  proposed(page) { this.#tell([page.owner_id], { type: 'update.proposed', page: page.id, version: page.latest_version }); }

  /** The proposal was decided or overtaken, so it no longer waits. */
  settled(pageId) {
    this.store.run("UPDATE notifications SET read_at = ? WHERE artifact_id = ? AND type = 'update.proposed' AND read_at IS NULL", now(), pageId);
  }

  /** What this person may see now: their own, of teams and of pages they can still read. */
  #visible(userId) {
    const [page, args] = this.store.access(userId).pageFilter();
    return [`x.user_id = ? AND (x.artifact_id IS NULL OR (${page}))`, [userId, ...args]];
  }

  unread(userId) {
    const [where, args] = this.#visible(userId);
    return Number(this.store.one(`SELECT COUNT(*) AS n FROM notifications x LEFT JOIN artifacts a ON a.id = x.artifact_id WHERE x.read_at IS NULL AND ${where}`, ...args).n);
  }

  /** Newest first. `before`: older than this id (the last answer's next_before). `limit` 0: the unread count alone. */
  list(userId, { limit = NOTIFICATIONS_SHOWN, before, unread = false } = {}) {
    if (limit > NOTIFICATIONS_MAX) throw new ApiError(400, `limit must be 0–${NOTIFICATIONS_MAX}`);
    const out = { unread: this.unread(userId), notifications: [], next_before: null };
    if (!limit) return out;
    const [where, args] = this.#visible(userId);
    if (before != null) args.push(before);
    const rows = this.store.all(`SELECT x.id, x.type, x.n, x.role, x.at, x.read_at, x.comment_id, a.slug, a.title,
        actor.name AS actor, t.name AS team, m.body, p.id AS proposal ${FROM}
      WHERE ${where}${before != null ? ' AND x.id < ?' : ''}${unread ? ' AND x.read_at IS NULL' : ''} ORDER BY x.id DESC LIMIT ?`, ...args, limit + 1);
    out.notifications = rows.slice(0, limit).map((r) => ({
      id: Number(r.id), type: r.type, read: r.read_at != null, at: r.at,
      actor: r.actor && displayName(r.actor, userId), // null: an agent's proposal, or a deleted account
      page: r.slug == null ? null : { slug: r.slug, title: r.title },
      ...(r.n != null && { version: r.n }), ...(r.role && { role: r.role }), ...(r.team && { team: r.team }),
      ...(r.comment_id != null && { comment: { id: Number(r.comment_id), excerpt: excerpt(r.body) } }),
      url: target(r),
    }));
    if (rows.length > limit) out.next_before = out.notifications.at(-1).id;
    return out;
  }

  /** Mark one's own read, or unread again: by `ids`, or every one up to `through` (the newest that was shown). */
  mark(userId, { ids, through, read = true }) {
    const id = (n) => Number.isSafeInteger(n) && n > 0;
    if (typeof read !== 'boolean' || (ids == null) === (through == null)
        || (ids != null && (!Array.isArray(ids) || !ids.length || ids.length > NOTIFICATIONS_MAX || !ids.every(id))) || (through != null && !id(through))) {
      throw new ApiError(400, `send {"ids": [1–${NOTIFICATIONS_MAX} notification ids]} or {"through": id}, with "read": false to mark them unread`);
    }
    this.store.run(`UPDATE notifications SET read_at = ? WHERE user_id = ? AND read_at IS ${read ? '' : 'NOT '}NULL AND ${ids ? `id IN (${ids.map(() => '?').join(',')})` : 'id <= ?'}`,
      read ? now() : null, userId, ...(ids ?? [through]));
    return { unread: this.unread(userId) };
  }
}
