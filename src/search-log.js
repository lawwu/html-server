// Which searches are worth counting, for the search stats (`config track-searches on`).
// The ⌘K box searches as you type, so one search for "budget" arrives as "b", "bu", "bud" and
// so on. Here each client's latest search is held back for a while, and one that carries on
// from it (or backs up from it) takes its place, so only the search a person ended on is
// counted. Which client searched is known only here, in memory, to tell one person's typing
// from another's: what is counted (Store.recordSearch) has no user, address or time of day.
import { MAX_LOGGED_QUERY_CHARS, SEARCH_SETTLE_SECONDS } from './config.js';

/** A search as it is counted: lowercase, single spaces, at most MAX_LOGGED_QUERY_CHARS. `Budget  2026 ` and `budget 2026` are one. */
export function loggedQuery(q) {
  return String(q || '').toLowerCase().replace(/\s+/g, ' ').trim().slice(0, MAX_LOGGED_QUERY_CHARS);
}

export class SearchLog {
  /** `now`: the time in seconds, for tests. */
  constructor({ now = () => Date.now() / 1000 } = {}) {
    this.now = now;
    this.waiting = new Map(); // client → { query, empty, at }, in the order last heard from
  }

  /**
   * One search by `client` (any string that tells clients apart) that found something or
   * nothing (`empty`). Answers the searches that are now settled, to be counted:
   * `[{ query, empty, at }]`. This one is not among them yet.
   */
  note(client, q, empty) {
    const query = loggedQuery(q), at = this.now(), settled = [];
    const last = this.waiting.get(client);
    this.waiting.delete(client);
    // Typing on ("bud" → "budg") or backing up ("budg" → "bud") is still the same search.
    const sameSearch = last && at - last.at <= SEARCH_SETTLE_SECONDS && (query.startsWith(last.query) || last.query.startsWith(query));
    if (last && !sameSearch) settled.push(last);
    if (query) this.waiting.set(client, { query, empty: !!empty, at });
    return [...settled, ...this.settled()];
  }

  /** The searches nothing has followed for SEARCH_SETTLE_SECONDS, taken out to be counted; and the longest waiting, when there are too many. */
  settled() {
    const at = this.now(), out = [];
    for (const [client, s] of this.waiting) {
      if (at - s.at <= SEARCH_SETTLE_SECONDS && this.waiting.size <= MAX_WAITING) break;
      this.waiting.delete(client);
      out.push(s);
    }
    return out;
  }
}

// The most clients with a search waiting, so that searches from many addresses can't fill memory.
const MAX_WAITING = 10_000;
