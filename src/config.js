// Every tunable in one place, with the reason for its value.
import { homedir } from 'node:os';
import { fileText } from './files.js';
import { join } from 'node:path';

// The running version comes from package.json, so --version, the footer and the
// release links can never drift from what's installed.
export const VERSION = JSON.parse(fileText('package.json')).version;
/** Installing this version's command line from GitHub, where a server can't offer it itself (Cloudflare). */
export const CLI_FROM_GITHUB = `npm install -g github:lawwu/html-server#v${VERSION}`;
export const REPO_URL = 'https://github.com/lawwu/html-server';
export const RELEASE_URL = `${REPO_URL}/releases/tag/v${VERSION}`; // this version's release notes

// Everything this machine keeps lives in one private folder in the user's home,
// never next to the code (an npx or npm install puts code in a throwaway cache).
// HTML_SERVER_HOME moves it; --db points the server at a different database file.
export const HOME_DIR = process.env.HTML_SERVER_HOME || join(homedir(), '.html-server');
export const DEFAULT_DB = join(HOME_DIR, 'artifacts.db');
// Which server the CLI talks to, and as whom: written by `login` (or by the first
// `serve` on this machine), readable only by you. HTML_SERVER_URL and
// HTML_SERVER_TOKEN override it for one shell or script.
export const CREDENTIALS_FILE = join(HOME_DIR, 'credentials.json');
export const FALLBACK_URL = 'http://127.0.0.1:8765';
// Where `html-server backup` writes when no path is given; `--keep N` prunes here.
export const BACKUP_DIR = join(HOME_DIR, 'backups');
export const DEFAULT_HOST = '127.0.0.1';
export const DEFAULT_PORT = 8765;
export let MAX_BODY_BYTES = 16 * 1024 * 1024; // 16 MB per version
// /api/publish sends a separate JSON metadata line before the version bytes.
export const MAX_PUBLISH_LINE_BYTES = 64 * 1024; // excluding the line feed

// A document is Markdown written in the browser as rich text (src/live-documents.js).
export const PAGE_KINDS = ['html', 'markdown', 'notebook', 'document', 'sheet', 'prompt', 'skill'];
export const isInstruction = (kind) => kind === 'prompt' || kind === 'skill';

// A page's name is its uploaded file name: no slashes or spaces, starts with a letter or
// digit (of any script: "Über-uns.md" and "日本語メモ.md" are names too), up to 100 characters.
/** The extensions a page name may end in, which a bare name ("trip-plan") leaves off. */
export const PAGE_EXT_RE = /\.(html?|md|markdown|ipynb)$/i;
export const SLUG_RE = /^[\p{L}\p{N}][\p{L}\p{N}\p{M}._-]{0,99}$/u;
export const SLUG_HINT = 'a file name: letters, digits, . _ and -, starting with a letter or digit, up to 100 characters';
// Usernames are a per-deployment setting, stored in the database
// (`node src/server.js config usernames email`): short handles by default, or emails.
export const USERNAME_RULES = {
  name: { re: /^[a-z0-9][a-z0-9_-]{0,39}$/, hint: 'lowercase letters, digits, - and _ (up to 40)' },
  email: { re: /^[^\s@/]{1,64}@[^\s@/.]+(\.[^\s@/.]+)+$/, hint: 'an email address, like alice@example.com' },
};
export const DEFAULT_USERNAMES = 'name';
// A claim link (POST /api/users/NAME/claim) shows its user a new token once, in the browser,
// so the token never passes through whatever asked for the link (a GitHub workflow's log).
// Short, because the link itself may sit in that log: whoever opens it first gets the token.
export const CLAIM_LINK_MINUTES = 15;

// GitHub sign-in for claim links: with a GitHub OAuth app's ID and secret set, a claim link
// is for a GitHub account, and shows its token only to whoever signs in to GitHub as it
// (guide/users.md#tokens-from-a-github-workflow). Set from the environment by `serve`, and by the
// Cloudflare Worker from its own: GITHUB_CLIENT_ID, GITHUB_CLIENT_SECRET, and optionally
// GITHUB_CALLBACK_URL (default: this server's /api/claim/callback, as the browser reached
// it) and GITHUB_URL / GITHUB_API_URL (GitHub Enterprise Server; also the tests' fake GitHub).
let GITHUB = null;
export function setGitHubSignIn(env = {}) {
  GITHUB = env.GITHUB_CLIENT_ID && env.GITHUB_CLIENT_SECRET ? {
    clientId: env.GITHUB_CLIENT_ID, clientSecret: env.GITHUB_CLIENT_SECRET, callbackUrl: env.GITHUB_CALLBACK_URL || '',
    web: (env.GITHUB_URL || 'https://github.com').replace(/\/+$/, ''), api: (env.GITHUB_API_URL || 'https://api.github.com').replace(/\/+$/, ''),
  } : null;
}
export const githubSignIn = () => GITHUB;

// Single sign-on through any OIDC provider (Microsoft Entra, Okta, Google Workspace,
// Keycloak…): with OIDC_ISSUER, OIDC_CLIENT_ID and OIDC_CLIENT_SECRET set, every page and
// API call needs a sign-in (a browser session) or an API token, and people make their own
// token on /account. Set from the environment by `serve` and by the Cloudflare Worker.
// See guide/sso.md.
export const SSO_SESSION_HOURS = 12; // a browser session; the provider's own session usually makes signing in again a click
export const SSO_TOKEN_IDLE_DAYS = 30; // an SSO user's API token stops working after this long without signing in (0: never)
let SSO = null;
export function setSso(env = {}) {
  const required = ['OIDC_ISSUER', 'OIDC_CLIENT_ID', 'OIDC_CLIENT_SECRET'];
  const configured = required.some((key) => env[key] != null);
  const missing = required.filter((key) => typeof env[key] !== 'string' || !env[key].trim());
  // A partial deployment must never silently turn the sign-in gate off. Validate
  // before replacing SSO, so a rejected reconfiguration preserves the existing gate.
  if (configured && missing.length) throw new Error(`incomplete single sign-on configuration: set ${missing.join(', ')}, or unset all three OIDC credentials to disable it`);
  const list = (v) => String(v ?? '').split(/[\s,]+/).filter(Boolean);
  const scopes = list(env.OIDC_SCOPES || 'openid profile email');
  if (!scopes.includes('openid')) scopes.unshift('openid'); // otherwise the provider may return only an access token
  const num = (v, fallback) => (v != null && v !== '' && Number.isFinite(Number(v)) && Number(v) >= 0 ? Number(v) : fallback);
  SSO = configured ? {
    issuer: env.OIDC_ISSUER, clientId: env.OIDC_CLIENT_ID, clientSecret: env.OIDC_CLIENT_SECRET,
    redirectUri: env.OIDC_REDIRECT_URI || '', // default: this server's /api/oidc/callback, as the browser reached it
    postLogoutRedirectUri: env.OIDC_POST_LOGOUT_REDIRECT_URI || '', // default: this server's /
    scopes: scopes.join(' '),
    adminEmails: list(env.OIDC_ADMIN_EMAILS).map((e) => e.toLowerCase()),
    adminClaim: env.OIDC_ADMIN_CLAIM || '', adminClaimValues: list(env.OIDC_ADMIN_CLAIM_VALUES),
    sessionHours: num(env.OIDC_SESSION_HOURS, SSO_SESSION_HOURS) || SSO_SESSION_HOURS,
    tokenIdleDays: num(env.OIDC_TOKEN_IDLE_DAYS, SSO_TOKEN_IDLE_DAYS),
    allowInsecureHttp: env.OIDC_ALLOW_INSECURE_HTTP === 'true', // a provider on plain http: local testing only
  } : null;
}
export const sso = () => SSO;

// The address people use to reach this server, when a proxy in front of it changes what the
// server sees (it rewrites Host, or terminates TLS without saying so): HTML_SERVER_PUBLIC_URL,
// e.g. https://pages.company.com. Links the server writes (claim links, install commands,
// the docs) and its check that a signed-in browser's changes come from its own pages use it.
// Unset, the server goes by the Host header and X-Forwarded-Proto, and with single sign-on,
// by OIDC_REDIRECT_URI's address when that's set. Never X-Forwarded-Host: anyone can send it,
// and a cache in front could keep a page written for an address of their choosing.
let PUBLIC_ORIGIN = null;
export function setPublicUrl(env = {}) {
  const v = String(env.HTML_SERVER_PUBLIC_URL ?? '').trim();
  if (!v) { PUBLIC_ORIGIN = null; return; }
  let u;
  try { u = new URL(v); } catch { throw new Error('HTML_SERVER_PUBLIC_URL must be an address like https://pages.company.com'); }
  if (!/^https?:$/.test(u.protocol)) throw new Error('HTML_SERVER_PUBLIC_URL must start with https:// or http://');
  PUBLIC_ORIGIN = u.origin;
}
/** The configured public address's origin ("https://pages.company.com"), or null. */
export function publicOrigin() {
  if (PUBLIC_ORIGIN) return PUBLIC_ORIGIN;
  if (SSO?.redirectUri) { try { return new URL(SSO.redirectUri).origin; } catch { /* not an address: ignored */ } }
  return null;
}
// A GitHub login, up to 39 characters: letters and digits, with single hyphens between them;
// Enterprise Managed Users' logins also have an underscore before the enterprise's shortcode
// (`jdoe_acme`), so single underscores too.
export const GITHUB_LOGIN_RE = /^(?=.{1,39}$)[a-z0-9](?:[-_]?[a-z0-9])*$/i;
// Who may upload new versions of a page, per deployment (`config editing open`):
// "owner" — only the person who created it (the default, so upgrading never opens
// an existing server); "open" — any signed-in user, for public, active pages.
// Either way only the owner can trash, delete or change visibility.
export const EDITING_MODES = ['owner', 'open'];
export const DEFAULT_EDITING = 'owner';
// Email usernames are shown to anonymous visitors only as "alice@…", so a public
// gallery never publishes anyone's address. Signed-in users see them in full.
export const MASK_EMAILS_FOR_ANONYMOUS = true;
// Top-level paths the server itself uses, so no page may take these names.
export const RESERVED_SLUGS = new Set(['api', 'v', 'review', 'pages', 'history', 'gallery', 'graph', 'stats', 'random', 'assets', 'docs', 'about', 'account', 'healthz', 'favicon.ico', 'robots.txt', 'llms.txt']);

// How lists of pages can be sorted (?sort=, ls --sort), with their labels on the home
// page. Featured pages stay on top whichever is chosen. Searches sort by relevance
// unless asked otherwise.
export const SORTS = { updated: 'Recently updated', created: 'Newest', views: 'Most viewed', hearts: 'Most hearts', title: 'Title A–Z' };
export const SEARCH_SORT = 'relevance';

// Usage of the API, for admins on /stats: one row per /api request, with who called
// (the MCP tool or CLI command, from the client's X-HTML-Server-Client header; else
// "browser" when a browser sent it, or plain "http"), the route's pattern (never the
// query string, body or token) and the status. After this many days a request's row is
// folded into daily totals (per day, client, tool or command, method and route), which are
// kept for good: the long-run numbers stay, only who made each call goes.
export const API_CALL_RETENTION_DAYS = 90;
// The search stats (`config track-searches on`): a search is counted once nothing has
// followed it from the same client for this long, so typing in the ⌘K box counts as the
// search it ends on, not one per letter; and at most this much of a search is kept. The
// counts are per day and deleted after API_CALL_RETENTION_DAYS.
export const SEARCH_SETTLE_SECONDS = 30;
export const MAX_LOGGED_QUERY_CHARS = 200;
export const CLIENT_KINDS = ['mcp', 'cli', 'browser', 'http'];

// "team": only the members of the page's team (and its owner) can read it.
export const VISIBILITIES = ['public', 'team', 'private'];
export const DEFAULT_VISIBILITY = 'public'; // everything visible unless an upload says private
// Teams: groups of users a page can belong to. Members add versions to the team's pages,
// and read the ones only the team can see. A maintainer also adds and removes members.
export const TEAM_NAME = { re: /^[a-z0-9][a-z0-9-]{0,39}$/, hint: 'lowercase letters, digits and dashes (up to 40)' };
export const TEAM_ROLES = ['member', 'maintainer'];
// Who may make a team, per deployment (`config teams admin`): "anyone" signed in (the
// default), or admins only. A regular user becomes the team's first maintainer.
export const TEAM_CREATION = ['anyone', 'admin'];
export const DEFAULT_TEAM_CREATION = 'anyone';

// Rendered artifacts run in an opaque origin: scripts and forms work, but they
// cannot read this origin's storage or call the API as the viewer.
// allow-popups-to-escape-sandbox: a link a page opens in a new tab (target="_blank",
// window.open) gets an ordinary, unsandboxed tab. Without it the new tab inherits the
// sandbox, and sites like Jira that need their own storage and cookies only half load.
// The page itself stays sandboxed either way.
export const SANDBOX_DEFAULT = ['allow-scripts', 'allow-forms', 'allow-popups', 'allow-popups-to-escape-sandbox', 'allow-modals'];

// Every allow-* token the HTML sandbox accepts: what `serve --sandbox-allow` may add.
export const SANDBOX_TOKENS = [
  'allow-downloads', 'allow-forms', 'allow-modals', 'allow-orientation-lock', 'allow-pointer-lock', 'allow-popups',
  'allow-popups-to-escape-sandbox', 'allow-presentation', 'allow-same-origin', 'allow-scripts',
  'allow-storage-access-by-user-activation', 'allow-top-navigation', 'allow-top-navigation-by-user-activation',
  'allow-top-navigation-to-custom-protocols',
];

/**
 * The Content-Security-Policy for rendered pages: the default sandbox plus any extra
 * allow-* permissions this server instance was started with. Throws on a token the
 * sandbox doesn't know, naming the valid ones.
 */
export function renderCsp(extra = []) {
  const unknown = extra.filter((t) => !SANDBOX_TOKENS.includes(t));
  if (unknown.length) {
    throw new Error(`unknown sandbox permission${unknown.length > 1 ? 's' : ''}: ${unknown.join(', ')}. `
      + `Valid: ${SANDBOX_TOKENS.join(', ')}`);
  }
  return `sandbox ${[...new Set([...SANDBOX_DEFAULT, ...extra])].join(' ')}`;
}

export const RENDER_CSP = renderCsp();
// A gallery card's preview (?preview=1) gets to run the page's scripts, so it can draw
// itself, and nothing else, whatever `serve --sandbox-allow` adds: a page in a list can't
// send the list's tab elsewhere, open windows or show alerts. (Not a sandbox attribute on
// the card's frame, which would also hold if the page navigated its frame: some embedded
// browsers refuse to load a sandboxed frame at all, leaving every card blank.)
export const PREVIEW_CSP = 'sandbox allow-scripts';

// Fuzzy search: each typed word also matches indexed words at least this similar
// (Ratcliff/Obershelp ratio, 0-1, the same measure as Python's difflib), so
// "sheling" finds "shelling". Words of 1-2 letters only prefix-match, because at
// that length nearly everything is "close".
export const FUZZY_CUTOFF = 0.75;
export const FUZZY_MIN_LEN = 3;
// A typo is only guessed at for a word of this many letters or more that no page has and
// no indexed word starts with. Shorter than this nearly every word has a neighbour ("sso"
// is one letter from "so", "back" from "ack"), and a word some page uses, or the start of
// one still being typed, is taken as meant.
export const TYPO_MIN_LEN = 5;
export const FUZZY_MAX_EXPANSIONS = 3; // per typed word, besides the longer words it starts
// Other forms of a typed word that some page uses match it too ("studies" finds
// "study", "running" finds "run"), up to this many per word.
export const MAX_WORD_FORMS = 4;
// Words run together or apart: "backup" also finds "back up", and "back up" finds
// "backup", when pages use the other spelling. A word is split only when it has this
// many letters, into two indexed words of SPLIT_PART_MIN letters or more, at most
// MAX_SPLITS ways.
export const SPLIT_MIN_LEN = 5;
export const SPLIT_PART_MIN = 2;
export const MAX_SPLITS = 2;
// Words a search doesn't insist on when it has others: "how do I back up" finds the pages
// with "back" and "up". They still count for a title that holds the whole search and for
// words being close together, and a search made only of them looks for them all. English
// only, and short on purpose: a word left out here can't narrow a search.
export const STOPWORDS = new Set(('a an and are as at be by can do does for from how i in is it my of on or that the this to'
  + ' was what when where which who why with').split(' '));
// Pages where the words of a search come within this many words of each other rank above
// pages that only have them all (per pair of words: three words may span twice this).
export const PROXIMITY_WORDS = 4;
// A search of more words than this isn't checked for closeness.
export const MAX_PROXIMITY_TERMS = 8;
// Search ranking (FTS5 bm25 column weights): a hit in the title counts 10x a hit in
// the page text, and the file name ("kmeans-step-through.html" → "kmeans step
// through"), aliases and tags 5x. Pages whose title contains the whole query come
// first regardless, then pages with every word whole (not only as the start of a longer
// one), then pages with the words as typed, before pages found only through a typo or
// another form of a word; then pages where the words are close together.
export const SEARCH_WEIGHTS = { title: 10, name: 5, body: 1 };
// Snippets: about this many words around what matched. The home page writes them for
// its first cards only (the others show their description), so broad searches stay quick.
export const SNIPPET_WORDS = 12;
// A search can ask for longer passages too (`?excerpts=N` on /api/search): up to this many
// per page, each about this many words, for readers (and agents) who want the matching
// part of a page rather than a hint of it.
export const MAX_EXCERPTS = 5;
export const EXCERPT_WORDS = 40;
// The longest search taken: each word of three letters or more is compared with every
// indexed word for typos, so a search is bounded before that work starts.
export const MAX_QUERY_CHARS = 1000;
export const MAX_QUERY_WORDS = 32;
// The most results one /api/search request returns (`?offset=` for the next ones).
export const SEARCH_LIMIT = 200;
// How many /api/search requests a minute one client may make, counted by address without a
// sign-in and by user with one; past it the answer is a 429 (src/rate-limit.js). A client may
// make that many at once and then gets them back evenly over the minute. Typing in the ⌘K
// box sends a request per letter, and an office can share one address, hence the room; an
// agent with a token reads many pages' worth of results, hence the more.
export const SEARCH_RATE = { anonymous: 300, signedIn: 900 };
// How a search's words combine: every word must match (`all`), or any of them (`any`).
// Unasked, a search of several words that finds nothing as `all` is run again as `any`.
export const SEARCH_MATCH = ['all', 'any'];
export const CARD_SNIPPETS = 48;
// How many cards the home page and a folder show at a time; Previous and Next (?page=N) for
// the rest. No more than CARD_SNIPPETS, so every card on show has its snippet. Each card's
// preview loads its whole page, so a smaller page of cards is a quicker one.
export const PAGE_SIZE = 24;
// The most pages one /api/artifacts request returns (`?offset=` for the next ones).
export const LIST_LIMIT = 500;
// Recently viewed: the pages a browser last opened, kept in a cookie of that browser's (each
// id with when, newest first). Signed in, they are saved to the account, the newest
// RECENT_KEPT of them, for that person alone. GET /api/recent defaults to RECENT_SHOWN.
// How a version was made (the prompt, model, tool and trace its publisher gave): the fields, and how long each may be.
export const MADE_FIELDS = ['prompt', 'model', 'tool', 'skills', 'trace'];
export const MADE_PROMPT_MAX = 8000;
export const MADE_SKILLS_MAX = 400;
export const MADE_FIELD_MAX = 120;
export const RECENT_COOKIE = 'recent';
export const RECENT_PAGES = 20;
export const RECENT_KEPT = 200;
export const RECENT_SHOWN = 5;
// Text a page writes with JavaScript (a board's tickets, a quiz's questions, a chart's
// messages) is searchable too, up to this much of it per page.
export const SCRIPT_TEXT_CHARS = 20000;

// Page views: every render counts once. Visitors are a hash of (server secret,
// day, IP, user agent), so one person counts once per day and no IP or user agent
// is stored. Crawlers, link-preview fetchers (iMessage, Slack) and command-line
// clients are not counted.
export const BOT_UA_RE = /bot|crawl|spider|slurp|preview|facebookexternalhit|curl|wget|python-urllib|node/i;
export const VIEW_REPORT_DAYS = 30;
/** People a page's Activity names, latest first; it says how many more there are. */
export const ACTIVITY_PEOPLE = 200;
// /stats's Popular list: the pages with the most visits over the last 2 weeks, or the period
// picked from these (?weeks=, any number up to POPULAR_MAX_WEEKS, or all). A visit counts each
// visitor once a day per page, so reloading a page while you edit it doesn't make it popular.
export const POPULAR_WEEKS = 2;
export const POPULAR_CHOICES = [1, 2, 4, 8, 12, 26, 52];
export const POPULAR_MAX_WEEKS = 520;

// Table of contents: added to a page at render time (never to the stored version)
// when it has at least this many h2/h3 headings. public/toc.js decides placement;
// a page opts out with <meta name="toc" content="off">, a single view with ?toc=0.
export const TOC_MIN_HEADINGS = 3;

// Tags: server-side labels; manual tagging is capped at MAX_TAGS_PER_PAGE. A page's <meta name="category"> is
// added as a tag automatically; the rest are added and removed by the page's editors.
export const TAG_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;
export const MAX_TAGS_PER_PAGE = 20;
// The site's own list of categories (admins keep it): how many, and how long a line saying what belongs in one.
export const MAX_SITE_CATEGORIES = 40;
export const CATEGORY_DESCRIPTION_MAX = 200;

// Assets: images (and PDFs) that notes embed, uploaded by `sync` or the API. Notes
// inline images as data: URIs when rendered, because pages are sandboxed and a sandbox
// may block loading files; MAX_INLINE_BYTES caps that per image (bigger ones link).
export const ASSET_TYPES = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', avif: 'image/avif',
  svg: 'image/svg+xml', pdf: 'application/pdf',
};
export let MAX_ASSET_BYTES = 10 * 1024 * 1024;

/**
 * Lower the upload limits where the database can't hold more per row: a Cloudflare
 * Durable Object's SQLite stores at most 2 MB in one row (cloudflare/worker.js).
 */
export function setUploadLimits({ body, asset }) {
  if (body) MAX_BODY_BYTES = body;
  if (asset) MAX_ASSET_BYTES = asset;
}
export const MAX_INLINE_BYTES = 3 * 1024 * 1024;

export const MAX_COMMENT_CHARS = 10_000;
/** A comment may quote this much of the page, with this much of the text on either side to place it. */
export const COMMENT_QUOTE_MAX = 1000;
/** A limited link (/v/<token> that expires, counts its views or asks a password) lasts at most this long; a page has at most this many. */
export const SHARE_LINK_MAX_DAYS = 365;
export const SHARE_LINKS_PER_PAGE = 50;
export const COMMENT_ANCHOR_CONTEXT = 64;
// Page data (what a page keeps of what its readers do): a value at most this big as JSON,
// this many keys of everyone's and of each reader's, and this much in all, per page.
export const MAX_DATA_VALUE_BYTES = 64 * 1024;
/** The most page data values one request sets or deletes, all or none (a board laid out at once). */
export const MAX_DATA_BATCH = 100;
export const MAX_DATA_SHARED_KEYS = 1000;
export const MAX_DATA_READER_KEYS = 100;
export const MAX_DATA_PAGE_BYTES = 5 * 1024 * 1024;
export const DATA_SCOPES = ['mine', 'each', 'shared'];
export const DIFF_CONTEXT_LINES = 3;
// The most work one diff may take, so none holds up the server (each limit is about 0.13 s
// on an M1 Max). Up to DIFF_MAX_CELLS lines × lines, an exact table of what the versions
// share (at most 50 MB); past that Myers' diff, whose memory is the lines alone and whose
// time grows with how much changed, for up to DIFF_MAX_STEPS steps. Past both: "too many
// changes to show". A 40,000-line page with a few edits takes a few milliseconds.
export const DIFF_MAX_CELLS = 25_000_000;
export const DIFF_MAX_STEPS = 10_000_000;
