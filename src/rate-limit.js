// How many requests one client may make in a while, and which client a request is from.
// Used by /api/search (src/server.js), which needs no sign-in and does real work per request.
// Kept in memory: a restart (or a Cloudflare Durable Object waking) starts every client afresh,
// and several server processes each keep their own count.

/**
 * An address a proxy or a machine on the same network has, never a client on the internet:
 * loopback, the private ranges (10/8, 172.16/12, 192.168/16), link-local, and IPv6's ::1,
 * fc00::/7 and fe80::/10. "::ffff:10.0.0.1" (IPv4 seen through an IPv6 socket) counts as 10.0.0.1.
 */
export function isPrivateAddress(address) {
  const a = bare(address);
  if (a.includes(':')) return a === '::1' || /^f[cd]/.test(a) || /^fe[89ab]/.test(a);
  return /^(127\.|10\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.)/.test(a);
}

const bare = (address) => String(address || '').trim().toLowerCase().replace(/^::ffff:(?=\d+\.\d+\.\d+\.\d+$)/, '');

/**
 * The address a request is counted under. The socket's own, unless that is a private address,
 * which is what a reverse proxy on the same machine or network has: then the last address in
 * X-Forwarded-For that isn't private, since each proxy adds the address it heard from at the
 * end. (The first is whatever the client chose to send, so it is never taken ahead of one a
 * proxy added.) When every address there is private, the first: a client on the same network
 * as its proxy. A server reached directly from the internet ignores the header, so sending
 * one doesn't get a client a fresh count. An IPv6 address counts as its /64, the network one
 * customer is usually given, so that changing the rest of it doesn't either.
 */
export function clientAddress(req) {
  const socket = bare(req.socket?.remoteAddress);
  if (!isPrivateAddress(socket)) return network(socket);
  const forwarded = String(req.headers?.['x-forwarded-for'] || '').split(',').map(bare).filter(Boolean);
  if (!forwarded.length) return network(socket);
  return network(forwarded.findLast((a) => !isPrivateAddress(a)) ?? forwarded[0]);
}

/** An IPv6 address's first four groups ("2001:db8:0:1"), "::" written out; an IPv4 address as it is. */
function network(address) {
  if (!address.includes(':')) return address;
  const [head, tail] = address.split('::');
  const first = head ? head.split(':') : [], last = tail ? tail.split(':') : [];
  const groups = tail === undefined ? first : [...first, ...Array(Math.max(0, 8 - first.length - last.length)).fill('0'), ...last];
  return groups.slice(0, 4).map((g) => g.replace(/^0+(?=.)/, '')).join(':');
}

/**
 * A count per client that fills back up over time (a token bucket): each client starts with
 * `limit` requests and gets `limit` more a minute, a little at a time, never holding more than
 * `limit`. So a burst (typing in the search box sends a request per letter) is fine, and what
 * is bounded is the rate kept up over a minute.
 */
export class RateLimiter {
  /** `now`: the time in seconds, for tests. */
  constructor({ now = () => Date.now() / 1000 } = {}) {
    this.now = now;
    this.clients = new Map(); // key → { left, at }
  }

  /**
   * Count one request from `key` against `limit` a minute. Answers 0 when it may go ahead,
   * else the seconds until the next one may.
   */
  take(key, limit) {
    const now = this.now(), perSecond = limit / 60;
    const c = this.clients.get(key) ?? { left: limit, at: now };
    c.left = Math.min(limit, c.left + (now - c.at) * perSecond);
    c.at = now;
    // Kept in the order last heard from, so the ones to forget are at the front.
    this.clients.delete(key);
    this.clients.set(key, c);
    if (this.clients.size > MAX_CLIENTS) this.forget(now);
    if (c.left < 1) return Math.max(1, Math.ceil((1 - c.left) / perSecond));
    c.left -= 1;
    return 0;
  }

  /** Drop the clients not heard from for a minute (their count is full again by then), then the longest quiet if still too many. */
  forget(now) {
    for (const [key, c] of this.clients) {
      if (now - c.at < 60 && this.clients.size <= MAX_CLIENTS) break;
      this.clients.delete(key);
    }
  }
}

// The most clients remembered at once, so that requests from many addresses can't fill memory.
const MAX_CLIENTS = 50_000;
