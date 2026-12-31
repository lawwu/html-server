// All data access, on SQLite: Node's built-in node:sqlite by default, or any database
// object with the same small synchronous interface (exec, prepare → run/get/all,
// optionally transaction(fn) and close), such as a Cloudflare Durable Object's
// (cloudflare/sqlite.js) or PostgreSQL through src/postgres.js, which translates this
// file's SQL and brings its own search index (a database's `search`; see sqliteSearch). Each request's handler runs to completion against a
// synchronous database, so each method is atomic without locks; multi-statement writes
// still go through tx() so a failure leaves nothing half-done.
import { createHash, createHmac, pbkdf2Sync, randomBytes, timingSafeEqual } from 'node:crypto';
import {
  ACTIVITY_PEOPLE, API_CALL_RETENTION_DAYS, ASSET_TYPES, BOT_UA_RE, CLAIM_LINK_MINUTES, CLIENT_KINDS, GITHUB_LOGIN_RE, MAX_ASSET_BYTES, MAX_TAGS_PER_PAGE, SEARCH_MATCH, SEARCH_WEIGHTS, TAG_RE, DEFAULT_EDITING, DEFAULT_USERNAMES, DEFAULT_VISIBILITY, EDITING_MODES, MAX_COMMENT_CHARS,
  DATA_SCOPES, LIST_LIMIT, MAX_DATA_BATCH, MAX_DATA_PAGE_BYTES, MAX_DATA_READER_KEYS, MAX_DATA_SHARED_KEYS, MAX_DATA_VALUE_BYTES,
  PAGE_EXT_RE, PAGE_KINDS, isInstruction, POPULAR_WEEKS, SEARCH_SORT, SLUG_HINT, SLUG_RE, SORTS, USERNAME_RULES,
  DEFAULT_TEAM_CREATION, TEAM_CREATION, TEAM_NAME, TEAM_ROLES, VIEW_REPORT_DAYS, VISIBILITIES,
  RECENT_KEPT, RECENT_SHOWN, COMMENT_QUOTE_MAX, COMMENT_ANCHOR_CONTEXT, SHARE_LINK_MAX_DAYS, SHARE_LINKS_PER_PAGE, MADE_FIELDS, MADE_PROMPT_MAX, MADE_FIELD_MAX, MADE_SKILLS_MAX, MAX_SITE_CATEGORIES, CATEGORY_DESCRIPTION_MAX,
} from './config.js';
import { encodePath, isPagePath, pageUrl, parentPath, validatePath } from './paths.js';
import { checkPath, MAX_FILE_LIST, MAX_FILE_READ } from './bundle.js';
import { ACTIVE, NONE, PURGED, TRASHED, transition } from './lifecycle.js';
import { compareEntry, compareVersions } from './comparison.js';
import { pageDeclarations } from './page-markup.js';
import { htmlKind, typeDefinition } from './types.js';
import { graphIndex } from './graph.js';
import { candidateLists, linkNames } from './link-targets.js';
import { Version } from './version.js';
import { ROLES, ViewerAccess, displayName } from './permissions.js';
import { AgentRuns, RUN_SCHEMA } from './runs.js';
import { builtinName, Skills, SKILL_SCHEMA } from './skills.js';
import { Maintenance } from './maintenance.js';
import { Notifications } from './notifications.js';
import {
  assetPaths, indexFolder, isMarkdown, linkCandidates, pageNameKey, noteAssets, noteLinks, noteSlug, noteTags, noteTitle, pageHref, parseFrontmatter, publishedRoot, renderMarkdown, safeDecode,
} from './markdown.js';
import { bundleInfo, bundleRole, conceptType, frontmatter, indexSections, RESERVED_RE } from './okf.js';
import { isNotebook, markdownCells, notebookMarkdown, parseNotebook } from './notebook.js';
import {
  ApiError, HIT, Vocabulary, bracketHits, expansions, extractLinks, extractText, ftsMatch, ftsNear, metaContent, queryWords, requiredTerms, scriptText,
  searchName, searchPassages, unpackTerms,
} from './text.js';

const notebookOf = (slug, text) => isNotebook(slug) ? parseNotebook(text) : null;
const linkText = (slug, text, nb = notebookOf(slug, text)) => nb ? markdownCells(nb) : isMarkdown(slug) ? text : null;
const linkedPages = (text, md, path, root) => md == null ? extractLinks(text, { basePath: path, isSlug: isPagePath }) : noteLinks(md, { path, root });
const linkedAssets = (text, md) => md == null ? assetPaths(text) : noteAssets(md);

function searchBody(slug, text, nb = notebookOf(slug, text), html = null) {
  if (nb || isMarkdown(slug)) return extractText(renderMarkdown(nb ? notebookMarkdown(nb) : text)).body;
  return `${(html ?? extractText(text)).body} ${scriptText(text).replace(/\n/g, ' ')}`.trim();
}

// Reading a note needs its own version's title and tags, without rendering
// the whole document once for search and a second time for display.
export function noteHeader(slug, text, kind, nb = notebookOf(slug, text)) {
  const { data, body } = nb ? { data: { ...nb.metadata, ...nb.front }, body: markdownCells(nb) } : parseFrontmatter(text);
  const tags = noteTags(nb ? { tags: data.tags ?? data.keywords ?? [] } : data).map(normalizeTag).filter(Boolean);
  const category = normalizeTag(data.category);
  if (category && !tags.includes(category)) tags.push(category);
  kind ??= isInstruction(data.kind) || data.kind === 'document' ? data.kind : slug.match(/(?:^|[/.])(skill|prompt)\.(md|markdown)$/i)?.[1].toLowerCase() ?? 'markdown';
  const title = nb ? (data.title ? String(data.title) : noteTitle({}, body, slug.replace(/\.ipynb$/i, '.md')))
    : noteTitle(isInstruction(kind) && !data.title && data.name ? { title: data.name } : data, body, slug);
  return {
    kind: nb ? 'notebook' : kind, title, description: String(data.description ?? data.summary ?? ''),
    category: category || tags[0] || '', tags,
    aliases: (Array.isArray(data.aliases) ? data.aliases : data.aliases ? [data.aliases] : []).map(x => String(x).trim()).filter(Boolean),
    draft: data.draft === true || data.publish === false,
  };
}

/**
 * What a page says about itself, for HTML and Markdown alike: title, description,
 * category, tags it declares, its searchable text, and the pages it links to (a note's
 * Markdown links are read from where it lives, `path`, under `root`: see pageHref). A note
 * whose frontmatter names a `type` is a concept (src/okf.js), and `conceptType` is that type.
 */
export function pageMeta(slug, text, { path = slug, root = '', kind } = {}) {
  const nb = notebookOf(slug, text), md = linkText(slug, text, nb);
  if (md != null) {
    const header = noteHeader(slug, text, kind, nb);
    return {
      ...header, body: searchBody(slug, text, nb), links: linkedPages(text, md, path, root), assets: linkedAssets(text, md),
      ...(!nb && { conceptType: conceptType(frontmatter(text) ?? parseFrontmatter(text).data, path) }),
    };
  }
  const html = extractText(text);
  const { category, tags } = htmlTags(text);
  return {
    kind: htmlKind(text), title: html.title, description: metaContent(text, 'description'), category,
    tags, body: searchBody(slug, text, null, html),
    links: extractLinks(text, { basePath: path, isSlug: isPagePath }),
    assets: assetPaths(text),
  };
}

function htmlTags(text) {
  const category = metaContent(text, 'category').toLowerCase();
  return { category, tags: [normalizeTag(category)].filter(Boolean) };
}

// Same schema as the Python version, so an existing artifacts.db keeps working.
// sessions: signed-in browsers (single sign-on); the cookie holds the id, the table its hash.
// github_claims: claim links for a GitHub account (with GitHub sign-in on). The user is found
// or made only once someone signs in to GitHub as `login`; `state_hash` is the sign-in under way.
const SCHEMA = `
PRAGMA foreign_keys = ON;
CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL UNIQUE,
    token_hash TEXT NOT NULL UNIQUE,
    is_admin INTEGER NOT NULL DEFAULT 0,
    created_at REAL NOT NULL
);
CREATE TABLE IF NOT EXISTS artifacts (
    id INTEGER PRIMARY KEY,
    owner_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    slug TEXT NOT NULL,
    title TEXT NOT NULL,
    state TEXT NOT NULL,
    share_id TEXT NOT NULL UNIQUE,
    visibility TEXT NOT NULL DEFAULT 'public',
    latest_version INTEGER NOT NULL,
    created_at REAL NOT NULL,
    updated_at REAL NOT NULL,
    UNIQUE (slug)
);
CREATE TABLE IF NOT EXISTS collaborators (
    artifact_id INTEGER NOT NULL REFERENCES artifacts(id) ON DELETE CASCADE,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    role TEXT NOT NULL CHECK (role IN ('${ROLES.join("', '")}')),
    grant_id TEXT NOT NULL UNIQUE,
    reviewed_version INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (artifact_id, user_id)
);
CREATE INDEX IF NOT EXISTS collaborators_by_user ON collaborators (user_id, artifact_id);
CREATE TABLE IF NOT EXISTS page_addresses (
    path TEXT PRIMARY KEY COLLATE NOCASE,
    artifact_id INTEGER NOT NULL REFERENCES artifacts(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS addresses_by_artifact ON page_addresses (artifact_id);
CREATE TABLE IF NOT EXISTS moves (
    id INTEGER PRIMARY KEY,
    artifact_id INTEGER NOT NULL REFERENCES artifacts(id) ON DELETE CASCADE,
    old_path TEXT NOT NULL,
    new_path TEXT NOT NULL,
    created_at REAL NOT NULL
);
CREATE INDEX IF NOT EXISTS moves_by_artifact ON moves (artifact_id, id);
CREATE TABLE IF NOT EXISTS versions (
    artifact_id INTEGER NOT NULL REFERENCES artifacts(id) ON DELETE CASCADE,
    n INTEGER NOT NULL,
    html BLOB NOT NULL,
    sha256 TEXT NOT NULL,
    size INTEGER NOT NULL,
    note TEXT NOT NULL DEFAULT '',
    created_at REAL NOT NULL,
    PRIMARY KEY (artifact_id, n)
);
CREATE TABLE IF NOT EXISTS bundle_files (
    artifact_id INTEGER NOT NULL,
    n INTEGER NOT NULL,
    path TEXT NOT NULL,
    data BLOB NOT NULL,
    sha256 TEXT NOT NULL,
    PRIMARY KEY (artifact_id, n, path),
    FOREIGN KEY (artifact_id, n) REFERENCES versions(artifact_id, n) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS versions_by_time ON versions (created_at);
-- A plan travels with its page. At most one pending revision, deliberately
-- outside versions, search, history, and every published URL.
CREATE TABLE IF NOT EXISTS maintenance (
    artifact_id INTEGER NOT NULL REFERENCES artifacts(id) ON DELETE CASCADE,
    revision TEXT NOT NULL,
    freshness_days INTEGER NOT NULL,
    body TEXT NOT NULL,
    PRIMARY KEY (artifact_id)
);
CREATE TABLE IF NOT EXISTS maintenance_proposals (
    artifact_id INTEGER NOT NULL REFERENCES maintenance(artifact_id) ON DELETE CASCADE,
    id TEXT NOT NULL UNIQUE,
    base_version INTEGER NOT NULL,
    visibility TEXT NOT NULL,
    team_id INTEGER,
    source BLOB NOT NULL,
    summary TEXT NOT NULL,
    checks TEXT NOT NULL,
    submitted_at REAL NOT NULL,
    PRIMARY KEY (artifact_id)
);
CREATE TABLE IF NOT EXISTS version_verifications (
    artifact_id INTEGER NOT NULL,
    n INTEGER NOT NULL,
    revision TEXT NOT NULL,
    verified_at REAL NOT NULL,
    PRIMARY KEY (artifact_id, n),
    FOREIGN KEY (artifact_id, n) REFERENCES versions(artifact_id, n) ON DELETE CASCADE
);
${RUN_SCHEMA}
${SKILL_SCHEMA}

CREATE TABLE IF NOT EXISTS views (
    artifact_id INTEGER NOT NULL REFERENCES artifacts(id) ON DELETE CASCADE,
    n INTEGER NOT NULL,             -- version shown
    at REAL NOT NULL,
    visitor TEXT NOT NULL,          -- daily-salted hash, see BOT_UA_RE in config.js
    via TEXT NOT NULL               -- 'url' (/<slug>) or 'share' (/v/<id>)
);
CREATE INDEX IF NOT EXISTS views_by_artifact ON views (artifact_id, at);
-- One row per /api request, for the usage stats admins see (0.7.0). Never a query string,
-- request body or token: the route's pattern, who called and how it went.
CREATE TABLE IF NOT EXISTS api_calls (
    id INTEGER PRIMARY KEY,
    at REAL NOT NULL,
    client TEXT NOT NULL,           -- mcp, cli, browser or http (see CLIENT_KINDS)
    name TEXT NOT NULL DEFAULT '',  -- the MCP tool or CLI command, when the client said
    method TEXT NOT NULL,
    route TEXT NOT NULL,            -- e.g. /api/artifacts/<slug>
    status INTEGER NOT NULL,
    user_id INTEGER REFERENCES users(id) ON DELETE SET NULL
);
CREATE INDEX IF NOT EXISTS api_calls_by_time ON api_calls (at);
CREATE INDEX IF NOT EXISTS api_calls_by_user ON api_calls (user_id, at);
-- The same, totalled per day, once the detailed rows pass API_CALL_RETENTION_DAYS. Kept for good.
CREATE TABLE IF NOT EXISTS api_calls_daily (
    day TEXT NOT NULL,              -- YYYY-MM-DD, the server's local day
    client TEXT NOT NULL,
    name TEXT NOT NULL,
    method TEXT NOT NULL,
    route TEXT NOT NULL,
    calls INTEGER NOT NULL,
    errors INTEGER NOT NULL,        -- 4xx and 5xx
    server_errors INTEGER NOT NULL, -- 5xx
    PRIMARY KEY (day, client, name, method, route)
);
-- Each signed-in user's share of those totals, by kind of client and MCP tool or CLI command
-- (no routes), so the People stats reach back past the detailed rows. Filled only while the
-- deployment tracks people (\`config track-people on\`, 0.18.0); earlier rows had no user kept.
CREATE TABLE IF NOT EXISTS api_calls_user_daily (
    day TEXT NOT NULL,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    client TEXT NOT NULL,
    name TEXT NOT NULL,
    calls INTEGER NOT NULL,
    errors INTEGER NOT NULL,
    PRIMARY KEY (day, user_id, client, name)
);
-- What was searched for and how often, per day, and how often it found nothing: what people
-- look for here and don't find. Filled only while the deployment keeps it (\`config
-- track-searches on\`). No user, address or time of day, and deleted after
-- API_CALL_RETENTION_DAYS. (api_calls, above, still never holds a query.)
CREATE TABLE IF NOT EXISTS search_queries_daily (
    day TEXT NOT NULL,              -- YYYY-MM-DD, the server's local day
    query TEXT NOT NULL,            -- lowercase, single spaces (loggedQuery in search-log.js)
    searches INTEGER NOT NULL,
    empty INTEGER NOT NULL,         -- of those, the ones that found no page
    PRIMARY KEY (day, query)
);
CREATE TABLE IF NOT EXISTS comments (
    id INTEGER PRIMARY KEY,
    artifact_id INTEGER NOT NULL REFERENCES artifacts(id) ON DELETE CASCADE,
    n INTEGER NOT NULL,             -- the version commented on
    parent_id INTEGER REFERENCES comments(id) ON DELETE CASCADE,  -- set on replies
    author_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    body TEXT NOT NULL,
    created_at REAL NOT NULL,
    resolved_at REAL                -- top-level comments only
);
CREATE INDEX IF NOT EXISTS comments_by_artifact ON comments (artifact_id, n);
CREATE INDEX IF NOT EXISTS comments_by_parent ON comments (parent_id, id);
-- What a page keeps of what its readers do (0.22.0). scope 'shared': one value everyone reads
-- and writes, reader ''. 'mine': one per reader, read only by them. 'each': one per reader,
-- read by everyone (votes, sign-ups). reader: 'u<user id>', or 'a<id>' for a browser not signed in.
-- It belongs to the page, not to a version; rev counts its changes, for compare-and-set.
CREATE TABLE IF NOT EXISTS page_data (
    artifact_id INTEGER NOT NULL REFERENCES artifacts(id) ON DELETE CASCADE,
    scope TEXT NOT NULL,
    reader TEXT NOT NULL,
    key TEXT NOT NULL,
    value TEXT NOT NULL,            -- JSON
    rev INTEGER NOT NULL,
    author_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
    updated_at REAL NOT NULL,
    PRIMARY KEY (artifact_id, scope, reader, key)
);
CREATE TABLE IF NOT EXISTS room_tickets (
    nonce TEXT PRIMARY KEY,
    expires_at REAL NOT NULL
);
-- A signed-in person's own history: the pages they opened last, read by them alone (0.28.0).
CREATE TABLE IF NOT EXISTS recent_views (
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    artifact_id INTEGER NOT NULL REFERENCES artifacts(id) ON DELETE CASCADE,
    at REAL NOT NULL,
    PRIMARY KEY (user_id, artifact_id)
);
CREATE INDEX IF NOT EXISTS recent_views_by_time ON recent_views (user_id, at);
-- The pages a person pinned for themself: theirs alone to see, unlike a featured page (artifacts.pinned_at).
CREATE TABLE IF NOT EXISTS user_pins (
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    artifact_id INTEGER NOT NULL REFERENCES artifacts(id) ON DELETE CASCADE,
    at REAL NOT NULL,
    PRIMARY KEY (user_id, artifact_id)
);
-- The pages people gave a heart: one each a page, and everyone who may read the page sees how many.
CREATE TABLE IF NOT EXISTS hearts (
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    artifact_id INTEGER NOT NULL REFERENCES artifacts(id) ON DELETE CASCADE,
    at REAL NOT NULL,
    PRIMARY KEY (user_id, artifact_id)
);
CREATE INDEX IF NOT EXISTS hearts_by_page ON hearts (artifact_id);
-- Limited links: a page's owner hands out /v/<token> links beside the page's own share link,
-- each of which stops working at a time, after so many views, or when it is revoked, and may
-- ask for a password (stored as salt:hash) or stay on one version.
CREATE TABLE IF NOT EXISTS share_links (
    id INTEGER PRIMARY KEY,
    artifact_id INTEGER NOT NULL REFERENCES artifacts(id) ON DELETE CASCADE,
    token TEXT NOT NULL UNIQUE,
    created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
    created_at REAL NOT NULL,
    expires_at REAL,
    max_views INTEGER,
    views INTEGER NOT NULL DEFAULT 0,
    password TEXT,
    n INTEGER,
    note TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS share_links_by_page ON share_links (artifact_id);
-- How a version was made, as whoever published it said: the prompt, the model, the tool, the
-- skills it used, and a trace page of the whole session. Shown to whoever may read the page; nothing checks it.
CREATE TABLE IF NOT EXISTS version_made (
    artifact_id INTEGER NOT NULL REFERENCES artifacts(id) ON DELETE CASCADE,
    n INTEGER NOT NULL,
    prompt TEXT NOT NULL DEFAULT '',
    model TEXT NOT NULL DEFAULT '',
    tool TEXT NOT NULL DEFAULT '',
    skills TEXT NOT NULL DEFAULT '', -- names, comma-separated
    trace TEXT NOT NULL DEFAULT '',
    PRIMARY KEY (artifact_id, n)
);
-- A Markdown note being edited live (src/live-notes.js): its Yjs document, the version it
-- started from, and whether it differs from that version. Kept so a restart or a hibernating
-- Durable Object loses nothing typed; a version is still made only by saving.
CREATE TABLE IF NOT EXISTS live_drafts (
    artifact_id INTEGER PRIMARY KEY REFERENCES artifacts(id) ON DELETE CASCADE,
    state BLOB NOT NULL,            -- Y.encodeStateAsUpdate; a document's is JSON (src/live-pages.js)
    gen TEXT NOT NULL,              -- which document this is: a browser holding another starts over
    base_version INTEGER NOT NULL,
    unsaved INTEGER NOT NULL DEFAULT 0,
    updated_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
    updated_at REAL NOT NULL
);
CREATE TABLE IF NOT EXISTS tags (
    artifact_id INTEGER NOT NULL REFERENCES artifacts(id) ON DELETE CASCADE,
    tag TEXT NOT NULL,
    PRIMARY KEY (artifact_id, tag)
);
CREATE INDEX IF NOT EXISTS tags_by_tag ON tags (tag);
CREATE TABLE IF NOT EXISTS aliases (             -- other names a note answers to (frontmatter aliases)
    artifact_id INTEGER NOT NULL REFERENCES artifacts(id) ON DELETE CASCADE,
    alias TEXT NOT NULL COLLATE NOCASE,
    PRIMARY KEY (artifact_id, alias)
);
CREATE INDEX IF NOT EXISTS aliases_by_alias ON aliases (alias);
CREATE TABLE IF NOT EXISTS assets (              -- images and PDFs that notes embed, by file name
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL UNIQUE COLLATE NOCASE,
    mime TEXT NOT NULL,
    data BLOB NOT NULL,
    sha256 TEXT NOT NULL,
    size INTEGER NOT NULL,
    owner_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    updated_at REAL NOT NULL
);
CREATE INDEX IF NOT EXISTS artifacts_by_slug_nocase ON artifacts (slug COLLATE NOCASE);
CREATE TABLE IF NOT EXISTS links (               -- what each page's latest version links to
    from_id INTEGER NOT NULL REFERENCES artifacts(id) ON DELETE CASCADE,
    to_slug TEXT NOT NULL,                       -- as written: a page's name, or a wikilink's folder path ("plugins/Backlinks")
    PRIMARY KEY (from_id, to_slug)
);
-- What each link may mean, worked out when pages change rather than when they're read:
-- every page it may mean, best first (see Store.candidates). Each viewer's link goes to the
-- best of these they can see, so trashing a page or making it private needs no update.
CREATE TABLE IF NOT EXISTS link_targets (
    from_id INTEGER NOT NULL REFERENCES artifacts(id) ON DELETE CASCADE,
    to_slug TEXT NOT NULL,                       -- the link, as in links
    target_id INTEGER NOT NULL REFERENCES artifacts(id) ON DELETE CASCADE,
    rank INTEGER NOT NULL,                       -- 0: the best match
    PRIMARY KEY (from_id, to_slug, target_id)
);
CREATE INDEX IF NOT EXISTS link_targets_by_target ON link_targets (target_id);
-- The names each page's links may mean, lowercase: how a new page, or one whose names
-- change, finds the links to work out again.
CREATE TABLE IF NOT EXISTS link_names (
    from_id INTEGER NOT NULL REFERENCES artifacts(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    PRIMARY KEY (from_id, name)
);
CREATE INDEX IF NOT EXISTS link_names_by_name ON link_names (name);
-- The images and PDFs each page's latest version mentions, by name. Authorization
-- is tracked separately in asset_grants; a reference alone is not a sharing grant.
CREATE TABLE IF NOT EXISTS asset_refs (
    artifact_id INTEGER NOT NULL REFERENCES artifacts(id) ON DELETE CASCADE,
    name TEXT NOT NULL COLLATE NOCASE,
    PRIMARY KEY (artifact_id, name)
);
CREATE INDEX IF NOT EXISTS asset_refs_by_name ON asset_refs (name);
-- References the owner authorized, including readable historical versions. An editor's
-- mere mention of a private (or not-yet-uploaded) filename is not a sharing grant.
CREATE TABLE IF NOT EXISTS asset_grants (
    artifact_id INTEGER NOT NULL REFERENCES artifacts(id) ON DELETE CASCADE,
    name TEXT NOT NULL COLLATE NOCASE,
    PRIMARY KEY (artifact_id, name)
);
CREATE INDEX IF NOT EXISTS asset_grants_by_name ON asset_grants (name);
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS teams (               -- groups of users a page can belong to (artifacts.team_id)
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL UNIQUE,
    created_at REAL NOT NULL
);
CREATE TABLE IF NOT EXISTS folder_teams (        -- a folder that is a team's: its members alone make pages there
    path TEXT PRIMARY KEY COLLATE NOCASE,        -- "docs/runbooks", no slash at either end; folders inside follow it
    team_id INTEGER NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
    team_only INTEGER NOT NULL DEFAULT 0,        -- pages made there start as their team's alone
    created_at REAL NOT NULL
);
CREATE TABLE IF NOT EXISTS team_members (
    team_id INTEGER NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    role TEXT NOT NULL DEFAULT 'member',         -- 'member', or 'maintainer': also adds and removes members
    added_at REAL NOT NULL,
    PRIMARY KEY (team_id, user_id)
);
-- What others did that concerns a person: theirs alone to read (src/notifications.js, 0.40.0).
-- Goes with the page, comment or team it is about. actor_id NULL: an agent, or a deleted account.
CREATE TABLE IF NOT EXISTS notifications (
    id INTEGER PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    type TEXT NOT NULL,
    actor_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
    artifact_id INTEGER REFERENCES artifacts(id) ON DELETE CASCADE,
    n INTEGER,                      -- the version published or commented on
    comment_id INTEGER REFERENCES comments(id) ON DELETE CASCADE,
    team_id INTEGER REFERENCES teams(id) ON DELETE CASCADE,
    role TEXT,                      -- given with an invitation or a team
    at REAL NOT NULL,
    read_at REAL                    -- NULL: unread
);
CREATE INDEX IF NOT EXISTS notifications_by_user ON notifications (user_id, id);
CREATE INDEX IF NOT EXISTS notifications_by_page ON notifications (artifact_id);
CREATE INDEX IF NOT EXISTS notifications_by_comment ON notifications (comment_id);
CREATE TABLE IF NOT EXISTS sessions (
    id_hash TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    expires_at REAL NOT NULL
);
CREATE TABLE IF NOT EXISTS github_claims (
    code_hash TEXT PRIMARY KEY,
    login TEXT NOT NULL,
    limited INTEGER NOT NULL DEFAULT 0,
    state_hash TEXT,
    expires_at REAL NOT NULL
);
CREATE TABLE IF NOT EXISTS token_claims (
    code_hash TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    expires_at REAL NOT NULL
);
`;
// The search index has its own version: when its columns change, it is rebuilt
// from each page's latest version on startup (see ensureSearchIndex).
const SEARCH_INDEX_VERSION = '3'; // 3: prefix indexes; script text, aliases and tags; 2: title, name, body (0.4.0); 1: title, body
// So do the links (see ensureLinks): 1, each link kept as written, with the pages it may mean
// worked out on every change (link_targets), Markdown links read from where a note lives,
// and the images and PDFs each page shows (asset_refs); 3 (0.10.1), a folder's name means
// its index note, and a "/pages/" link to something no page could be called isn't kept.
const STARTUP_BATCH = 20; // pages read at a time by the passes that read them all
const LINKS_VERSION = '4'; // 4: a link from the top of a note's folder, and a concept's path fields
// Columns added after the first release, per table: [name, definition, backfill SQL].
// Applied on startup if missing, so older databases upgrade in place.
const ADDED_COLUMNS = {
  users: [
    ['maintenance_hash', 'TEXT'], // optional, restricted to discovery, instructions and proposals
    // A token that can only make claim links (POST /api/users/NAME/claim), for a CI workflow:
    // less than an admin's, and it can't reach admins or other such users (0.14.0).
    ['claims_only', 'INTEGER NOT NULL DEFAULT 0'],
    // The GitHub account a user signed in with to claim a token (its numeric id, which
    // never changes): one account per GitHub account, however its login or email changes.
    ['github_id', 'INTEGER'],
    // Single sign-on (0.16.0): who the user is at the OIDC provider (its issuer and the
    // person's subject there, which never changes), their email as it says, and when they
    // last signed in through it (an SSO user's API token stops working after a long gap).
    ['oidc_issuer', 'TEXT'],
    ['oidc_sub', 'TEXT'],
    ['email', 'TEXT'],
    ['last_sso_at', 'REAL'],
  ],
  artifacts: [
    // A kind belongs to the page, so a move, restore or source-only edit cannot
    // orphan its runs. Don't reclassify anyone's existing notes during upgrade.
    ['kind', "TEXT NOT NULL DEFAULT 'html'",
      "UPDATE artifacts SET kind = CASE WHEN lower(slug) LIKE '%.ipynb' THEN 'notebook' WHEN lower(slug) LIKE '%.md' OR lower(slug) LIKE '%.markdown' THEN 'markdown' ELSE 'html' END"],
    ['description', "TEXT NOT NULL DEFAULT ''"], // from <meta name="description">, for the gallery
    ['category', "TEXT NOT NULL DEFAULT ''"], //    from <meta name="category">
    // The team a page belongs to: its members add versions, and are who reads it when its
    // visibility is 'team'. NULL: no team's.
    ['team_id', 'INTEGER REFERENCES teams(id) ON DELETE SET NULL'],
    ['pinned_at', 'REAL'], // set when pinned to the home page's Featured section (0.5.0)
    ['source', "TEXT NOT NULL DEFAULT ''"], // the folder a page was synced from, so `sync --prune` only touches its own (0.6.0)
    // A note's bare file name, lowercase ("backlinks" for plugins/Backlinks.md), so [[Backlinks]]
    // finds it however deep it lives (0.6.0). Existing pages: their name minus the extension.
    // Where a synced note lives in its folder ("features/backlinks.md"), for the explorer
    // and breadcrumbs (0.6.0). Empty for pages uploaded directly.
    ['path', "TEXT NOT NULL DEFAULT ''"],
    // 1 while the page's latest version is a type page: a user's own page type (see types.js).
    ['is_type', 'INTEGER NOT NULL DEFAULT 0'],
    // Open Knowledge Format: the `type` a note's frontmatter names ('' for a page that isn't a
    // concept), and what the page is to the bundle it was synced with ('concept', 'index',
    // 'log' or 'file'; '' for a page that wasn't synced as part of one). See src/okf.js.
    ['concept_type', "TEXT NOT NULL DEFAULT ''"],
    ['okf', "TEXT NOT NULL DEFAULT ''"],
    // New page-data keys must start beyond every deleted revision, even after clearing a scope.
    ['data_rev_floor', 'INTEGER NOT NULL DEFAULT 0'],
    ['shared_initialized', 'INTEGER NOT NULL DEFAULT 0',
      "UPDATE artifacts SET shared_initialized = 1 WHERE id IN (SELECT artifact_id FROM page_data WHERE scope = 'shared')"],
    ['name_key', "TEXT NOT NULL DEFAULT ''",
      "UPDATE artifacts SET name_key = lower(CASE WHEN slug LIKE '%.markdown' THEN substr(slug, 1, length(slug) - 9) WHEN slug LIKE '%.html' THEN substr(slug, 1, length(slug) - 5) WHEN slug LIKE '%.htm' OR slug LIKE '%.md' THEN substr(slug, 1, length(slug) - (CASE WHEN slug LIKE '%.htm' THEN 4 ELSE 3 END)) ELSE slug END)"],
  ],
  comments: [
    // Where on the page a top-level comment points: JSON {quote, prefix, suffix}, the text its
    // reader selected with a little of what stood on either side. NULL: the page as a whole.
    ['anchor', 'TEXT'],
  ],
  versions: [
    ['source_index', 'TEXT'], // sparse UTF-16 to UTF-8 offsets for large entries
    ['type_artifact_id', 'INTEGER REFERENCES artifacts(id) ON DELETE SET NULL'],
    ['type_version', 'INTEGER'], // retained after a type is purged to distinguish a broken pin from an unpinned upload
    ['base_path', "TEXT NOT NULL DEFAULT ''", "UPDATE versions SET base_path = (SELECT CASE WHEN path != '' AND (slug LIKE '%.md' OR slug LIKE '%.markdown' OR slug LIKE '%.ipynb') THEN path ELSE slug END FROM artifacts WHERE id = artifact_id)"],
    // Who uploaded each version (0.3.0, for open editing). Versions from before then
    // could only have come from the page's owner, so they're credited to them.
    // NULL afterwards means the uploader's account was deleted.
    ['author_id', 'INTEGER REFERENCES users(id) ON DELETE SET NULL',
      'UPDATE versions SET author_id = (SELECT owner_id FROM artifacts WHERE artifacts.id = versions.artifact_id)'],
  ],
  views: [
    // Who viewed, when they were signed in and the deployment tracks people (0.18.0); NULL for
    // everyone else, as for every view before. Kept as long as the view is.
    ['viewer_id', 'INTEGER REFERENCES users(id) ON DELETE SET NULL'],
  ],
};
// Indexes on columns that ADDED_COLUMNS may have just added.
const ADDED_INDEXES = [
  'CREATE UNIQUE INDEX IF NOT EXISTS users_by_maintenance_hash ON users (maintenance_hash)',
  'CREATE UNIQUE INDEX IF NOT EXISTS users_by_github_id ON users (github_id)',
  'CREATE UNIQUE INDEX IF NOT EXISTS users_by_oidc ON users (oidc_issuer, oidc_sub)',
  'CREATE INDEX IF NOT EXISTS artifacts_by_name_key ON artifacts (name_key)',
  'CREATE INDEX IF NOT EXISTS artifacts_by_recent ON artifacts ((pinned_at IS NULL), pinned_at, updated_at DESC, id DESC)',
  // Report on versions without reading the documents stored alongside them.
  'CREATE INDEX IF NOT EXISTS versions_by_activity ON versions (created_at, author_id, artifact_id, n, size)',
  // Match the inventory order so OFFSET pages don't each sort the whole vault.
  // Index a bounded prefix (source paths can exceed PostgreSQL's index key limit).
  'CREATE INDEX IF NOT EXISTS artifacts_by_source ON artifacts (owner_id, state, substr(source, 1, 256), (pinned_at IS NULL), pinned_at, updated_at DESC, id DESC)',
  // Backlink names are compared as the database compares names (see linkersOf).
  'CREATE INDEX IF NOT EXISTS link_names_by_name_nocase ON link_names (name COLLATE NOCASE)',
  // Only signed-in activity needs this lookup. Include the page so the
  // People report can count distinct pages without reading the table.
  // Existing databases can keep the old two-column index on startup.
  'CREATE INDEX IF NOT EXISTS views_by_viewer ON views (viewer_id, at, artifact_id) WHERE viewer_id IS NOT NULL',
  'CREATE INDEX IF NOT EXISTS team_members_by_user ON team_members (user_id)',
  'CREATE INDEX IF NOT EXISTS artifacts_by_team ON artifacts (team_id)',
];
/**
 * A loose key for two names that may be the same page name: lowercase, with accents,
 * composed or decomposed forms and compatibility forms (ﬁ, full-width letters) set aside.
 * Wider than the database's own NOCASE (SQLite's folds ASCII case; PostgreSQL's ICU
 * collation Unicode case and forms), so a filter by it never misses what the database
 * would count as the same name; it may let a few more through.
 */
const nameKey = (n) => n.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase();

const now = () => Date.now() / 1000;
const sha256 = (s) => createHash('sha256').update(s).digest('hex');
export const hashToken = sha256;
const localDay = (t) => new Date(t * 1000).toLocaleDateString('en-CA'); // YYYY-MM-DD, server's timezone
// Shift a local calendar label, using date-only UTC arithmetic so DST cannot change the result.
const shiftDay = (day, offset) => {
  const d = new Date(day);
  d.setUTCDate(d.getUTCDate() + offset);
  return d.toISOString().slice(0, 10);
};

/** One cohort per complete calendar period, oldest first. Bound both dimensions
 * even for all time, while keeping enough columns to see day 30 from day zero. */
function cohortGrid(unit, since, today) {
  const startOf = (day) => {
    if (unit === 'month') return day.slice(0, 8) + '01';
    if (unit === 'week') return shiftDay(day, -((new Date(day).getUTCDay() + 6) % 7)); // Monday
    return day;
  };
  const rows = [];
  let next = startOf(today);
  while (rows.length < 31 && next > since) {
    const end = shiftDay(next, -1);
    const start = startOf(end);
    if (start < since) break;
    rows.unshift({ start, end, users: 0, retained: [] });
    next = start;
  }
  const index = new Map();
  rows.forEach(({ start, end }, i) => {
    for (let day = start; day <= end; day = shiftDay(day, 1)) index.set(day, i);
  });
  return {
    add(first, active) {
      const i = index.get(first);
      if (i == null) return; // established users never re-enter as new users
      const row = rows[i];
      if (!row.users) row.retained = Array(rows.length - i).fill(0);
      row.users++;
      // Count this account once in each period, even across several days and clients.
      const seen = new Set();
      for (const day of active) {
        const j = index.get(day);
        if (j != null) seen.add(j);
      }
      for (const j of seen) row.retained[j - i]++;
    },
    // Keep quiet periods between cohorts so offsets still refer to calendar time.
    result() {
      const first = rows.findIndex((r) => r.users);
      return first < 0 ? [] : rows.slice(first);
    },
  };
}

/** The usage stats' window: the last `days` local days from midnight on the first (`since`, and `sinceDay` for daily totals), or everything. */
const usageWindow = (days, today = new Date()) => {
  if (days == null) return { since: 0, sinceDay: '' };
  const sinceDay = shiftDay(today.toLocaleDateString('en-CA'), 1 - days);
  return { sinceDay, since: new Date(`${sinceDay}T00:00`).getTime() / 1000 };
};
/** Local midnight `back` days before today. Counted on the calendar (setDate), so a DST change can't skip a day or repeat one. */
const dayStart = (back) => { const d = new Date(); d.setHours(0, 0, 0, 0); d.setDate(d.getDate() - back); return d; };
// The cookie is newest first. Keep the first occurrence and bound the SQL list.
function recentIds(views) {
  const at = new Map();
  for (const v of views) {
    if (Number.isSafeInteger(v.id) && v.id > 0 && !at.has(v.id)) at.set(v.id, v.at);
    if (at.size >= RECENT_KEPT) break;
  }
  return { at, ids: [...at.keys()] };
}
// At most two bindings per period and seven more for the retention query. Keep
// the complete statement below the Durable Object limit of 100.
const CALENDAR_PERIODS = 45;

// For rows on or after start, find the local day or Monday with a binary
// search over local midnights. A 23- or 25-hour day still has one label.
// Bind the cutoffs so prepared statements work across days.
function calendarGroup(field, start, count, { step = 1, positions = false } = {}) {
  const date = `date(${field}, 'unixepoch', 'localtime')`;
  if (!Number.isInteger(count) || count < 1 || count > CALENDAR_PERIODS) return [date, [], []];
  const at = i => new Date(start.getFullYear(), start.getMonth(), start.getDate() + i * step);
  const params = [], labels = [];
  function pick(lo, hi) {
    if (lo === count) return date; // future dates beyond the chart
    if (lo === hi) {
      const label = at(lo).toLocaleDateString('en-CA');
      if (positions) {
        labels[lo] = label;
        return String(lo);
      }
      params.push(label);
      return 'CAST(? AS TEXT)';
    }
    const mid = Math.ceil((lo + hi) / 2);
    params.push(at(mid).getTime() / 1000);
    return `CASE WHEN ${field} < ? THEN ${pick(lo, mid - 1)} ELSE ${pick(mid, hi)} END`;
  }
  return [pick(0, count), params, labels];
}

const VIEWS = '(SELECT COUNT(*) FROM views v WHERE v.artifact_id = a.id) AS views';
const TAGS = "(SELECT group_concat(t.tag, ',') FROM tags t WHERE t.artifact_id = a.id) AS tags_csv";
const RELINK_BATCH = 90; // pending source IDs per reader, below the Worker binding limit
const MAX_VIEW_COUNTS = 20000;
const PREVIEW_CHARS = 420; // how much of a page a hover preview shows
const TEAM = '(SELECT tm.name FROM teams tm WHERE tm.id = a.team_id) AS team';
const HEARTS = '(SELECT COUNT(*) FROM hearts h WHERE h.artifact_id = a.id) AS hearts';
const BUNDLED = "EXISTS (SELECT 1 FROM bundle_files bf WHERE bf.artifact_id = a.id AND bf.n = a.latest_version AND bf.path = 'index.html') AS bundled";
const pageColumns = (views = VIEWS, hearts = HEARTS) =>
  `a.*, u.name AS owner, ${TEAM}, ${views}, ${hearts}, ${TAGS}, ${BUNDLED}`;
const PAGE_COLS = pageColumns();
const selectPages = (hint = '', cols = PAGE_COLS) => `SELECT ${cols} FROM artifacts a${hint} JOIN users u ON u.id = a.owner_id`;
const SELECT = selectPages();
const CANDIDATE = 'SELECT a.id, a.slug, a.owner_id, a.state, a.visibility, a.team_id FROM artifacts a'; // what choosing among candidates needs
const NO_TEAMS = new Set();
// Featured (pinned) pages first, in the order they were pinned; then the chosen sort.
const PINNED_FIRST = 'a.pinned_at IS NULL, a.pinned_at';
// Bound the SQLite index key even for very long document titles. Prefixes
// preserve binary order. Always compare full titles and ids within a tie.
const titlePrefix = column => `substr(lower(${column}), 1, 24)`;
const SORT_ORDER = {
  updated: 'a.updated_at DESC, a.id DESC',
  created: 'a.created_at DESC, a.id DESC',
  views: 'views DESC, a.updated_at DESC, a.id DESC', // `views` is the count selected with each page (VIEWS)
  hearts: 'hearts DESC, a.updated_at DESC, a.id DESC', // counted with each page too (HEARTS)
  title: 'lower(a.title), a.id',
};

function listQuery(backend, where, filters, sort, pinnedFirst) {
  const { owner, scope, team, source, category, conceptType, kind, folder, state } = filters;
  // Keep recent and title orders indexable. Equivalent NULLS LAST keeps
  // SQLite from scanning either index just for the pins on other sorts.
  const byTitle = sort === 'title' && backend !== 'postgres';
  const pins = !sort || sort === 'updated' || byTitle ? PINNED_FIRST : 'a.pinned_at ASC NULLS LAST';
  const order = (pinnedFirst ? `${pins}, ` : '')
    + (byTitle ? titlePrefix('a.title') + ', ' : '') + SORT_ORDER[sort || 'updated'];
  const page = `WHERE ${where} ORDER BY ${order} LIMIT ? OFFSET ?`;

  // PostgreSQL can sort just IDs and the requested measure. Fetch wide
  // rows and owner names only for this page. An owner filter needs the
  // user join before pagination. Reapply the order after the join.
  if (backend === 'postgres' && !owner && ['views', 'hearts', 'title', 'created'].includes(sort)) {
    const measure = sort === 'views' ? `, ${VIEWS}` : sort === 'hearts' ? `, ${HEARTS}` : '';
    const cols = pageColumns(sort === 'views' ? 'hits.views' : VIEWS, sort === 'hearts' ? 'hits.hearts' : HEARTS);
    return `${selectPages('', cols)} JOIN (SELECT a.id${measure} FROM artifacts a ${page}) hits ON hits.id = a.id ORDER BY ${order}`;
  }

  // An unfiltered popularity sort needs every visible row. Scanning a
  // secondary index just to look up each row adds a random read per page.
  const scan = backend !== 'postgres' && (sort === 'views' || sort === 'hearts')
    && !scope && !owner && !team && !source && !category && !conceptType && !kind && folder == null && state === ACTIVE;
  return `${scan ? selectPages(' NOT INDEXED') : SELECT} ${page}`;
}

function validateSort(sort, q) {
  if (sort && !Object.hasOwn(SORT_ORDER, sort) && !(q && sort === SEARCH_SORT)) {
    throw new ApiError(400, `sort must be one of ${[...Object.keys(SORTS), ...(q ? [SEARCH_SORT] : [])].join(', ')}`);
  }
}

/** "Trip Plans" → "trip-plans", and Quartz's nested "plugin/emitter" → "plugin-emitter"; null if it can't be a tag. */
export function normalizeTag(t) {
  const s = String(t ?? '').trim().toLowerCase().replace(/^#/, '').replace(/[\s_/]+/g, '-').replace(/[^a-z0-9-]/g, '').replace(/-+/g, '-').replace(/^-|-$/g, '');
  return TAG_RE.test(s) ? s : null;
}
const ASSET_META = 'id, name, mime, sha256, size, owner_id, updated_at'; // an asset's columns but its file
const assetGrant = (visible, name, owner, via = '?') => `SELECT 1 AS ok FROM asset_grants r JOIN artifacts a ON a.id = r.artifact_id
  WHERE r.name = ${name} AND a.owner_id = ${owner}
  AND ((${visible}) OR (a.state = 'active' AND (a.share_id = ${via} OR a.id = ?))) LIMIT 1`;
const assetInfo = (a) => ({ name: a.name, mime: a.mime, size: a.size, sha256: a.sha256, url: `/assets/${encodeURIComponent(a.name)}`, updated_at: a.updated_at });
const COMMENT_SELECT = 'SELECT c.id, c.n AS version, c.parent_id AS parent, c.author_id, u.name AS author, c.body,'
  + ' c.created_at, c.resolved_at, c.anchor FROM comments c JOIN users u ON u.id = c.author_id';
const sameText = (a, b) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));
/** A limited link's password as stored: salt:hash (PBKDF2, SHA-256). */
function hashLinkPassword(password, salt = randomBytes(12).toString('base64url')) {
  return `${salt}:${pbkdf2Sync(password, salt, 100_000, 32, 'sha256').toString('base64url')}`;
}
const checkLinkPassword = (password, stored) => sameText(hashLinkPassword(password, stored.split(':')[0]), stored);
/** A limited link as its owner sees it. The password is never shown again: only that there is one. */
const shareLinkInfo = (l) => ({
  id: l.id, url: `/v/${l.token}`, created_at: l.created_at, expires_at: l.expires_at ?? null, max_views: l.max_views ?? null, views: l.views,
  has_password: !!l.password, version: l.n ?? null, note: l.note,
  active: !(l.expires_at != null && l.expires_at <= now()) && !(l.max_views != null && l.views >= l.max_views),
});
// Match "Copy open feedback" in public/comments.js. A pasted share link
// shouldn't turn an exported discussion into a grant to read another page.
const feedbackText = (text) => text.replace(/\/v\/[\w-]{16,}(?![\w-])/g, '[share link omitted]');
// The existing JSON anchor can refer to words, a claim, or both. Keep claim
// IDs separate on the wire so quote-only clients never try to mark a missing quote.
function commentTarget(raw, feedback = false) {
  if (!raw) return {};
  const { claim, ...anchor } = JSON.parse(raw, feedback ? (_, v) => typeof v === 'string' ? feedbackText(v) : v : undefined);
  return { ...(claim ? { claim } : {}), ...(anchor.quote ? { anchor } : {}) };
}
function commentSummary(raw) {
  const { anchor, ...target } = commentTarget(raw);
  return anchor ? { ...target, quote: anchor.quote } : target;
}
const commentForViewer = ({ author_id, anchor, ...c }, viewerId, access) => ({
  ...c, author: displayName(c.author, viewerId), can_change: access.changeComment(author_id),
  ...commentTarget(anchor),
});
/**
 * A comment's anchor as it is stored: the quoted text and up to COMMENT_ANCHOR_CONTEXT
 * characters from either side of it, which tell one occurrence from another. Whitespace is
 * kept as sent: the browser finds the quote again in the page's text as the reader saw it.
 */
function commentAnchor(anchor, claim) {
  if (claim != null && (typeof claim !== 'string' || !/^[a-zA-Z0-9][\w.-]{0,95}$/.test(claim))) throw new ApiError(400, 'invalid claim ID');
  if (anchor == null) return claim ? JSON.stringify({ claim }) : null;
  const quote = typeof anchor === 'string' ? anchor : anchor?.quote;
  if (typeof quote !== 'string' || !quote.trim() || quote.length > COMMENT_QUOTE_MAX) throw new ApiError(400, `a comment's quote must be 1-${COMMENT_QUOTE_MAX} characters of the page's text`);
  const side = (v, name) => {
    if (v == null) return '';
    if (typeof v !== 'string' || v.length > COMMENT_ANCHOR_CONTEXT) throw new ApiError(400, `anchor.${name} must be at most ${COMMENT_ANCHOR_CONTEXT} characters`);
    return v;
  };
  return JSON.stringify({ ...(claim ? { claim } : {}), quote, prefix: side(anchor.prefix, 'prefix'), suffix: side(anchor.suffix, 'suffix') });
}


/** Would page `a` have readers it shouldn't, were it given this visibility and team: a narrower visibility, or another team's alone? */
const fewerReaders = (a, visibility, teamId) => VISIBILITIES.indexOf(visibility) > VISIBILITIES.indexOf(a.visibility)
  || (visibility === 'team' && a.visibility === 'team' && a.team_id !== teamId);

/**
 * The search index on SQLite: FTS5 over each page's title, name and body, with a vocabulary
 * table for typo matching. A database object may bring its own with the same methods
 * (PostgreSQL's is in postgres.js); Store calls only these for search.
 */
export const sqliteSearch = {
  version: SEARCH_INDEX_VERSION,
  exists: (s) => !!s.one("SELECT 1 AS x FROM sqlite_master WHERE name = 'artifacts_fts'"),
  create(s) {
    // prefix: also index each word's first 1, 2 and 3 letters, so the first keys typed
    // in a live search don't have to gather every word that starts with them.
    s.db.exec('DROP TABLE IF EXISTS artifacts_vocab; DROP TABLE IF EXISTS artifacts_fts;'
      + " CREATE VIRTUAL TABLE artifacts_fts USING fts5(title, name, body, prefix='1 2 3');"
      + " CREATE VIRTUAL TABLE artifacts_vocab USING fts5vocab(artifacts_fts, 'row');");
  },
  put(s, id, { title, name, body }, track) {
    const before = track && this.pageTerms(s, id);
    s.run('INSERT OR REPLACE INTO artifacts_fts (rowid, title, name, body) VALUES (?,?,?,?)', id, title, name, body);
    if (track) return { before, after: this.pageTerms(s, id) };
  },
  remove(s, id, track) {
    const before = track && this.pageTerms(s, id);
    s.run('DELETE FROM artifacts_fts WHERE rowid = ?', id);
    if (track) return { before, after: new Set() };
  },
  // On a Durable Object, keep the text and metadata in separate rows so
  // even a large description and its matching body fit the row limit.
  bodyColumn: (s) => s.db.transaction ? '' : ', (SELECT body FROM artifacts_fts WHERE rowid = a.id) AS search_body',
  /** Reuse statements across result pages. Durable Objects allow 100 bindings. */
  bodies(s, ids) {
    const texts = new Map();
    for (let i = 0; i < ids.length; i += 100) {
      const batch = ids.slice(i, i + 100);
      const sql = `SELECT rowid AS id, body FROM artifacts_fts WHERE rowid IN (${batch.map(() => '?').join(',')})`;
      for (const row of s.all(sql, ...batch)) texts.set(row.id, row.body);
    }
    return texts;
  },
  terms(s, counts) {
    // A Durable Object limits each row to 2 MB. Keep its result in rows.
    if (!s.db.transaction) {
      const { words } = s.one("SELECT group_concat(CASE WHEN doc = 1 THEN term ELSE term || ' ' || doc END, char(10)) AS words FROM artifacts_vocab");
      return unpackTerms(words, counts);
    }
    return s.all('SELECT term, doc FROM artifacts_vocab').map(({ term, doc }) => {
      counts?.push(doc);
      return term;
    });
  },
  retag(s, names) { s.updateById('artifacts_fts', 'rowid', 'name', names); },
  pageTerms(s, id) { return this.batchTerms(s, [id], true); },
  batchTerms(s, ids, single = false) {
    // fts5vocab has no index by document. Tokenize just this row with the
    // identical native tokenizer (JS accent folding differs from unicode61).
    // Only membership matters, so omit positions and column sizes. Durable
    // Objects forbid temp tables. There the empty scratch index lives in the
    // main database, filled and cleared inside the write transaction.
    const schema = s.db.transaction ? '' : 'temp.';
    s.db.exec(`CREATE VIRTUAL TABLE IF NOT EXISTS ${schema}search_page USING fts5(title, name, body, content='', detail=none, columnsize=0);`
      + ` CREATE VIRTUAL TABLE IF NOT EXISTS ${schema}search_words USING fts5vocab(search_page, 'row');`);
    s.run(`INSERT INTO search_page(rowid, title, name, body) SELECT rowid, title, name, body
      FROM artifacts_fts WHERE rowid IN (${ids.map(() => '?').join(',')})`, ...ids);
    let terms;
    if (single) {
      terms = new Set(s.db.transaction ? s.all('SELECT term FROM search_words').map((r) => r.term)
        : s.one('SELECT group_concat(term, char(10)) AS words FROM search_words').words?.split('\n'));
    } else {
      terms = new Map(s.all('SELECT term, doc FROM search_words').map(r => [r.term, r.doc]));
    }
    s.run("INSERT INTO search_page(search_page) VALUES ('delete-all')");
    return terms;
  },
  has: (s, term) => !!s.one('SELECT 1 FROM artifacts_vocab WHERE term = ? LIMIT 1', term),
  /**
   * Titles first, in any order: pages whose title holds the whole query ("ACC-18"), then
   * pages whose title has every word as typed (or a longer word it starts: "ACC 18",
   * "[ACC-18]"); within those and after them, the chosen order. Ranked, that's pages with
   * every word whole ("limit", not only "limitations") before pages with the words as typed
   * anywhere, before pages found only through a typo or another form of a word; then pages
   * where the words are close together; then bm25, with title and file-name hits weighted
   * above body hits.
   */
  search(s, { cols, where, args, words, any = false, q, ranked, order, limit, offset }) {
    const near = words.some((w) => w.also.length);
    const exact = ftsMatch(words, { exact: true, positive: true });
    const close = ftsNear(words);
    const inFts = 'a.id IN (SELECT rowid FROM artifacts_fts WHERE artifacts_fts MATCH ?) DESC';
    // With `any`, a page need only have one of the words: those with all of them still come first.
    const first = [ftsMatch(words, { whole: true, positive: true }), ...(near ? [exact] : []), ...(any ? [ftsMatch(words, { positive: true })] : []), ...(close ? [close] : [])];
    return s.all(`SELECT ${cols}, highlight(artifacts_fts, 0, char(1), char(2)) AS title_hits`
      + ' FROM artifacts_fts JOIN artifacts a ON a.id = artifacts_fts.rowid JOIN users u ON u.id = a.owner_id'
      + ` WHERE artifacts_fts MATCH ? AND ${where} ORDER BY instr(lower(a.title), lower(?)) > 0 DESC, ${inFts}, `
      + (ranked ? `${first.map(() => `${inFts}, `).join('')}bm25(artifacts_fts, ?, ?, ?), a.id` : order) + ' LIMIT ? OFFSET ?',
    ftsMatch(words, { any }), ...args, q.trim(), `title : (${exact})`,
    ...(ranked ? [...first, SEARCH_WEIGHTS.title, SEARCH_WEIGHTS.name, SEARCH_WEIGHTS.body] : []), limit, offset);
  },
  count: (s, { where, args, words, owner, any = false }) => s.one('SELECT COUNT(*) AS n FROM artifacts_fts JOIN artifacts a ON a.id = artifacts_fts.rowid'
    + (owner ? ' JOIN users u ON u.id = a.owner_id' : '')
    + ` WHERE artifacts_fts MATCH ? AND ${where}`, ftsMatch(words, { any }), ...args).n,
};

// Explicit fields keep share links and local sync paths out of agent listings.
export function projectPage(a, compact = false) {
  const { slug, title, latest_version, role, needs_review, bundled, visibility, team, snippet, excerpts } = a;
  const base = { slug, kind: a.kind, run_count: a.run_count, title, latest_version, role, needs_review, bundled, visibility, team, snippet, excerpts };
  if (compact) return base;
  const { url, owner, tags, state, pinned, updated_at, description, concept_type, title_highlight } = a;
  return { ...base, url, owner, tags, state, pinned, updated_at, description, concept_type, title_highlight };
}

export class Store {
  /** `db`: a database file's path (node:sqlite), or an open database object (see the top of this file). */
  constructor(db) {
    // node:sqlite is loaded only when asked for a file, so runtimes without it can use the rest.
    this.db = typeof db === 'string' ? new (process.getBuiltinModule('node:sqlite').DatabaseSync)(db) : db;
    this.search = this.db.search ?? sqliteSearch;
    this.runs = new AgentRuns(this);
    this.skills = new Skills(this);
    this.maintenance = new Maintenance(this);
    this.notifications = new Notifications(this);
    this.statements = new Map();
    // What the live rooms (src/rooms.js, src/live-pages.js) hear of: access or pages changed,
    // a page's data changed, its comments changed.
    this.changeListeners = [];
    this.pageDataListeners = [];
    this.commentListeners = [];
    // Pages being edited live, whose edits are not all in a version yet. `unsaved(page)` says
    // whether this one has any, and `flush(page)` makes them its next version.
    this.liveEdits = null;
    this.db.exec(SCHEMA);
    this.tx(() => {
      for (const [table, added] of Object.entries(ADDED_COLUMNS)) {
        const cols = new Set(this.db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name));
        for (const [name, def, backfill] of added) {
          if (cols.has(name)) continue;
          this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${def}`);
          if (backfill) this.db.exec(backfill);
        }
      }
      for (const sql of ADDED_INDEXES) this.db.exec(sql);
      if (this.db.backend === 'postgres') {
        this.db.exec("CREATE INDEX IF NOT EXISTS artifacts_by_folder ON artifacts ((split_part(slug, '/', 1)) COLLATE NOCASE)");
      } else {
        this.db.exec(`CREATE INDEX IF NOT EXISTS artifacts_by_title ON artifacts ((pinned_at IS NULL), pinned_at, ${titlePrefix('title')})`);
      }
    });
    this.db.prepare("INSERT OR IGNORE INTO meta VALUES ('visitor_secret', ?)").run(randomBytes(16).toString('hex'));
    this.visitorSecret = this.db.prepare("SELECT value FROM meta WHERE key = 'visitor_secret'").get().value;
    this.vocab = null; // built on the first fuzzy search, then updated one page at a time
    // Bumped by every change to pages (see changed): what's worked out from them (the link
    // graph, the explorer, hover previews) is kept until then. Node connections also
    // watch SQLite's data_version, so another process cannot leave private data cached.
    this.revision = 0;
    this.memo = new Map();
    if (this.setting('tags_index') !== '1') { // 0.5.0: categories become each page's first tag
      this.run("INSERT OR IGNORE INTO tags (artifact_id, tag) SELECT id, category FROM artifacts WHERE category != ''");
      this.setSetting('tags_index', '1');
    }
    // Earlier servers only changed tags when assigning categories. Rebuild the
    // displayed value without removing any existing tags, even on an ambiguous page.
    if (this.setting('category_index') !== '1') {
      this.tx(() => {
        const names = this.siteCategories().map((c) => c.name);
        if (names.length) this.#indexCategories(names);
        this.setSetting('category_index', '1');
      });
    }
    if (this.setting('page_data_readers') !== '1') {
      // Earlier databases can retain a deleted account's reader key after its author FK was cleared.
      this.tx(() => {
        this.run("DELETE FROM page_data WHERE reader LIKE 'u%' AND author_id IS NULL");
        this.setSetting('page_data_readers', '1');
      });
    }
    this.ensureSearchIndex(); // after the tags: they're searchable
    this.ensureConceptTypes();
    this.ensureLinks();
    this.ensureAssetGrants();
    this.dataVersion = this.db.transaction ? null : this.one('PRAGMA data_version').data_version;
  }

  /** Close the database (a promise where closing takes time, as PostgreSQL's does). */
  close() { return this.db.close?.(); }

  /**
   * Call `fn` with each page's latest version (or every version), reading a few at a time.
   * The passes below read every page's content; all of it in one query is all of it in
   * memory, which on a large site is more than the server is given.
   */
  eachVersion(columns, { latest = true, where = '', source = false, search = false } = {}, fn) {
    // A batch holds at most 20 small bodies. Stream larger ones one by one.
    if (source) columns += ', CASE WHEN v.size <= 65536 THEN v.html END AS html';
    let id = 0, n = 0;
    for (;;) {
      const rows = this.all(`SELECT ${columns}, v.artifact_id AS batch_id, v.n AS batch_n FROM artifacts a`
        + ` JOIN versions v ON v.artifact_id = a.id${latest ? ' AND v.n = a.latest_version' : ''}`
        + ` WHERE (v.artifact_id, v.n) > (?, ?)${where ? ` AND (${where})` : ''}`
        + ` ORDER BY v.artifact_id, v.n LIMIT ${STARTUP_BATCH}`, id, n);
      if (search && rows.length) {
        const ids = rows.map(r => r.id), marks = ids.map(() => '?').join(',');
        const names = new Map(rows.map(r => [r.id, []]));
        for (const { artifact_id, alias } of this.all(`SELECT artifact_id, alias FROM aliases WHERE artifact_id IN (${marks})`, ...ids)) {
          names.get(artifact_id).push(alias);
        }
        for (const { artifact_id, tag } of this.all(`SELECT artifact_id, tag FROM tags WHERE artifact_id IN (${marks})`, ...ids)) {
          names.get(artifact_id).push(tag);
        }
        for (const row of rows) row.names = names.get(row.id);
      }
      for (const r of rows) {
        if (source && r.html == null) {
          const { html } = this.one('SELECT html FROM versions WHERE artifact_id = ? AND n = ?', r.batch_id, r.batch_n);
          fn({ ...r, html });
        } else fn(r);
      }
      if (rows.length < STARTUP_BATCH) return;
      ({ batch_id: id, batch_n: n } = rows.at(-1));
    }
  }

  /** Create the search index, or rebuild it from every page's latest version if its layout changed. */
  ensureSearchIndex({ force = false } = {}) {
    if (!force && this.search.exists(this) && this.setting('search_index', '1') === this.search.version) {
      this.search.watch?.(this);
      return;
    }
    this.vocab = null;
    this.memo.delete('rankings');
    this.tx(() => {
      this.search.create(this);
      // The index is empty. Insert up to 96 bindings at once, flushing a
      // large body immediately so an upgrade can't accumulate many of them.
      const batch = [];
      const flush = () => {
        if (!batch.length) return;
        if (this.search.fill) this.search.fill(this, batch);
        else for (const [id, title, name, body] of batch) this.search.put(this, id, { title, name, body });
        batch.length = 0;
      };
      this.eachVersion('a.id, a.slug, a.title, a.description', { source: true, search: true }, (r) => {
        const body = `${r.description} ${searchBody(r.slug, Buffer.from(r.html).toString('utf8'))}`.trim();
        batch.push([r.id, r.title, searchName(r.slug, r.title, r.names), body]);
        if (batch.length === 24 || body.length > 65536) flush();
      });
      flush();
      this.search.watch?.(this);
      this.setSetting('search_index', this.search.version);
    });
  }

  /**
   * Read every page's links again from its latest version and work out what each means:
   * when how links are kept changes (LINKS_VERSION), and when a version is newer than
   * the links reflect (links_upto), as after running an older release that doesn't keep
   * link_targets. The links table stays as 0.8.0 reads it, and links_index (what 0.8.0
   * checks before reading them all again itself) stays set, so rolling back needs no rebuild.
   */
  ensureLinks({ force = false } = {}) {
    const newest = this.one('SELECT MAX(created_at) AS t FROM versions').t ?? 0;
    if (!force && this.setting('links_resolved') === LINKS_VERSION && Number(this.setting('links_upto', '0')) >= newest) return;
    this.tx(() => {
      this.db.exec('DELETE FROM links; DELETE FROM link_targets; DELETE FROM link_names; DELETE FROM asset_refs;');
      // The tables are already empty. Combine inserts and resolve a repeated
      // destination once per batch, independent of the page linking to it.
      const links = [], names = [], refs = [], sources = new Map();
      const flush = () => {
        this.insertPairs('INSERT INTO links (from_id, to_slug)', links);
        this.insertPairs('INSERT INTO link_names (from_id, name)', names);
        this.insertPairs('INSERT OR IGNORE INTO asset_refs (artifact_id, name)', refs);
        this.insertTargets(sources);
        links.length = names.length = refs.length = 0;
        sources.clear();
      };
      this.eachVersion('a.id, a.slug, a.path, v.base_path', { source: true }, r => {
        const text = Buffer.from(r.html).toString('utf8');
        const md = linkText(r.slug, text), path = r.base_path || r.path || r.slug;
        const out = new Set(linkedPages(text, md, path, publishedRoot(path, r.path)));
        for (const to of out) {
          links.push([r.id, to]);
          if (!sources.has(to)) sources.set(to, []);
          sources.get(to).push(r.id);
        }
        for (const name of linkNames(out)) names.push([r.id, name]);
        for (const name of linkedAssets(text, md)) refs.push([r.id, name]);
        if (links.length + names.length + refs.length >= 450) flush();
      });
      flush();
      for (const [k, v] of [['links_resolved', LINKS_VERSION], ['links_index', '1'], ['links_upto', String(newest)]]) this.setSetting(k, v);
    });
  }

  /** Once, for notes published before concept types were kept: read each note's `type` from its latest version. */
  ensureConceptTypes() {
    if (this.setting('concept_types') === '1') return;
    this.tx(() => {
      this.eachVersion('a.id, a.slug, v.base_path', { source: true, where: "a.slug LIKE '%.md' OR a.slug LIKE '%.markdown'" }, (r) => {
        const text = Buffer.from(r.html).toString('utf8');
        const type = conceptType(frontmatter(text) ?? parseFrontmatter(text).data, r.base_path || r.slug);
        if (type) this.run('UPDATE artifacts SET concept_type = ? WHERE id = ?', type, r.id);
      });
      this.setSetting('concept_types', '1');
    });
  }

  /** The images and PDFs a page's latest version shows (see canReadAsset). */
  setAssetRefs(id, names) {
    this.run('DELETE FROM asset_refs WHERE artifact_id = ?', id);
    this.insertPairs('INSERT OR IGNORE INTO asset_refs (artifact_id, name)', Array.from(names, name => [id, name]));
  }

  ensureAssetGrants() {
    if (this.setting('asset_grants') === '1') return;
    this.tx(() => {
      // Do not turn pre-upgrade edits by other users into owner-authorized grants.
      this.eachVersion('a.id, a.slug', { source: true, latest: false, where: 'v.author_id = a.owner_id' }, (r) => {
        const text = Buffer.from(r.html).toString('utf8');
        const names = linkedAssets(text, linkText(r.slug, text));
        this.insertPairs('INSERT OR IGNORE INTO asset_grants (artifact_id, name)', Array.from(names, name => [r.id, name]));
      });
      this.setSetting('asset_grants', '1');
    });
  }

  // Two bindings per row, within the Durable Object limit.
  insertPairs(sql, rows) {
    for (let i = 0; i < rows.length; i += 45) {
      const part = rows.slice(i, i + 45);
      this.run(`${sql} VALUES ${part.map(() => '(?,?)').join(',')}`, ...part.flat());
    }
  }

  // Only fixed identifiers from the Store and its search adapters. Up to
  // 96 bindings per update, within the Durable Object limit.
  updateById(table, key, column, pairs) {
    for (let i = 0; i < pairs.length; i += 32) {
      const part = pairs.slice(i, i + 32);
      const value = `CASE ${key} ${part.map(() => 'WHEN ? THEN ?').join(' ')} ELSE ${column} END`;
      this.run(`UPDATE ${table} SET ${column} = ${value} WHERE ${key} IN (${part.map(() => '?').join(',')})`,
        ...part.flat(), ...part.map(([id]) => id));
    }
  }

  /** Store links and their possible targets. Return false when all targets can be kept. */
  setLinks(id, links, reuse = false) {
    const next = new Set(links);
    const previous = new Set(reuse ? this.all('SELECT to_slug FROM links WHERE from_id = ?', id).map(r => r.to_slug) : []);
    const added = [...next].filter(to => !previous.has(to));
    const removed = [...previous].filter(to => !next.has(to));
    if (reuse && !removed.length && !added.length) return false;

    // Different links can share a fallback name. Compare their unions so
    // removing one link doesn't orphan the others or rewrite a whole index.
    const before = linkNames(previous), after = linkNames(next);
    const remove = (table, column, values) => {
      for (let i = 0; i < values.length; i += 90) {
        const part = values.slice(i, i + 90);
        this.run(`DELETE FROM ${table} WHERE from_id = ? AND ${column} IN (${part.map(() => '?').join(',')})`, id, ...part);
      }
    };
    if (reuse) {
      for (const table of ['links', 'link_targets']) remove(table, 'to_slug', removed);
      remove('link_names', 'name', [...before].filter(name => !after.has(name)));
    } else {
      for (const table of ['links', 'link_targets', 'link_names']) this.run(`DELETE FROM ${table} WHERE from_id = ?`, id);
    }

    this.insertPairs('INSERT INTO links (from_id, to_slug)', added.map(to => [id, to]));
    this.insertPairs('INSERT INTO link_names (from_id, name)', [...after].filter(name => !before.has(name)).map(name => [id, name]));
    this.insertTargets(new Map(added.map(to => [to, [id]])));
    return true;
  }

  /** Rank links in batches and insert up to 24 targets (96 bindings) at a time. */
  insertTargets(sources) {
    const links = [...sources.keys()];
    let rows = [];
    const flush = () => {
      if (rows.length) this.run('INSERT INTO link_targets (from_id, to_slug, target_id, rank) VALUES '
        + rows.map(() => '(?,?,?,?)').join(','), ...rows.flat());
      rows = [];
    };
    for (let i = 0; i < links.length; i += 45) {
      const part = links.slice(i, i + 45);
      candidateLists(this, part).forEach((targets, j) => {
        const to = part[j];
        for (const id of sources.get(to)) targets.forEach((a, rank) => {
          rows.push([id, to, a.id, rank]);
          if (rows.length === 24) flush();
        });
      });
    }
    flush();
  }

  /**
   * Work out again what the links on these pages that may mean one of `names` may mean.
   * Which pages: the database's name comparison (linkersOf); which of their links: a
   * looser one (nameKey), so none it would match is left out.
   */
  resolveLinks(ids, names) {
    const wanted = new Set(names.filter(Boolean).map(nameKey));
    for (let i = 0; i < ids.length; i += 90) {
      const part = ids.slice(i, i + 90), sources = new Map();
      const rows = this.all(`SELECT from_id, to_slug FROM links WHERE from_id IN (${part.map(() => '?').join(',')})`, ...part);
      for (const { from_id, to_slug: to } of rows) {
        if (!linkCandidates(to).some((n) => wanted.has(nameKey(n)))) continue;
        if (!sources.has(to)) sources.set(to, []);
        sources.get(to).push(from_id);
      }
      // One alias may have hundreds of incoming links. Its target ranking
      // is the same for each occurrence of the same name.
      for (const [to, from] of sources) {
        this.run(`DELETE FROM link_targets WHERE to_slug = ? AND from_id IN (${from.map(() => '?').join(',')})`, to, ...from);
      }
      this.insertTargets(sources);
    }
  }

  /** Are these two the same name, as this database compares names (NOCASE)? */
  sameName(x, y) {
    return !!this.one('SELECT CAST(? AS TEXT) = CAST(? AS TEXT) COLLATE NOCASE AS same', x, y).same;
  }

  /** The names a page answers to, lowercase, the way link_names keeps them (see candidates). */
  namesOf(id) {
    const a = this.one('SELECT slug, name_key FROM artifacts WHERE id = ?', id);
    if (!a) return [];
    const slug = a.slug.toLowerCase();
    const aliases = this.all('SELECT alias FROM aliases WHERE artifact_id = ?', id).map((r) => r.alias.toLowerCase());
    const addresses = this.all('SELECT path FROM page_addresses WHERE artifact_id = ?', id).flatMap((r) => [r.path.toLowerCase(), r.path.toLowerCase().replace(PAGE_EXT_RE, '')]);
    // An index note answers to its folder's path, and to the folder's own name.
    const folders = [slug, ...addresses].map(indexFolder).filter(Boolean).flatMap((f) => [f, f.split('/').at(-1)]);
    return [slug, slug.replace(PAGE_EXT_RE, ''), a.name_key, ...addresses, ...folders, ...aliases, ...aliases.map((x) => x.replace(/\s+/g, '-'))];
  }

  /** Pages with a link that may mean one of these names, compared as the database compares names. */
  linkersOf(names) {
    const list = [...new Set(names)].filter(Boolean), out = new Set();
    for (let i = 0; i < list.length; i += 90) { // some databases bind at most 100 values
      const part = list.slice(i, i + 90);
      for (const r of this.all(`SELECT DISTINCT from_id FROM link_names WHERE name COLLATE NOCASE IN (${part.map(() => '?').join(',')})`, ...part)) out.add(r.from_id);
    }
    return [...out];
  }

  /** fn(), kept until the next change to pages (see changed). */
  cached(key, fn) {
    this.refreshCaches();
    if (!this.memo.has(key)) {
      if (this.memo.size >= 1000) this.memo.clear();
      this.memo.set(key, fn());
    }
    return this.memo.get(key);
  }

  // A viewer's explorer and graph can hold the entire catalog. Evict whole
  // snapshots in least-recently-used order, budgeting by rows and edges as
  // well as readers. Keep the current reader even for a single larger site.
  catalog(viewerId, section, build) {
    const cache = this.cached('catalogs', () => ({ readers: new Map(), rows: 0 }));
    const touch = id => {
      const reader = cache.readers.get(id) ?? { rows: 0 };
      cache.readers.delete(id);
      cache.readers.set(id, reader);
      return reader;
    };
    let id = viewerId ?? null;
    let reader = touch(id);
    if (id != null && (section === 'graph' || section === 'explorer')) {
      // Apply the same policy as the real query. This covers team members,
      // admins, private owners and named grants. Even if a signed-in user
      // arrives first, build a shared entry only with anonymous SQL.
      if (reader.publicOnly == null) {
        const [visible, args] = this.access(id).pageFilter();
        reader.publicOnly = !this.one(`SELECT 1 AS found FROM artifacts a WHERE ${visible} AND a.visibility <> 'public' LIMIT 1`, ...args);
      }
      if (reader.publicOnly) { id = null; reader = touch(null); }
    }
    const previous = reader[section];
    if (!previous || (section === 'graph' && previous.relink)) {
      const value = reader[section] = build(id, reader.graph);
      // Count the previous graph until its replacement succeeds.
      const size = section === 'graph' ? value.nodes.length + value.edges.length : value.length;
      const rows = size - (previous ? previous.nodes.length + previous.edges.length : 0);
      reader.rows += rows;
      cache.rows += rows;
    }
    while (cache.readers.size > 1 && (cache.rows > 100_000 || cache.readers.size > 64)) {
      const oldest = cache.readers.keys().next().value;
      cache.rows -= cache.readers.get(oldest).rows;
      cache.readers.delete(oldest);
    }
    return reader[section];
  }

  refreshCaches() {
    // Durable Objects serialize their one Store; on PostgreSQL one server process per
    // database is assumed (see src/postgres.js), so neither has data_version to watch.
    if (this.dataVersion == null) return;
    const version = this.one('PRAGMA data_version').data_version;
    if (version !== this.dataVersion) {
      this.dataVersion = version;
      this.vocab = null;
      this.changed();
    }
  }

  // Default to dropping every snapshot, including on any visibility, grant
  // or address change. A pin or body-only edit can retain the same reader's
  // navigation and public compression blocks (always checked byte for byte).
  // Never retain a rendered page, search results or previews across an edit.
  changed({ access, keepCatalog = false, relink } = {}) {
    if (access) keepCatalog = false;
    const catalog = keepCatalog && this.memo.get('catalogs');
    const blocks = keepCatalog && this.memo.get('gzip-blocks');
    this.revision++;
    this.memo.clear();
    if (catalog && relink != null) {
      for (const { graph } of catalog.readers.values()) if (graph) {
        // One extra ID requests a full scan. Do not accumulate an
        // unbounded edit history for a reader who never returns.
        const pending = graph.relink ??= new Set();
        if (pending.size <= RELINK_BATCH) pending.add(relink);
      }
    }
    if (catalog) this.memo.set('catalogs', catalog);
    if (blocks) this.memo.set('gzip-blocks', blocks);
    // Access changes have to reach open rooms before another edit or page
    // data broadcast. Other changes (e.g. tag updates) can be coalesced.
    for (const fn of this.changeListeners) fn(access);
  }

  /** Tell live rooms (src/rooms.js) that a page's data changed: { artifactId, scope, items, cleared }. */
  #dataChanged(event) {
    for (const fn of this.pageDataListeners) fn(event);
  }

  /**
   * (Re)index one page: its title; its file name, aliases and tags (searchName); and
   * `text`, its description and body (the description is what its card shows). Without
   * `text`, the text already indexed: for when only its tags changed.
   */
  index(id, text) {
    const a = this.one('SELECT title, slug FROM artifacts WHERE id = ?', id);
    text ??= this.search.bodies(this, [id]).get(id) ?? '';
    const names = [...this.all('SELECT alias FROM aliases WHERE artifact_id = ?', id).map((r) => r.alias),
      ...this.all('SELECT tag FROM tags WHERE artifact_id = ?', id).map((r) => r.tag)];
    this.updateIndex(id, { title: a.title, name: searchName(a.slug, a.title, names), body: text.trim() });
  }

  /** Keep only a warm vocabulary up to date. A missing page contributes no terms. */
  updateIndex(id, fields) {
    this.memo.delete('rankings');
    if (this.vocab) this.refreshCaches();
    const track = !!this.vocab;
    const change = fields ? this.search.put(this, id, fields, track) : this.search.remove(this, id, track);
    if (!track) return;
    // A concurrent writer may have committed since our last read. Only
    // apply the delta when it follows our snapshot without a gap.
    if (!change?.before || (this.search.revision && change.revision !== this.searchRevision + 1)) {
      this.vocab = null;
      return;
    }
    this.searchRevision = change.revision;
    this.vocab.replace(change.before, change.after);
  }

  tx(fn) {
    // What happened inside a transaction that fails didn't happen: its events (emit) go with it.
    const mark = this.events?.length ?? 0;
    try {
      if (this.db.transaction) return this.db.transaction(fn); // the database runs it (Durable Objects forbid BEGIN)
      this.db.exec('BEGIN');
      try {
        const out = fn();
        this.db.exec('COMMIT');
        return out;
      } catch (e) {
        this.db.exec('ROLLBACK');
        throw e;
      }
    } catch (e) {
      // A rolled-back index change may have already updated our local caches.
      this.vocab = null;
      this.memo?.delete('rankings');
      if (this.events) this.events.length = Math.min(this.events.length, mark);
      throw e;
    }
  }

  /**
   * Something happened that the site's webhooks may tell of: a version published, a comment
   * made, a limited link opened. Handed to `notify` (the server sets it; src/webhooks.js)
   * once the code that caused it has finished, so never from inside a transaction that may
   * yet fail. Nobody listening: nothing is kept.
   */
  emit(event) {
    if (!this.notify) return;
    this.events ??= [];
    if (!this.events.length) {
      queueMicrotask(() => {
        const events = this.events.splice(0);
        try { if (events.length) this.notify?.(events); } catch (e) { console.error(e); }
      });
    }
    this.events.push(event);
  }

  /** The site's webhooks, as an admin set them (src/webhooks.js validates and sends). */
  webhooks() {
    try { return JSON.parse(this.setting('webhooks', '[]')); } catch { return []; }
  }

  setWebhooks(user, list) {
    if (!user?.is_admin) throw new ApiError(403, 'only an admin sets the site\'s webhooks');
    this.setSetting('webhooks', JSON.stringify(list));
    return list;
  }

  one(sql, ...args) { return this.statement(sql).get(...args); }
  all(sql, ...args) { return this.statement(sql).all(...args); }
  run(sql, ...args) { return this.statement(sql).run(...args); }

  /** A prepared statement, kept for reuse: preparing one costs more than running most of ours. */
  statement(sql) {
    let st = this.statements.get(sql);
    if (!st) {
      if (this.statements.size >= 500) this.statements.clear(); // some SQL is written per call (ids in it)
      this.statements.set(sql, st = this.db.prepare(sql));
    }
    return st;
  }

  // --- users ---------------------------------------------------------------------
  // --- settings (per deployment, in the meta table) -----------------------------
  setting(key, fallback) { return this.one('SELECT value FROM meta WHERE key = ?', key)?.value ?? fallback; }
  setSetting(key, value) { this.run('INSERT INTO meta VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', key, value); }

  get usernames() { return this.setting('usernames', DEFAULT_USERNAMES); }
  setUsernames(mode) {
    if (!USERNAME_RULES[mode]) throw new ApiError(400, `usernames must be one of ${Object.keys(USERNAME_RULES).join(', ')}`);
    this.setSetting('usernames', mode);
  }

  /** Where email usernames may be (`config email-domains`): empty, anywhere. */
  get emailDomains() { return this.setting('email_domains', '').split(',').filter(Boolean); }
  setEmailDomains(list) {
    const domains = [...new Set(String(list ?? '').split(',').map((d) => d.trim().toLowerCase().replace(/^@/, '')).filter(Boolean))];
    for (const d of domains) if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(d)) throw new ApiError(400, `'${d}' isn't a domain, like company.com`);
    this.setSetting('email_domains', domains.join(','));
  }

  get editing() { return this.setting('editing', DEFAULT_EDITING); }
  setEditing(mode) {
    if (!EDITING_MODES.includes(mode)) throw new ApiError(400, `editing must be one of ${EDITING_MODES.join(', ')}`);
    this.setSetting('editing', mode);
  }

  /** Who makes teams (`config teams anyone|admin`): anyone signed in, or admins only. */
  get teamCreation() { return this.setting('team_creation', DEFAULT_TEAM_CREATION); }
  setTeamCreation(mode) {
    if (!TEAM_CREATION.includes(mode)) throw new ApiError(400, `teams must be one of ${TEAM_CREATION.join(', ')}`);
    this.setSetting('team_creation', mode);
  }

  /**
   * Whether the People stats are being gathered (`config track-people on|off`, off unless
   * turned on): who viewed each page while signed in, and each user's API totals once the
   * detailed rows are folded away. Admins see both on /stats.
   */
  get trackPeople() { return this.setting('track_people', 'off') === 'on'; }
  setTrackPeople(mode) {
    if (!['on', 'off'].includes(mode)) throw new ApiError(400, 'track-people must be on or off');
    this.setSetting('track_people', mode);
  }

  /**
   * Whether searches are counted (`config track-searches on|off`, off unless turned on):
   * what was searched for and whether it found anything, per day, never who searched.
   * Admins see the totals on /stats.
   */
  get trackSearches() { return this.setting('track_searches', 'off') === 'on'; }
  setTrackSearches(mode) {
    if (!['on', 'off'].includes(mode)) throw new ApiError(400, 'track-searches must be on or off');
    this.setSetting('track_searches', mode);
  }

  /** The ids of the teams this user is in (none for a visitor), kept until the next change (see changed). */
  teamIds(userId) {
    if (userId == null) return NO_TEAMS;
    return this.cached(`teams:${userId}`, () => new Set(this.all('SELECT team_id FROM team_members WHERE user_id = ?', userId).map((r) => r.team_id)));
  }

  access(viewerId) { return new ViewerAccess(this, viewerId); }

  /** A page by its exact name that this user may add versions to (see exact). */
  editable(slug, userId) {
    const viewer = this.access(userId);
    const a = this.#exact(slug, viewer);
    if (!viewer.page(a).edit) throw new ApiError(403, `'${a.slug}' belongs to ${a.owner}`);
    return a;
  }

  // --- teams ---------------------------------------------------------------------
  // `user` in these is who's asking: { id, is_admin }.
  /** A team this user may look at: one they're in, or any for an admin. To anyone else it doesn't exist. */
  #team(user, name) {
    const t = this.one('SELECT id, name, created_at FROM teams WHERE name = ?', String(name ?? '').trim().toLowerCase());
    const role = t ? this.one('SELECT role FROM team_members WHERE team_id = ? AND user_id = ?', t.id, user.id)?.role ?? null : null;
    if (!t || (!role && !user.is_admin)) throw new ApiError(404, 'no such team');
    return { ...t, role };
  }

  /** The team of this name that this user is in: the only teams they may give a page to. */
  #memberTeam(userId, name) {
    const n = String(name ?? '').trim().toLowerCase();
    const t = this.one('SELECT t.id, t.name FROM teams t JOIN team_members m ON m.team_id = t.id WHERE t.name = ? AND m.user_id = ?', n, userId);
    if (!t) throw new ApiError(404, `you're not in a team called '${n}'`);
    return t;
  }

  /** Someone who could see a team's pages no longer should: their share links, which members saw, are replaced. */
  #replaceTeamShares(teamId) {
    for (const { id } of this.all("SELECT id FROM artifacts WHERE team_id = ? AND visibility = 'team'", teamId)) this.replaceShare(id);
  }

  /**
   * Make a team: anyone signed in, or admins only where the deployment says so (teamCreation).
   * Whoever makes it is its first maintainer; an admin's starts with no members, since they
   * make teams for other people.
   */
  createTeam(user, name) {
    if (!user.is_admin && this.teamCreation !== 'anyone') throw new ApiError(403, 'only an admin makes teams on this server');
    const n = String(name ?? '').trim().toLowerCase();
    if (!TEAM_NAME.re.test(n)) throw new ApiError(400, `a team's name must be ${TEAM_NAME.hint}`);
    if (n === 'none') throw new ApiError(400, "'none' means no team (team page PAGE none): pick another name");
    let id;
    try {
      id = Number(this.one('INSERT INTO teams (name, created_at) VALUES (?, ?) RETURNING id', n, now()).id);
    } catch (e) {
      if (/UNIQUE/.test(e.message) || e.sqlState === '23505') throw new ApiError(409, `team '${n}' already exists`);
      throw e;
    }
    if (!user.is_admin) {
      this.run("INSERT INTO team_members (team_id, user_id, role, added_at) VALUES (?,?,'maintainer',?)", id, user.id, now());
      this.changed();
    }
    return this.team(user, n);
  }

  /** The teams this user is in, with their role in each; for an admin every team (`role` null where they aren't in it). */
  listTeams(user) {
    return this.all('SELECT t.name, t.created_at, (SELECT m.role FROM team_members m WHERE m.team_id = t.id AND m.user_id = ?) AS role,'
      + ' (SELECT COUNT(*) FROM team_members m WHERE m.team_id = t.id) AS members,'
      + ' (SELECT COUNT(*) FROM artifacts a WHERE a.team_id = t.id) AS pages FROM teams t ORDER BY t.name', user.id)
      .filter((t) => t.role || user.is_admin).map((t) => ({ ...t }));
  }

  /** One team with its members: for its members, and admins. */
  team(user, name) {
    const t = this.#team(user, name);
    return {
      name: t.name,
      created_at: t.created_at,
      role: t.role,
      pages: this.one('SELECT COUNT(*) AS n FROM artifacts WHERE team_id = ?', t.id).n,
      folders: this.all('SELECT path, team_only FROM folder_teams WHERE team_id = ? ORDER BY path', t.id).map((f) => ({ path: f.path, team_only: !!f.team_only })),
      members: this.all('SELECT u.name, m.role, m.added_at FROM team_members m JOIN users u ON u.id = m.user_id WHERE m.team_id = ? ORDER BY u.name', t.id)
        .map((m) => ({ ...m })),
    };
  }

  /** Add someone to a team, or change their role in it: a maintainer of the team, or an admin. */
  setTeamMember(user, team, name, role = 'member') { return this.tx(() => this.addTeamMember(user, team, name, role)); }

  /** The same, as part of a transaction already under way (a team made with its members). */
  addTeamMember(user, team, name, role) {
    if (!TEAM_ROLES.includes(role)) throw new ApiError(400, `role must be one of ${TEAM_ROLES.join(', ')}`);
    const t = this.#team(user, team);
    if (!user.is_admin && t.role !== 'maintainer') throw new ApiError(403, `only a maintainer of '${t.name}' or an admin changes its members`);
    const u = this.one('SELECT id, claims_only FROM users WHERE name = ?', String(name ?? '').trim().toLowerCase());
    if (!u) throw new ApiError(404, 'no such user');
    if (u.claims_only) throw new ApiError(400, "a claims-only account can't be in a team");
    const was = this.one('SELECT role FROM team_members WHERE team_id = ? AND user_id = ?', t.id, u.id)?.role;
    this.run('INSERT INTO team_members (team_id, user_id, role, added_at) VALUES (?,?,?,?)'
      + ' ON CONFLICT(team_id, user_id) DO UPDATE SET role = excluded.role', t.id, u.id, role, now());
    this.notifications.joinedTeam(t.id, u.id, user.id, role, was);
    this.changed();
    return this.team(user, t.name);
  }

  /**
   * Take someone out of a team: a maintainer of it, an admin, or the member themself (leaving).
   * Pages they own stay the team's. The share links of the team's own pages are replaced,
   * since its members could see them.
   */
  removeTeamMember(user, team, name) {
    const t = this.#team(user, team);
    const u = this.one('SELECT id FROM users WHERE name = ?', String(name ?? '').trim().toLowerCase());
    if (!user.is_admin && t.role !== 'maintainer' && u?.id !== user.id) {
      throw new ApiError(403, `only a maintainer of '${t.name}' or an admin removes its members`);
    }
    this.tx(() => {
      const { changes } = u ? this.run('DELETE FROM team_members WHERE team_id = ? AND user_id = ?', t.id, u.id) : { changes: 0 };
      if (!changes) throw new ApiError(404, `no such member of '${t.name}'`);
      this.skills.restrictUser(u.id);
      this.notifications.leftTeam(t.id, u.id);
      this.#replaceTeamShares(t.id);
    });
    this.changed({ access: 'all' });
    return { team: t.name, removed: String(name).trim().toLowerCase() };
  }

  /**
   * Delete a team: one of its maintainers, or an admin. Its pages stay their owners'; the ones
   * only the team could read become private, so deleting only ever narrows who reads what.
   */
  deleteTeam(user, name) {
    const t = this.#team(user, name);
    if (!user.is_admin && t.role !== 'maintainer') throw new ApiError(403, `only a maintainer of '${t.name}' or an admin deletes it`);
    this.tx(() => {
      this.#replaceTeamShares(t.id);
      this.run("UPDATE artifacts SET visibility = 'private' WHERE team_id = ? AND visibility = 'team'", t.id);
      for (const { id } of this.all("SELECT id FROM artifacts WHERE team_id = ? AND kind = 'skill'", t.id)) this.skills.restrictPage(id);
      this.run('UPDATE artifacts SET team_id = NULL WHERE team_id = ?', t.id);
      this.run('DELETE FROM team_members WHERE team_id = ?', t.id);
      this.run('DELETE FROM folder_teams WHERE team_id = ?', t.id);
      this.run('DELETE FROM teams WHERE id = ?', t.id);
    });
    this.changed({ access: 'all' });
    return { deleted: t.name };
  }

  // --- team folders ---
  /**
   * The team whose folder a page or folder path is in: the nearest folder above it (or, for a
   * folder, itself) that was given to a team, as { path, team, team_id, team_only }; null if none.
   * It decides who makes pages there and what they start as. Who reads a page is the page's own.
   */
  folderTeam(path, { self = false } = {}) {
    const ancestors = [];
    for (let folder = self ? path : parentPath(path); folder; folder = parentPath(folder)) ancestors.push(folder);
    // Deepest first. One indexed lookup per batch, within Cloudflare's 100 bindings.
    for (let i = 0; i < ancestors.length; i += 100) {
      const nearest = this.#nearestAssignment(ancestors.slice(i, i + 100));
      if (nearest) return nearest;
    }
    return null;
  }

  #nearestAssignment(paths) {
    const values = paths.map((_, i) => `(CAST(? AS TEXT), ${i})`).join(',');
    const rule = this.one(`WITH ancestors(path, distance) AS (VALUES ${values})`
      + ' SELECT f.path, f.team_id, f.team_only, t.name AS team FROM ancestors a'
      + ' JOIN folder_teams f ON f.path = a.path COLLATE NOCASE JOIN teams t ON t.id = f.team_id'
      + ' ORDER BY a.distance LIMIT 1', ...paths);
    return rule ? { ...rule, team_only: !!rule.team_only } : null;
  }

  /** What a folder's page says of it, to someone who can open the folder: whose it is, if a team's. */
  folderInfo(folder) {
    const f = folder ? this.folderTeam(folder, { self: true }) : null;
    return f ? { folder: f.path, team: f.team, team_only: f.team_only } : null;
  }

  /**
   * Give a folder to a team ('' takes it back): from then on only the team's members make
   * pages in it or move pages into it, and a page made there starts as the team's (and with
   * `teamOnly`, as its alone). Pages already there are untouched (see adoptFolder). An admin
   * may assign any folder. A maintainer claiming one must own every page in the subtree
   * and, where anyone makes teams, have an active page there. Enclosing assignments still apply.
   */
  setFolderTeam(user, folder, team, { teamOnly = false } = {}) {
    validatePath(folder, { folder: true });
    if (!folder) throw new ApiError(400, 'say which folder: the top level is nobody\'s');
    const result = this.tx(() => {
      const own = this.#nearestAssignment([folder]);
      const parent = this.folderTeam(folder);
      const requireMaintainer = (rule) => {
        if (rule && !user.is_admin && !this.one("SELECT 1 AS ok FROM team_members WHERE team_id = ? AND user_id = ? AND role = 'maintainer'", rule.team_id, user.id)) {
          throw new ApiError(403, `'${rule.path}/' is the ${rule.team} team's folder: one of its maintainers or an admin changes that`);
        }
      };
      if (String(team ?? '').trim() === '') {
        if (!own) throw new ApiError(404, parent ? `'${folder}/' follows '${parent.path}/', the ${parent.team} team's folder` : `'${folder}/' is no team's folder`);
        requireMaintainer(own);
        this.run('DELETE FROM folder_teams WHERE path = ?', folder);
        return { folder: own.path, team: parent?.team ?? null, team_only: parent?.team_only ?? false };
      }
      const t = this.#team(user, team);
      if (!user.is_admin) {
        if (t.role !== 'maintainer') throw new ApiError(403, `only a maintainer of '${t.name}' or an admin gives it a folder`);
        if (own && own.team_id !== t.id) requireMaintainer(own);
        if (parent && parent.team_id !== t.id) requireMaintainer(parent);
        if (own?.team_id !== t.id) {
          const [where, args] = this.#folderFilter(folder);
          const pages = this.one('SELECT MAX(CASE WHEN a.owner_id <> ? THEN 1 ELSE 0 END) AS other_owner,'
            + ` MAX(CASE WHEN a.state = ? THEN 1 ELSE 0 END) AS has_active FROM artifacts a WHERE ${where}`, user.id, ACTIVE, ...args);
          // A maintainer chooses the team's members. Only the publisher or an admin can
          // approve a claim over their pages, including ones they can restore from trash.
          if (pages.other_owner || (!pages.has_active && this.teamCreation === 'anyone')) {
            throw new ApiError(409, 'ask an admin to assign this folder');
          }
        }
      }
      this.run('INSERT INTO folder_teams (path, team_id, team_only, created_at) VALUES (?,?,?,?)'
        + ' ON CONFLICT(path) DO UPDATE SET team_id = excluded.team_id, team_only = excluded.team_only', folder, t.id, teamOnly ? 1 : 0, now());
      return { folder: own?.path ?? folder, team: t.name, team_only: teamOnly };
    });
    this.changed();
    return result;
  }

  /** Adopt the caller's unteamed pages in this subtree wherever the same team governs. */
  adoptFolder(userId, folder) {
    validatePath(folder, { folder: true });
    const result = this.tx(() => {
      const home = this.folderTeam(folder, { self: true });
      if (!home) throw new ApiError(404, `'${folder}/' is no team's folder`);
      if (!this.teamIds(userId).has(home.team_id)) throw new ApiError(403, `'${home.path}/' is the ${home.team} team's folder: only its members give it pages`);
      const [where, args] = this.#folderFilter(folder);
      const candidates = this.all('SELECT a.id, a.slug FROM artifacts a WHERE a.owner_id = ? AND a.team_id IS NULL AND a.state = ?'
        + ` AND ${where} ORDER BY a.slug`, userId, ACTIVE, ...args);
      const teams = new Map([[folder, home.team_id]]);
      const pages = [];
      for (const page of candidates) {
        const parent = parentPath(page.slug);
        if (!teams.has(parent)) teams.set(parent, this.folderTeam(page.slug)?.team_id);
        if (teams.get(parent) !== home.team_id) continue;
        this.run('UPDATE artifacts SET team_id = ? WHERE id = ?', home.team_id, page.id);
        pages.push(page.slug);
      }
      return { folder, team: home.team, pages };
    });
    this.changed();
    return result;
  }

  /** Lowercase, then check against this deployment's rule. */
  normalizeUsername(name) {
    const n = String(name ?? '').trim().toLowerCase();
    const rule = USERNAME_RULES[this.usernames];
    if (!rule.re.test(n)) throw new ApiError(400, `username must be ${rule.hint}`);
    const domains = this.usernames === 'email' ? this.emailDomains : [];
    if (domains.length && !domains.includes(n.split('@').pop())) throw new ApiError(400, `email addresses here must be at ${domains.join(' or ')}`);
    return n;
  }

  /** Returns the new user's token: a fresh one, or `token` when the deployment supplies it (its first admin). */
  createUser(name, isAdmin = false, { token = 'ak_' + randomBytes(32).toString('base64url'), claimsOnly = false, githubId = null } = {}) {
    name = this.normalizeUsername(name);
    if (isAdmin && claimsOnly) throw new ApiError(400, 'a user is an admin or claims-only, not both');
    try {
      this.run('INSERT INTO users (name, token_hash, is_admin, claims_only, github_id, created_at) VALUES (?,?,?,?,?,?)',
        name, hashToken(token), isAdmin ? 1 : 0, claimsOnly ? 1 : 0, githubId, now());
    } catch (e) {
      if (/UNIQUE/.test(e.message) || e.sqlState === '23505') throw new ApiError(409, `user '${name}' already exists`);
      throw e;
    }
    return token;
  }

  /** Issue a new token for an existing user; the old one stops working at once. Pages are untouched. */
  resetToken(name) {
    name = String(name ?? '').trim().toLowerCase();
    const token = 'ak_' + randomBytes(32).toString('base64url');
    const { changes } = this.run('UPDATE users SET token_hash = ?, maintenance_hash = NULL WHERE name = ?', hashToken(token), name);
    if (!changes) throw new ApiError(404, 'no such user');
    return token;
  }

  /**
   * A one-time link that shows `name` a new token (claimToken), making the user first if
   * there is none: what a GitHub workflow asks for, so the token never appears in its log.
   * A new user gets a token nobody knows until then. Only the code's hash is kept; a new
   * link replaces the user's unused one. Returns { name, code, expires_at, created }.
   * `limited` (a claims-only caller): refused for admins and other claims-only users, since
   * whoever holds the link gets the account.
   */
  claimLink(name, { minutes = CLAIM_LINK_MINUTES, limited = false, github = false } = {}) {
    if (github) return this.githubClaimLink(name, { minutes, limited });
    name = this.normalizeUsername(name);
    const code = randomBytes(32).toString('base64url');
    const t = now();
    let created = false;
    this.tx(() => {
      let u = this.one('SELECT id, is_admin, claims_only FROM users WHERE name = ?', name);
      if (u && limited && (u.is_admin || u.claims_only)) throw new ApiError(403, `a claims-only token can't make links for '${name}', an ${u.is_admin ? 'admin' : 'account like itself'}`);
      if (!u) {
        this.createUser(name);
        u = this.one('SELECT id FROM users WHERE name = ?', name);
        created = true;
      }
      this.run('DELETE FROM token_claims WHERE user_id = ? OR expires_at <= ?', u.id, t);
      this.run('INSERT INTO token_claims (code_hash, user_id, expires_at) VALUES (?,?,?)', hashToken(code), u.id, t + minutes * 60);
    });
    return { name, code, expires_at: t + minutes * 60, created };
  }

  /**
   * With GitHub sign-in: a link for the GitHub account `login`. No user is made yet: who
   * the account belongs to is settled when someone signs in to GitHub as it (finishGitHubClaim).
   * A new link replaces that login's unused one. Returns { github_login, code, expires_at }.
   */
  githubClaimLink(login, { minutes = CLAIM_LINK_MINUTES, limited = false } = {}) {
    login = String(login ?? '').trim();
    if (!GITHUB_LOGIN_RE.test(login)) throw new ApiError(400, 'a GitHub login is letters and digits, with single hyphens or underscores between them (up to 39)');
    login = login.toLowerCase();
    const code = randomBytes(32).toString('base64url');
    const t = now();
    this.tx(() => {
      this.run('DELETE FROM github_claims WHERE login = ? OR expires_at <= ?', login, t);
      this.run('INSERT INTO github_claims (code_hash, login, limited, expires_at) VALUES (?,?,?,?)', hashToken(code), login, limited ? 1 : 0, t + minutes * 60);
    });
    return { github_login: login, code, expires_at: t + minutes * 60 };
  }

  /** Whose token a claim link shows ({ name } or, with GitHub sign-in, { github_login }), and until when; null once it's used or expired. */
  claimFor(code) {
    const h = hashToken(String(code)), t = now();
    return this.one('SELECT u.name, c.expires_at FROM token_claims c JOIN users u ON u.id = c.user_id WHERE c.code_hash = ? AND c.expires_at > ?', h, t)
      ?? this.one('SELECT login AS github_login, expires_at FROM github_claims WHERE code_hash = ? AND expires_at > ?', h, t) ?? null;
  }

  /** Begin signing in to GitHub for a GitHub claim link: a fresh `state` for the round trip (the latest start wins). */
  startGitHubClaim(code) {
    const h = hashToken(String(code));
    const row = this.one('SELECT login FROM github_claims WHERE code_hash = ? AND expires_at > ?', h, now());
    if (!row) throw new ApiError(410, 'this link has been used or has expired');
    const state = randomBytes(32).toString('base64url');
    this.run('UPDATE github_claims SET state_hash = ? WHERE code_hash = ?', hashToken(state), h);
    return { state, login: row.login };
  }

  /**
   * Finish it, as `gh` ({ login, id, emails }: what GitHub said about whoever signed in). Only
   * the link's own GitHub account gets a token; anyone else is refused and the link stays
   * good. The account is the one tied to that GitHub id; else one of that name (an email,
   * on a server with email usernames) not yet tied to GitHub, now tied; else a new one. On
   * an email server, a tied account follows its GitHub email: renamed if it changed.
   * Returns { name, token, created, renamed_from }.
   */
  finishGitHubClaim(state, gh) {
    return this.tx(() => {
      const row = this.one('SELECT code_hash, login, limited, expires_at FROM github_claims WHERE state_hash = ?', hashToken(String(state)));
      if (!row || row.expires_at <= now()) throw new ApiError(410, 'this link has been used or has expired');
      if (String(gh.login ?? '').toLowerCase() !== row.login) {
        throw new ApiError(403, `this link is for the GitHub account ${row.login}, and you signed in to GitHub as ${gh.login}`);
      }
      const id = Number(gh.id);
      if (!Number.isSafeInteger(id) || id <= 0) throw new ApiError(502, "GitHub didn't say who you are");
      const want = this.usernames === 'email' ? this.githubEmail(gh.emails) : this.normalizeUsername(row.login);
      const cols = 'SELECT id, name, is_admin, claims_only, github_id, oidc_sub FROM users';
      let u = this.one(`${cols} WHERE github_id = ?`, id);
      let created = false, renamed = null;
      if (u) {
        if (this.usernames === 'email' && u.name !== want) {
          if (this.one('SELECT 1 AS x FROM users WHERE name = ?', want)) throw new ApiError(409, `${want} already belongs to another account here; ask an admin`);
          this.run('UPDATE users SET name = ? WHERE id = ?', want, u.id);
          [renamed, u.name] = [u.name, want];
        }
      } else {
        u = this.one(`${cols} WHERE name = ?`, want);
        if (u?.github_id != null) throw new ApiError(409, `${want} belongs to another GitHub account; ask an admin`);
        if (u && (u.is_admin || u.claims_only)) throw new ApiError(409, `${want} is an ${u.is_admin ? 'admin' : 'claims-only'} account, which a claim link can't take over`);
        // Someone who signs in through single sign-on has an account of that name: that's who it
        // is, whoever owns the same name on GitHub. They make their token on Account instead.
        if (u?.oidc_sub != null) throw new ApiError(409, `${want} signs in with single sign-on; sign in there and make your token on the Account page`);
        if (u) this.run('UPDATE users SET github_id = ? WHERE id = ?', id, u.id);
        else {
          this.createUser(want, false, { githubId: id });
          u = this.one(`${cols} WHERE name = ?`, want);
          created = true;
        }
      }
      if (row.limited && (u.is_admin || u.claims_only)) throw new ApiError(403, `a claims-only token can't make links for '${u.name}'`);
      this.run('DELETE FROM github_claims WHERE code_hash = ?', row.code_hash);
      return { name: u.name, token: this.resetToken(u.name), created, renamed_from: renamed };
    });
  }

  /**
   * The email a GitHub account gets here: verified, at an allowed domain (if any are set),
   * its primary one if that qualifies, else the first alphabetically, so it's the same every time.
   */
  githubEmail(emails = []) {
    const domains = this.emailDomains;
    const ok = (Array.isArray(emails) ? emails : []).filter((e) => e?.verified && typeof e.email === 'string')
      .map((e) => ({ email: e.email.trim().toLowerCase(), primary: !!e.primary }))
      .filter((e) => !domains.length || domains.includes(e.email.split('@').pop()))
      .sort((a, b) => b.primary - a.primary || (a.email < b.email ? -1 : 1));
    if (!ok.length) throw new ApiError(403, `your GitHub account has no verified email${domains.length ? ` at ${domains.join(' or ')}` : ''}`);
    return this.normalizeUsername(ok[0].email);
  }

  /** Use a claim link, once: the user's new token, which replaces their old one. 410 if it's used or expired. */
  claimToken(code) {
    return this.tx(() => {
      const c = this.one('SELECT c.user_id, c.expires_at, u.name FROM token_claims c JOIN users u ON u.id = c.user_id WHERE c.code_hash = ?', hashToken(String(code)));
      if (!c || c.expires_at <= now()) throw new ApiError(410, 'this link has been used or has expired');
      this.run('DELETE FROM token_claims WHERE code_hash = ?', hashToken(String(code)));
      return { name: c.name, token: this.resetToken(c.name) };
    });
  }

  userForToken(token) { return this.one('SELECT * FROM users WHERE token_hash = ?', hashToken(token)); }

  userForMaintenanceToken(token) { return this.one('SELECT * FROM users WHERE maintenance_hash = ?', hashToken(token)); }

  maintenanceToken(userId, revoke = false) {
    const token = revoke ? null : 'hm_' + randomBytes(32).toString('base64url');
    this.run('UPDATE users SET maintenance_hash = ? WHERE id = ?', token && hashToken(token), userId);
    return revoke ? { revoked: true } : { token };
  }

  // --- single sign-on ------------------------------------------------------------
  /**
   * The account for someone who signed in through the OIDC provider, made the first time.
   * `who`: { issuer, sub, email, emailVerified, username, admin }. Found by issuer and
   * subject (the provider's id for them, which never changes); else, with email usernames,
   * an account of that email not yet tied to SSO (a claims-only one never), now tied; else
   * a new one, an admin if `admin` says so (only then: a provider's claims changing later
   * neither promotes nor demotes anyone). With email usernames a tied account follows the
   * provider's email, renamed if it changed. Records the sign-in. Returns the user row.
   */
  ssoSignIn(who) {
    const email = who.email && who.emailVerified !== false ? String(who.email).trim().toLowerCase() : null;
    return this.tx(() => {
      const cols = 'SELECT * FROM users';
      let u = this.one(`${cols} WHERE oidc_issuer = ? AND oidc_sub = ?`, who.issuer, who.sub);
      const byEmail = this.usernames === 'email';
      if (byEmail && !email) throw new ApiError(403, "your sign-in didn't include a verified email address, which this server uses as your username; ask an admin");
      if (u) {
        if (byEmail && u.name !== this.normalizeUsername(email)) {
          const want = this.normalizeUsername(email);
          if (this.one('SELECT 1 AS x FROM users WHERE name = ?', want)) throw new ApiError(409, `${want} already belongs to another account here; ask an admin`);
          this.run('UPDATE users SET name = ? WHERE id = ?', want, u.id);
        }
      } else if (byEmail && (u = this.one(`${cols} WHERE name = ?`, this.normalizeUsername(email)))) {
        if (u.oidc_sub != null) throw new ApiError(409, `${u.name} belongs to another sign-in; ask an admin`);
        if (u.claims_only) throw new ApiError(409, `${u.name} is a claims-only account, which can't sign in`);
        this.run('UPDATE users SET oidc_issuer = ?, oidc_sub = ? WHERE id = ?', who.issuer, who.sub, u.id);
      } else {
        const name = byEmail ? this.normalizeUsername(email) : this.freeUsername(who.username || email || '');
        this.createUser(name, !!who.admin);
        this.run('UPDATE users SET oidc_issuer = ?, oidc_sub = ? WHERE name = ?', who.issuer, who.sub, name);
        u = this.one(`${cols} WHERE name = ?`, name);
      }
      this.run('UPDATE users SET email = ?, last_sso_at = ? WHERE id = ?', email, now(), u.id);
      return this.one(`${cols} WHERE id = ?`, u.id);
    });
  }

  /** A handle for someone new, from their provider username or email: the part before any @, cleaned to the rule, unique. */
  freeUsername(from) {
    let base = String(from).split('@')[0].toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^[^a-z0-9]+|-+$/g, '').slice(0, 36) || 'user';
    if (!USERNAME_RULES.name.re.test(base)) base = 'user';
    for (let i = 1; i < 1000; i++) {
      const name = i === 1 ? base : `${base}-${i}`;
      if (!this.one('SELECT 1 AS x FROM users WHERE name = ?', name)) return name;
    }
    throw new ApiError(409, 'no free username; ask an admin');
  }

  /** A signed-in browser's session: its id, for the cookie (the table keeps only its hash). */
  createSession(userId, hours) {
    const id = randomBytes(32).toString('base64url');
    const t = now();
    this.run('DELETE FROM sessions WHERE expires_at <= ?', t);
    this.run('INSERT INTO sessions (id_hash, user_id, expires_at) VALUES (?,?,?)', hashToken(id), userId, t + hours * 3600);
    return id;
  }

  /** The user a session cookie belongs to, or null (unknown or expired). */
  sessionUser(id) {
    if (!id) return null;
    return this.one('SELECT u.* FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.id_hash = ? AND s.expires_at > ?', hashToken(String(id)), now()) ?? null;
  }

  endSession(id) { if (id) this.run('DELETE FROM sessions WHERE id_hash = ?', hashToken(String(id))); }

  listUsers() {
    return this.all('SELECT name, is_admin, claims_only, github_id, oidc_sub, last_sso_at, created_at FROM users ORDER BY name')
      .map(({ github_id, oidc_sub, last_sso_at, ...u }) => ({ ...u, is_admin: !!u.is_admin, claims_only: !!u.claims_only,
        ...(github_id != null ? { github_id } : {}), ...(oidc_sub != null ? { sso: true, last_sso_at } : {}) }));
  }

  deleteUser(name) {
    name = String(name ?? '').trim().toLowerCase();
    this.tx(() => {
      const u = this.one('SELECT id, is_admin FROM users WHERE name = ?', name);
      if (!u) throw new ApiError(404, 'no such user');
      // They read their teams' own pages (an admin: every team's), share links included: as
      // when a member leaves, those links are replaced. Their own pages go with them.
      if (u.is_admin) for (const { id } of this.all("SELECT id FROM artifacts WHERE visibility = 'team' AND owner_id <> ?", u.id)) this.replaceShare(id);
      else for (const { team_id: teamId } of this.all('SELECT team_id FROM team_members WHERE user_id = ?', u.id)) this.#replaceTeamShares(teamId);
      for (const { id } of this.all('SELECT id FROM artifacts WHERE owner_id = ?', u.id)) this.updateIndex(id);
      this.run('DELETE FROM page_data WHERE reader = ?', `u${u.id}`);
      this.run('DELETE FROM users WHERE id = ?', u.id);
    });
    this.changed({ access: 'all' });
  }

  // --- artifact lookup ---------------------------------------------------------
  /**
   * Every page a name may mean, best first: the one resolver behind URLs, wikilinks,
   * Markdown links, backlinks and the graph. The page of that exact name, else with .html,
   * .md or .ipynb added (so /trip-plan finds trip-plan.html); the same ignoring case (so
   * [[Weekly Review]] finds Weekly-Review.md); for a bare name, notes of that file name
   * wherever they live, shortest path first (Quartz: [[Backlinks]] finds
   * plugins-Backlinks.md; never for a name with an extension, so /pages/x.html can't land on
   * some other page called x); last, notes with it among their aliases ([[WR]] finds Weekly
   * Review). A wikilink's folder path ("plugins/Backlinks") means that path's page first,
   * then its bare name. A folder's name also means its index note ([[features]] finds
   * features/index.md, as when sync named it features.md). Rows are light (id, slug,
   * owner_id, state, visibility): which of them a viewer gets is up to the caller.
   */
  candidates(name) { return candidateLists(this, [name])[0]; }

  // The write path ranks every possible target, including private and trashed
  // pages. Choose the first *currently readable* one, exactly as linkTarget
  // does. Keep missing links (null) distinct from names absent from the index.
  linkTargets(ids, viewerId) {
    const [where, args] = this.access(viewerId).pageFilter();
    const pages = new Map(ids.map(id => [id, new Map()]));
    for (let i = 0; i < ids.length; i += 90) {
      const part = ids.slice(i, i + 90);
      const rows = this.all(`SELECT l.from_id, l.to_slug, (
        SELECT a.slug FROM link_targets t JOIN artifacts a ON a.id = t.target_id
        WHERE t.from_id = l.from_id AND t.to_slug = l.to_slug AND ${where}
        ORDER BY t.rank LIMIT 1
      ) AS slug FROM links l WHERE l.from_id IN (${part.map(() => '?').join(',')})`, ...args, ...part);
      for (const r of rows) pages.get(r.from_id).set(r.to_slug, r.slug);
    }
    return pages;
  }

  /**
   * The best of the pages a name may mean that `ok` allows, preferring pages that aren't
   * trashed (an owner can still reach their own trashed page by its name); a light row, or null.
   */
  pick(name, ok = () => true) {
    const c = this.candidates(name).filter(ok);
    return c.find((a) => a.state === ACTIVE) ?? c[0] ?? null;
  }

  /** The type pages this viewer can read, by name: users' own page types (see types.js). */
  typePages(viewerId) {
    const [where, args] = this.access(viewerId).pageFilter();
    return this.all(`${SELECT} WHERE a.is_type = 1 AND ${where} ORDER BY a.slug`, ...args);
  }

  /** A page by name, for reading: the best one this viewer can see (see pick). */
  readable(name, viewerId) { return this.#readable(name, this.access(viewerId)); }

  #readable(name, viewer) {
    // A visible exact active address wins before aliases. A miss must still
    // try old addresses, differently cased names and visible alternatives.
    if (PAGE_EXT_RE.test(name)) {
      const [visible, args] = viewer.pageFilter();
      const exact = this.one(`${SELECT} WHERE a.slug = ? AND ${visible}`, name, ...args);
      if (exact) return exact;
    }
    const a = name.includes('/') ? this.address(name) : this.pick(name, (x) => viewer.page(x).read);
    if (!a || !viewer.page(a).read) throw new ApiError(404, 'no such artifact');
    return this.one(`${SELECT} WHERE a.id = ?`, a.id);
  }

  /** Only address matches, including old addresses; no basename or frontmatter aliases. */
  address(name) {
    for (const path of [name, `${name}.html`, `${name}.md`, `${name}.ipynb`]) {
      const a = this.one(`${CANDIDATE} WHERE a.slug = ? COLLATE NOCASE`, path)
        ?? this.one(`${CANDIDATE} JOIN page_addresses pa ON pa.artifact_id = a.id WHERE pa.path = ?`, path);
      if (a) return a;
    }
    return null;
  }

  artifactById(id) { return this.one('SELECT * FROM artifacts WHERE id = ?', id); }
  userName(id) { return this.one('SELECT name FROM users WHERE id = ?', id)?.name ?? null; }

  issueRoomTicket(nonce, expires, nowSeconds) {
    this.tx(() => {
      this.run('DELETE FROM room_tickets WHERE expires_at < ?', nowSeconds);
      this.run('INSERT INTO room_tickets (nonce, expires_at) VALUES (?, ?)', nonce, expires);
    });
  }

  consumeRoomTicket(nonce, nowSeconds) {
    return this.run('DELETE FROM room_tickets WHERE nonce = ? AND expires_at >= ?', nonce, nowSeconds).changes > 0;
  }

  /** A page by name, whoever can see it: for tests and scripts. */
  find(name, { exact = false } = {}) {
    const a = exact ? this.address(name) : this.pick(name);
    return a ? this.one(`${SELECT} WHERE a.id = ?`, a.id) : undefined;
  }

  /**
   * A page by its exact name, for changing it: writes never guess, so DELETE .../backlinks
   * can't trash plugins-Backlinks.md. A name that only another page answers to is a 404
   * that says which page that is.
   */
  exact(slug, userId) { return this.#exact(slug, this.access(userId)); }

  #exact(slug, viewer) {
    const a = this.#currentPage(slug);
    if (a && viewer.page(a).read) return a;
    const near = a ? null : this.pick(slug, (x) => viewer.page(x).read);
    throw new ApiError(404, near ? `no page is named '${slug}'; did you mean '${near.slug}'?` : 'no such artifact');
  }

  /** Pages (visible to this viewer) whose links go to page `a`: links resolved as for the graph. */
  backlinks(a, viewerId) {
    const { nodes, edges } = this.graph(viewerId, { views: false });
    return graphIndex(nodes, edges).incoming(a.id)
      .sort((x, y) => (x.title < y.title ? -1 : x.title > y.title ? 1 : x.id - y.id))
      .map(({ slug, title, url }) => ({ slug, title, url }));
  }

  /** A page by its exact name that this user owns (see exact). */
  owned(slug, userId) {
    const a = this.exact(slug, userId);
    if (!this.access(userId).owns(a)) throw new ApiError(403, `'${a.slug}' belongs to ${a.owner}`);
    return a;
  }

  // --- writes ----------------------------------------------------------------------
  // Grants follow page and account IDs through moves, renames and token changes.
  // Only the owner can see the roster. Never return credentials or account details.
  collaborators(userId, slug) {
    const page = this.owned(slug, userId);
    return this.all('SELECT u.name, c.role FROM collaborators c JOIN users u ON u.id = c.user_id'
      + ' WHERE c.artifact_id = ? ORDER BY u.name', page.id);
  }

  setCollaborator(userId, slug, name, role) {
    const page = this.owned(slug, userId);
    if (!this.access(userId).page(page).manage) throw new ApiError(409, 'only active private pages can be shared with named collaborators');
    if (!ROLES.includes(role)) throw new ApiError(400, `role must be one of ${ROLES.join(', ')}`);
    const user = this.collaboratorAccount(name);
    if (user.id === userId) throw new ApiError(400, 'the owner already has access');
    this.tx(() => {
      const was = this.one('SELECT role FROM collaborators WHERE artifact_id = ? AND user_id = ?', page.id, user.id)?.role;
      this.run('INSERT INTO collaborators (artifact_id, user_id, role, grant_id) VALUES (?, ?, ?, ?)'
        + ' ON CONFLICT (artifact_id, user_id) DO UPDATE SET role = excluded.role', page.id, user.id, role, randomBytes(16).toString('hex'));
      this.notifications.invited(page, user.id, userId, role, was);
    });
    this.changed({ access: page.id });
    return { name: user.name, role };
  }

  /**
   * Usernames to suggest while inviting someone to a page. The full list of accounts is for
   * admins, so anyone else is offered only people they can already see: members of their
   * teams, owners of pages they can read and people they have invited before.
   */
  invitees(user, slug, text) {
    const page = this.owned(slug, user.id);
    if (!this.access(user.id).page(page).manage) throw new ApiError(409, 'only active private pages can be shared with named collaborators');
    const q = String(text ?? '').trim().toLowerCase();
    if (!q) return [];
    const like = q.replace(/[!%_]/g, '!$&');
    const [readable, args] = this.access(user.id).pageFilter();
    const known = user.is_admin ? ['', []] : [` AND (u.id IN (SELECT m.user_id FROM team_members m JOIN team_members mine ON mine.team_id = m.team_id WHERE mine.user_id = ?)
      OR u.id IN (SELECT c.user_id FROM collaborators c JOIN artifacts o ON o.id = c.artifact_id WHERE o.owner_id = ?)
      OR EXISTS (SELECT 1 FROM artifacts a WHERE a.owner_id = u.id AND ${readable}))`, [user.id, user.id, ...args]];
    return this.all(`SELECT u.name FROM users u WHERE u.claims_only = 0 AND u.id <> ? AND u.name LIKE ? ESCAPE '!'
      AND u.id NOT IN (SELECT user_id FROM collaborators WHERE artifact_id = ?)${known[0]}
      ORDER BY CASE WHEN u.name LIKE ? ESCAPE '!' THEN 0 ELSE 1 END, u.name LIMIT 8`,
    user.id, `%${like}%`, page.id, ...known[1], `${like}%`).map((r) => r.name);
  }

  collaboratorAccount(name) {
    if (typeof name !== 'string' || !name.trim()) throw new ApiError(400, 'give an existing username');
    // Look up existing accounts even if the deployment has since changed its username rules.
    const user = this.one('SELECT id, name FROM users WHERE name = ? AND claims_only = 0', name.trim().toLowerCase());
    if (!user) throw new ApiError(404, 'no such user');
    return user;
  }

  revokeCollaborator(userId, slug, name) {
    const page = this.owned(slug, userId);
    const user = this.collaboratorAccount(name);
    this.tx(() => {
      if (!this.run('DELETE FROM collaborators WHERE artifact_id = ? AND user_id = ?', page.id, user.id).changes) {
        throw new ApiError(404, 'no such collaborator');
      }
      if (page.kind === 'skill') this.skills.restrictUser(user.id, page.id);
      this.notifications.uninvited(page, user.id);
    });
    this.changed({ access: page.id });
    return { revoked: user.name };
  }

  markReviewed(userId, slug, version) {
    const page = this.exact(slug, userId);
    if (!this.access(userId).page(page).reviewer) throw new ApiError(403, 'only invited commenters and editors can mark a page reviewed');
    if (!Number.isSafeInteger(version) || version < 1) throw new ApiError(400, 'give a positive version number');
    if (version !== page.latest_version) throw new ApiError(409, `this page is now at v${page.latest_version}, reload before marking it reviewed`);
    this.run('UPDATE collaborators SET reviewed_version = ? WHERE artifact_id = ? AND user_id = ?', version, page.id, userId);
    return { slug: page.slug, reviewed_version: version };
  }

  #uploadAddress(slug, { visibility, newVisibility }) {
    validatePath(slug);
    if (this.oldAddress(slug)) throw new ApiError(409, 'this address has moved; fetch the current page address before publishing');
    if (visibility != null && !VISIBILITIES.includes(visibility)) {
      throw new ApiError(400, `visibility must be one of ${VISIBILITIES.join(', ')}`);
    }
    if (newVisibility != null && !['private', 'team-or-private'].includes(newVisibility)) {
      throw new ApiError(400, 'new_visibility must be private or team-or-private');
    }
  }

  // Publishing and previewing a destination must use the same name resolution,
  // permissions, team defaults, visibility transitions and version checks.
  #destination(userId, slug, a, { visibility, newVisibility, team, base, create }) {
    // Create-only callers require a new page, even when the user owns the existing one.
    if (a && create) throw new ApiError(409, `'${slug}' already exists; pick another name`);
    const viewer = this.access(userId);
    const access = a && viewer.page(a);
    if (a && !access.edit) {
      if (access.role) throw new ApiError(403, 'you need editor access on this page');
      throw new ApiError(409, `'${slug}' is taken${access.read ? ` by ${a.owner}` : ''}; pick another file name`);
    }
    const near = a ? null : slug.includes('/') ? this.address(slug) : this.pick(slug, (x) => x.state === ACTIVE && viewer.page(x).read);
    if (near) {
      if (!viewer.page(near).read) throw new ApiError(409, `'${slug}' is taken; pick another file name`);
      throw new ApiError(409, `no page is named '${slug}', but '${near.slug}' answers to that name: did you mean '${near.slug}'? `
        + 'Upload to that name to add a version, or pick another name for a new page');
    }
    if (a && !access.owner && visibility != null && visibility !== a.visibility) {
      throw new ApiError(403, `only ${a.owner} can change the visibility of '${slug}'`);
    }
    // A new page in a team's folder is that team's to make, and starts as its page.
    const home = a ? null : this.folderTeam(slug);
    if (home && !this.teamIds(userId).has(home.team_id)) {
      throw new ApiError(403, `'${home.path}/' is the ${home.team} team's folder: only its members add pages there`);
    }
    // The team is the owner's to set, to one they're in ('' for none); kept when not given.
    let teamId = a ? a.team_id : home?.team_id ?? null;
    let teamName = a ? a.team : home?.team ?? null;
    if (team != null && a && !access.owner) {
      if (String(team).trim().toLowerCase() !== (a.team ?? '')) throw new ApiError(403, `only ${a.owner} can change the team of '${slug}'`);
    } else if (team != null) {
      const selected = String(team).trim() === '' ? null : this.#memberTeam(userId, team);
      teamId = selected?.id ?? null;
      teamName = selected?.name ?? null;
    }
    let vis = visibility ?? a?.visibility ?? (home?.team_only ? 'team' : DEFAULT_VISIBILITY);
    if (!a && newVisibility != null) vis = newVisibility === 'team-or-private' && teamId != null ? 'team' : 'private';
    if (vis === 'team' && teamId == null) {
      if (visibility === 'team') throw new ApiError(400, `say which team may read '${slug}': ?team=NAME (X-Team), one you're in`);
      vis = 'private'; // it was its team's alone, and now has none
    }
    // Zero is create-only. A positive base is an edit even if the page was purged.
    if (base != null && base !== (a?.latest_version ?? 0)) {
      throw this.#versionConflict(slug, base, a?.latest_version ?? null);
    }
    const state = transition(a ? a.state : NONE, a ? 'update' : 'create');
    return { state, vis, teamId, teamName, access };
  }

  #versionConflict(slug, base, latest) {
    let message;
    if (latest == null) message = `'${slug}' does not exist. Cannot update from v${base}.`;
    else if (base === 0) message = `'${slug}' already exists at v${latest}. Pick another name to create a new page.`;
    else message = `'${slug}' is at v${latest} now, but you started from v${base}. `
      + `Review the changes (diff ${base} ${latest}) before publishing again`;
    return new ApiError(409, message, { code: 'version_conflict', base_version: base, latest_version: latest });
  }

  #uploadCheck(access, ...parts) {
    // A plan belongs to the exact invitation that produced it. Keep existing
    // checks unchanged for owners, teams, public edits and asset uploads.
    if (access?.grantId) parts.push(access.grantId, access.role);
    return createHmac('sha256', this.visitorSecret).update(JSON.stringify(['upload', ...parts])).digest('base64url');
  }

  // A version number starts over if someone purges the page and reuses
  // the name. The random share ID also changes on revocation and recreation.
  #bundleCheck(a, viewerId, version, access = this.access(viewerId).page(a)) {
    return this.#uploadCheck(access, 'bundle-patch', viewerId, a.id, a.slug, a.share_id, version, a.visibility, a.team_id);
  }

  #pagePlan(userId, slug, kind, a, { vis, teamId, teamName, access }) {
    const base = a?.latest_version ?? 0;
    return {
      path: slug, kind, base, next_version: base + 1, visibility: vis, team: teamName,
      check: this.#uploadCheck(access, userId, kind, slug, a?.id, a?.created_at, base, a?.visibility, a?.team_id, vis, teamId, teamName),
    };
  }

  /** Read only. The check is a precondition, never a substitute for authorization. */
  planUpload(userId, { kind, path } = {}, options = {}) {
    if (typeof path !== 'string') throw new ApiError(400, 'a file needs a path');
    if (kind === 'asset') return this.#assetPlan(userId, this.#assetDestination(userId, path));
    if (kind !== 'page' && kind !== 'bundle') throw new ApiError(400, 'kind must be page, bundle or asset');
    if (kind === 'bundle' && !/\.html?$/i.test(path)) throw new ApiError(400, 'give the folder an HTML page name ending in .html');
    this.#uploadAddress(path, options);
    const a = this.#currentPage(path);
    return this.#pagePlan(userId, path, kind, a, this.#destination(userId, path, a, options));
  }

  #currentPage(slug) { return this.one(`${SELECT} WHERE a.slug = ?`, slug); }

  /** Upload a page or folder. The server derives version-specific metadata for other operations. */
  putVersion(userId, slug, doc, options = {}) {
    return this.#commitVersion(userId, slug, options, () => ({ page: this.#currentPage(slug), doc }));
  }

  // Called inside the first run's transaction. A failed link rolls back the
  // source, its index and its publication event along with the run.
  archiveSkill(userId, slug, doc) {
    const options = { visibility: 'private', team: '', create: true, kind: 'skill', note: 'Built-in HTML Server skill used for a run' };
    // The page is always new, so there are no live edits to save first.
    return this.#appendVersion(userId, slug, options, () => ({ page: this.#currentPage(slug), doc }), undefined, true);
  }

  /** A sync may rename the same page in case only. Resolve the old name and change it atomically. */
  syncVersion(userId, slug, doc, sync, options = {}) {
    return this.#commitVersion(userId, slug, options, () => {
      let page = this.#currentPage(slug);
      if (!page && sync.renameFrom != null) {
        const old = this.owned(sync.renameFrom, userId);
        if (!this.sameName(old.slug, slug)) throw new ApiError(400, `'${old.slug}' can only be renamed in case, e.g. to '${old.slug.toLowerCase()}'`);
        this.run('UPDATE artifacts SET slug = ? WHERE id = ?', slug, old.id);
        page = this.#currentPage(slug);
      }
      return { page, doc, sync, basePath: sync.currentBase ? slug : undefined };
    });
  }

  /** The renderer supplies the resolved template pin alongside its generated HTML. */
  putTypedVersion(userId, slug, { doc, typePin }, options = {}) {
    return this.#commitVersion(userId, slug, options, () => ({ page: this.#currentPage(slug), doc, typePin }));
  }

  patchPage(userId, slug, { base_version: base, base_check: sourceCheck, note, edits, dry_run }) {
    if (!Number.isSafeInteger(base) || base < 1) throw new ApiError(400, 'give a positive base_version');
    return this.#commitVersion(userId, slug, { base, note, sourceCheck }, () => ({
      page: this.editable(slug, userId), sourceEdit: { edits, dry_run },
    }));
  }

  /** Check and apply edits only after the shared destination and base checks. */
  patchBundle(userId, slug, { base, check, changes, dryRun, note, made, category }) {
    if (!Number.isSafeInteger(base) || base < 1) throw new ApiError(400, 'give the positive base_version from list_bundle_files');
    return this.#commitVersion(userId, slug, { base, note, made, category }, () => ({
      page: this.editable(slug, userId), edit: { check, changes, dryRun },
    }));
  }

  #bundleEdit(page, userId, previous, { check, changes, dryRun }, access) {
    if (check !== undefined && check !== this.#bundleCheck(page, userId, previous.n, access)) {
      throw new ApiError(409, 'the page, editor or sharing changed. Check the destination and access before editing again',
        { code: 'snapshot_conflict', latest_version: page.latest_version });
    }
    const patch = previous.planEdit(changes);
    if (dryRun) return { preview: { ...patch.summary, dry_run: true, latest_version: previous.n } };
    return { doc: patch.entry ?? previous.source, title: patch.entry ? undefined : page.title,
      basePath: previous.basePath, typePin: previous.typePin, patch };
  }

  saveLiveVersion(userId, slug, doc, { id, gen, state, base, note }) {
    return this.#commitVersion(userId, slug, { base, note }, () => {
      const page = this.#currentPage(slug);
      if (!page || page.id !== id || page.state !== ACTIVE || page.source
          || !this.one('SELECT 1 AS ok FROM live_drafts WHERE artifact_id = ? AND gen = ?', id, gen)) {
        throw new ApiError(409, 'this note or its draft has been replaced');
      }
      return { page, doc, draft: { state, gen } };
    });
  }

  approveUpdate(userId, slug, proposalId) {
    return this.#commitVersion(userId, slug, {}, () => {
      const proposal = this.maintenance.pending(userId, slug, proposalId, { approving: true });
      const { page, source, summary, base_version: base } = proposal;
      const previous = this.readVersion(page, base);
      return { page, doc: source, previous, basePath: previous.basePath, typePin: previous.typePin,
        proposal, base, note: summary };
    });
  }

  /** Append the selected version with its own links, template and files, even if it was standalone. */
  restoreVersion(userId, slug, n) {
    return this.#commitVersion(userId, slug, {}, () => {
      const page = this.editable(slug, userId);
      const version = this.readVersion(page, n);
      return { page, doc: version.source, basePath: version.basePath, typePin: version.typePin, inherit: version,
        note: `restored from v${version.n}` };
    });
  }

  /** A private copy starts at v1 in its new location, with the original's latest files and template. */
  duplicate(userId, slug, to) {
    return this.#commitVersion(userId, to, { visibility: 'private', create: true }, () => {
      const a = this.readable(slug, userId);
      if (a.state !== ACTIVE) throw new ApiError(409, 'restore the page before copying it');
      const [was, will] = [a.slug, to].map((s) => (s.match(PAGE_EXT_RE)?.[0] || '').toLowerCase());
      if (was !== will && !(was === '' && /^\.html?$/.test(will))) throw new ApiError(400, `a copy keeps the file extension: name it like '${a.slug.split('/').at(-1)}'`);
      const version = this.readVersion(a);
      return { page: this.#currentPage(to), doc: version.source, typePin: version.typePin, inherit: version,
        kind: isMarkdown(slug) ? a.kind : undefined,
        note: `copied from ${a.slug} v${version.n}` };
    });
  }

  /**
   * Publish a version. Unsaved live edits to the page go first, as a version of their own, so
   * whoever publishes from a base hears that the page changed. Only a publish that may happen
   * saves them: one that is refused, or only previews, leaves them where they are.
   */
  #commitVersion(userId, slug, options, prepare) {
    let live = null;
    const beforeWriting = (page) => {
      if (!page || !this.liveEdits?.unsaved(page)) return;
      live = page;
      throw new Error('unsaved live edits go first'); // undoes this attempt
    };
    try { return this.#appendVersion(userId, slug, options, prepare, beforeWriting); } catch (e) {
      if (!live) throw e;
    }
    this.liveEdits.flush(live);
    return this.#appendVersion(userId, slug, options, prepare); // checked again, against that version
  }

  // Resolve the exact inputs under the same transaction as the write. Only the
  // operation above can supply a draft, proposal or version to inherit from.
  // `beforeWriting` runs once the publish is allowed and valid, and may stop it.
  // `inTransaction`: the caller already has one open, which this version joins.
  #appendVersion(userId, slug, options, prepare, beforeWriting, inTransaction = false) {
    let audienceChanged, navigation;
    const write = () => {
      this.#uploadAddress(slug, options);
      const { uploadCheck, bundle, made } = options;
      const change = prepare();
      const { page: a, sync = {}, proposal, draft, base = options.base, note = options.note ?? '',
        previous = a && this.readVersion(a) } = change;
      const destination = this.#destination(userId, slug, a, { ...options, base });
      if (uploadCheck != null && this.#pagePlan(userId, slug, bundle ? 'bundle' : 'page', a, destination).check !== uploadCheck) {
        throw new ApiError(409, 'the destination, version or audience changed. Review this file before uploading again');
      }
      const { access } = destination;
      if (options.sourceCheck != null && (!a || options.sourceCheck !== this.#bundleCheck(a, userId, a.latest_version, access))) {
        throw new ApiError(409, 'the page, editor or sharing changed. Read the page again before editing',
          { code: 'snapshot_conflict', latest_version: a?.latest_version });
      }
      if (change.sync && access && !access.sync) {
        throw new ApiError(403, 'only the owner can change the sync source or address');
      }
      const content = change.edit ? this.#bundleEdit(a, userId, previous, change.edit, access)
        : change.sourceEdit ? previous.patchSource(change.sourceEdit) : change;
      if (content.preview) return content.preview;
      const { doc: input, typePin, basePath, inherit = previous, title = options.title, patch, kind = options.kind } = content;
      const doc = Buffer.isBuffer(input) ? input : Buffer.from(input);
      const text = content.text ?? doc.toString('utf8');
      const sameSource = sync.source && a?.source === sync.source && a.path === sync.path;
      const authoredPath = basePath || (sameSource ? previous.basePath : slug.includes('/') ? slug : sync.path ?? a?.path ?? slug);
      if (kind != null && (!isMarkdown(slug) || !(isInstruction(kind) || kind === 'document' || kind === 'markdown'))) {
        throw new ApiError(400, 'use kind=document, prompt, skill or markdown with a .md or .markdown page');
      }
      if (kind && a && a.kind !== kind && !(access.owner && a.kind === 'markdown')) {
        throw new ApiError(409, 'only the owner can turn a note into a document, prompt or skill, and that choice is permanent');
      }
      const meta = pageMeta(slug, text, { path: authoredPath, root: publishedRoot(authoredPath, sync.path ?? a?.path), kind: kind ?? a?.kind });
      if (isInstruction(meta.kind) && (!text.trim() || text.includes('\0') || !Buffer.from(text).equals(doc))) {
        throw new ApiError(400, 'a prompt or skill needs nonempty UTF-8 text');
      }
      const grants = this.#versionGrants(a, access, meta.assets, !!proposal);
      if (made !== undefined) this.#checkedMade(made);
      beforeWriting?.(a);
      const namesBefore = a ? this.namesOf(a.id) : [];
      const t = now();
      const { id, n, title: nextTitle } = this.#advancePage(a, userId, slug, destination, meta, title, t);
      if (a && (a.visibility !== destination.vis || a.team_id !== destination.teamId)) audienceChanged = id;
      if (audienceChanged && a.kind === 'skill') this.skills.restrictPage(id);
      Version.append(this, id, n, { source: doc, text, note, at: t, author: userId, basePath: authoredPath, typePin, bundle, inherit, patch });
      if (a) {
        this.maintenance.published(id, n, proposal);
        this.notifications.published(a, destination.vis, n, userId);
      }
      this.emit({ type: 'page.published', page: id, version: n, by: userId, created: !a, note });
      if (draft) this.saveLiveDraft(id, { ...draft, base: n, unsaved: false, by: userId });
      const index = this.#indexVersion(a, id, slug, text, meta, {
        previous, original: content.original, authoredPath, sync, grants, namesBefore, choice: options.category,
      });
      if (a && !audienceChanged && !change.sync && a.slug === slug && a.title === nextTitle
          && a.state === destination.state && a.kind === meta.kind) navigation = index;
      if (made !== undefined) this.#writeMade(id, n, made);
      this.setSetting('links_upto', String(t));
      if (patch) return { ...patch.summary, version: n, latest_version: n, url: pageUrl(slug), visibility: destination.vis };
      return { slug, latest_version: n, visibility: destination.vis, team: destination.teamName };
    };
    const result = inTransaction ? write() : this.tx(write);
    if (!result.dry_run) this.changed({ access: audienceChanged, ...navigation });
    return result;
  }

  #versionGrants(a, access, assets, proposed) {
    const grants = [];
    for (const name of assets) {
      if (!a || (access.owner && !proposed)) { grants.push(name); continue; }
      const asset = this.asset(name, { data: false });
      if (asset?.owner_id !== a.owner_id) continue;
      // An editor adds no reader to a file: the page shows it already, or everyone may have it.
      // Reading it through another page (a team's) isn't leave to show it on this one.
      const shown = this.one('SELECT 1 AS ok FROM asset_grants WHERE artifact_id = ? AND name IN (?, ?)', a.id, name, asset.name);
      if (!shown && !this.canReadAsset(asset, null)) throw new ApiError(403, 'an editor cannot publish a private asset');
      // An invitation doesn't delegate the owner's right to share files.
      // Keep the existing reference or rely on the file's public page.
      if (access.grantAssets) grants.push(asset.name);
    }
    return grants;
  }

  #advancePage(a, userId, slug, { vis, teamId, state }, { title: htmlTitle, description, category, kind }, title, t) {
    let id, n;
    if (!a) {
      title = title || htmlTitle || slug;
      id = Number(this.one(
        'INSERT INTO artifacts (owner_id, slug, title, state, share_id, visibility, team_id, latest_version,'
        + ' created_at, updated_at, description, category, kind) VALUES (?,?,?,?,?,?,?,1,?,?,?,?,?) RETURNING id',
        userId, slug, title, state, randomBytes(12).toString('base64url'), vis, teamId,
        t, t, description, category, kind,
      ).id);
      n = 1;
    } else {
      ({ id } = a);
      n = a.latest_version + 1;
      title = title || htmlTitle || a.title;
      const updated = this.run('UPDATE artifacts SET title=?, state=?, visibility=?, team_id=?, latest_version=?, updated_at=?,'
        + ' description=?, category=?, kind=? WHERE id=? AND latest_version=?',
      title, state, vis, teamId, n, t, description, category, kind, id, a.latest_version);
      if (!updated.changes) throw this.#versionConflict(slug, a.latest_version, this.editable(slug, userId).latest_version);
      if (fewerReaders(a, vis, teamId)) this.replaceShare(id);
    }
    return { id, n, title };
  }

  #indexVersion(a, id, slug, text, meta, { previous, original, authoredPath, sync, grants, namesBefore, choice }) {
    const { description, body, category } = meta;
    const okfRole = (sync.okf ?? !!a?.okf) ? bundleRole(authoredPath, { type: meta.conceptType }) : '';
    this.run('DELETE FROM aliases WHERE artifact_id = ?', id);
    for (const al of meta.aliases ?? []) this.run('INSERT OR IGNORE INTO aliases (artifact_id, alias) VALUES (?, ?)', id, al);
    if (sync.source != null) this.run('UPDATE artifacts SET source = ? WHERE id = ?', sync.source, id);
    // A type page is a page type for as long as its latest version is one.
    const isType = meta.kind === 'html' && typeDefinition(text) ? 1 : 0;
    if (isType !== (a?.is_type ?? 0)) this.run('UPDATE artifacts SET is_type = ? WHERE id = ?', isType, id);
    if (sync.path != null) this.run('UPDATE artifacts SET path = ? WHERE id = ?', sync.path, id);
    this.run('UPDATE artifacts SET concept_type = ?, okf = ? WHERE id = ?', meta.conceptType ?? '', okfRole, id);
    // The bare name [[wikilinks]] find it by: what sync says, else the name without its
    // extension. Kept when not given, so a version from `put` or a restore keeps sync's.
    if (sync.nameKey || !a) this.run('UPDATE artifacts SET name_key = ? WHERE id = ?', (sync.nameKey || pageNameKey(slug)).toLowerCase(), id);
    const names = this.namesOf(id);
    const changedNames = !a || sync.renameFrom != null || JSON.stringify(namesBefore.sort()) !== JSON.stringify([...names].sort());
    const linksChanged = this.setLinks(id, meta.links, !changedNames);
    this.setAssetRefs(id, meta.assets);
    for (const name of grants) this.run('INSERT OR IGNORE INTO asset_grants VALUES (?, ?)', id, name);
    // A new page, or one answering to other names now, may be what other pages' links mean.
    if (changedNames) {
      const changed = [...namesBefore, ...names];
      this.resolveLinks(this.linkersOf(changed).filter((x) => x !== id), changed);
    }
    // Tags a page declares (HTML: its category; Markdown: frontmatter tags) follow
    // the page: newly declared ones are added, ones it stopped declaring are removed.
    // Tags added by hand, which the page never declared, are left alone.
    // Compare the declared category, not the owner's manually assigned one.
    // No need to extract links, search text and scripts from a second large page.
    const oldText = original ?? previous?.source.toString('utf8');
    const before = previous && (meta.kind === 'html' || meta.kind === 'sheet' ? htmlTags(oldText) : noteHeader(a.slug, oldText, a.kind));
    const add = meta.tags.filter((t) => !before?.tags.includes(t));
    const remove = before?.tags.filter((t) => !meta.tags.includes(t)) ?? [];
    const listed = this.siteCategories().map((c) => c.name);
    if (choice === undefined) this.#oneCategory(meta.tags, listed);
    const next = this.#writeTags(a ?? { id }, listed, { add, remove, choice, source: category === before?.category ? a.category : category, stored: category });
    this.index(id, `${description} ${body}`); // last: its aliases and tags are searchable
    const keepCatalog = !changedNames && a.category === next.category && a.okf === okfRole
      && a.concept_type === (meta.conceptType ?? '') && (a.tags_csv || '').split(',').sort().join(',') === next.tags.join(',');
    return { keepCatalog, relink: linksChanged ? id : undefined };
  }

  /** All moves are atomic, including a bulk selection. Old addresses remain reserved. */
  movePages(userId, entries, sync = null) {
    if (!Array.isArray(entries) || !entries.length || entries.length > 500 || entries.some((e) => !e || typeof e !== 'object' || Array.isArray(e))) throw new ApiError(400, 'give 1–500 moves');
    const out = this.tx(() => {
      const seen = new Set(), targets = new Set();
      const changes = entries.map(({ from, to, previous_path, path, sha256 }) => {
        if (!isPagePath(from)) throw new ApiError(400, 'no page has that name');
        validatePath(to);
        if (this.oldAddress(from)) throw new ApiError(409, 'page address changed; reload before moving');
        // A sync decision predates this transaction. Verify ownership, source
        // identity and latest content before changing either address.
        let a;
        if (sync) {
          if (!path || typeof path !== 'string' || !previous_path || typeof previous_path !== 'string' || typeof sha256 !== 'string') {
            throw new ApiError(400, 'give both source paths and the expected content hash');
          }
          a = this.one(`SELECT a.id, a.slug, a.state, a.path, a.latest_version, a.okf, a.concept_type
            FROM artifacts a JOIN versions v ON v.artifact_id = a.id AND v.n = a.latest_version
            WHERE a.owner_id = ? AND a.slug = ? AND a.source = ? AND a.path = ? AND v.sha256 = ?`,
          userId, from, sync.source, previous_path, sha256);
          if (!a) throw new ApiError(409, 'synced page changed, run sync again');
        } else a = this.owned(from, userId);
        if (a.slug !== from) throw new ApiError(409, 'page address changed; reload before moving');
        if (a.state !== ACTIVE) throw new ApiError(409, 'restore the page before moving it');
        if (seen.has(a.id) || targets.has(to.toLowerCase())) throw new ApiError(409, 'duplicate page or destination');
        seen.add(a.id); targets.add(to.toLowerCase());
        // A name without an extension is an HTML page's, which may take .html on the way (into a folder, it must).
        const [was, will] = [a.slug, to].map((s) => (s.match(PAGE_EXT_RE)?.[0] || '').toLowerCase());
        if (was !== will && !(was === '' && /^\.html?$/.test(will))) throw new ApiError(400, 'moving a page must keep its file extension');
        this.checkDestination(a, to);
        // Into a team's folder from outside it: as for making a page there, its members only.
        const home = this.folderTeam(to);
        if (home && !this.teamIds(userId).has(home.team_id) && home.path !== this.folderTeam(a.slug)?.path) {
          throw new ApiError(403, `'${home.path}/' is the ${home.team} team's folder: only its members move pages there`);
        }
        return { a, to, path };
      });
      if (sync?.dryRun) return { count: changes.length, dry_run: true };
      for (const { a, to, path } of changes) {
        if (sync) {
          // A bundle's index.md and log.md can become ordinary concepts and vice versa.
          let type = a.concept_type;
          if (RESERVED_RE.test(path)) type = '';
          else if (RESERVED_RE.test(a.path)) {
            const text = this.readVersion(a).source.toString('utf8');
            type = conceptType(frontmatter(text) ?? parseFrontmatter(text).data, path);
          }
          const role = a.okf ? bundleRole(path, { type }) : '';
          this.run('UPDATE artifacts SET path = ?, okf = ?, concept_type = ? WHERE id = ?', path, role, type, a.id);
        }
        if (a.slug === to) continue;
        // Again, as each move lands: an earlier one in this batch may have taken a name the
        // database counts as the same (another case; in PostgreSQL, another Unicode case).
        this.checkDestination(a, to);
        const namesBefore = this.namesOf(a.id);
        this.run('DELETE FROM page_addresses WHERE path = ? AND artifact_id = ?', to, a.id);
        // The old address is kept for redirects, unless the database counts it as the new one.
        if (!this.sameName(a.slug, to)) this.run('INSERT INTO page_addresses (path, artifact_id) VALUES (?,?)', a.slug, a.id);
        this.run('UPDATE artifacts SET slug = ?, name_key = ? WHERE id = ?', to, pageNameKey(to), a.id);
        this.run('INSERT INTO moves (artifact_id, old_path, new_path, created_at) VALUES (?,?,?,?)', a.id, a.slug, to, now());
        this.index(a.id);
        const changed = [...namesBefore, ...this.namesOf(a.id)];
        this.resolveLinks(this.linkersOf(changed), changed);
      }
      if (sync) return { count: changes.length, dry_run: false };
      return changes.map(({ to }) => this.describe(to, userId));
    });
    if (!sync?.dryRun) this.changed();
    return out;
  }

  /** Refuse to move page `a` to `to` if another page has that name, or once had it (its old addresses stay reserved). */
  checkDestination(a, to) {
    const taken = this.one('SELECT id FROM artifacts WHERE slug = ? COLLATE NOCASE AND id <> ?', to, a.id)
      ?? (() => { const old = this.oldAddress(to); return old && old.artifact_id !== a.id ? { id: old.artifact_id } : null; })();
    if (taken) throw new ApiError(409, 'destination is already in use (or reserved by a moved page)');
  }

  oldAddress(path) {
    const candidates = PAGE_EXT_RE.test(path) ? [path] : [path, `${path}.html`, `${path}.md`, `${path}.ipynb`];
    return this.one(`SELECT artifact_id FROM page_addresses WHERE path IN (${candidates.map(() => '?').join(',')})`, ...candidates);
  }

  /** Navigation follows published folders after a move; legacy flat syncs keep their source tree. */
  presentationPath(page) {
    if (page.slug.includes('/')) return page.slug;
    const moved = page.moved ?? this.one('SELECT 1 FROM moves WHERE artifact_id = ? LIMIT 1', page.id);
    return moved ? page.slug : page.path;
  }

  /** Explicit folders visible through team membership or admin access, including empty ones. */
  teamFolderPaths(viewerId, folder = '') {
    if (viewerId == null) return [];
    const [where, args] = this.#folderFilter(folder);
    const [team, values] = this.access(viewerId).teamFilter();
    return this.all(`SELECT a.slug FROM (SELECT path AS slug, team_id FROM folder_teams) a WHERE ${team}`
      + ` AND (a.slug = ? COLLATE NOCASE OR (${where}))`, ...values, folder, ...args).map((r) => r.slug);
  }

  folder(folder, viewerId) {
    validatePath(folder, { folder: true });
    const [where, args] = this.#listFilter(this.access(viewerId), { folder });
    const items = this.all(`SELECT a.slug FROM artifacts a WHERE ${where}`, ...args);
    const assigned = this.teamFolderPaths(viewerId, folder);
    if (folder && !items.length && !assigned.length) throw new ApiError(404, 'no such folder');
    const depth = folder ? folder.split('/').length : 0;
    const names = new Set();
    for (const path of [...items.map((a) => parentPath(a.slug)), ...assigned]) {
      const child = path.split('/')[depth];
      if (child) names.add(child);
    }
    return { folders: [...names].sort().map((name) => ({ name, path: folder ? folder + '/' + name : name })), total: items.length };
  }

  setVisibility(userId, slug, visibility, team) {
    if (!VISIBILITIES.includes(visibility)) throw new ApiError(400, `visibility must be one of ${VISIBILITIES.join(', ')}`);
    return this.setAccess(userId, slug, { visibility, team });
  }

  /** Give a page to a team the owner is in, or with '' take it from its team. */
  setTeam(userId, slug, team) { return this.setAccess(userId, slug, { team: String(team ?? '') }); }

  /**
   * Who reads a page (`visibility`) and whose it is to edit (`team`: a team its owner is in,
   * '' for none), either or both; the owner's to change. A page that was its team's alone
   * and loses its team becomes private. When fewer people may read it than before, its
   * share link is replaced.
   */
  setAccess(userId, slug, { visibility, team } = {}) {
    const a = this.owned(slug, userId);
    const teamId = team == null ? a.team_id : String(team).trim() === '' ? null : this.#memberTeam(userId, team).id;
    let vis = visibility ?? a.visibility;
    if (vis === 'team' && teamId == null) {
      if (visibility === 'team') throw new ApiError(400, `'${a.slug}' has no team: say which may read it (?team=NAME), one you're in`);
      vis = 'private';
    }
    this.tx(() => {
      this.run('UPDATE artifacts SET visibility = ?, team_id = ? WHERE id = ?', vis, teamId, a.id);
      if (a.kind === 'skill') this.skills.restrictPage(a.id);
      if (fewerReaders(a, vis, teamId)) this.replaceShare(a.id);
    });
    this.changed({ access: a.id });
    return this.describe(a.slug, userId);
  }

  replaceShare(id) {
    this.run('UPDATE artifacts SET share_id = ? WHERE id = ?', randomBytes(12).toString('base64url'), id);
    this.run('DELETE FROM share_links WHERE artifact_id = ?', id); // the limited links end with the link they stood beside
  }

  /**
   * A limited link to a page: /v/<token>, which works until `expiresIn` seconds from now
   * (at most SHARE_LINK_MAX_DAYS), for `maxViews` openings, or until revoked. `password`:
   * asked for before the page is shown. `version`: the link shows that version only.
   */
  createShareLink(userId, slug, { expiresIn, maxViews, password, version, note = '' } = {}) {
    const a = this.owned(slug, userId);
    if (a.state !== ACTIVE) throw new ApiError(409, 'restore the page before sharing it');
    if (expiresIn != null && !(Number.isFinite(expiresIn) && expiresIn >= 60 && expiresIn <= SHARE_LINK_MAX_DAYS * 86400)) throw new ApiError(400, `expires_in must be between 60 seconds and ${SHARE_LINK_MAX_DAYS} days`);
    if (maxViews != null && !(Number.isSafeInteger(maxViews) && maxViews >= 1 && maxViews <= 1_000_000)) throw new ApiError(400, 'max_views must be a whole number from 1');
    if (password != null && (typeof password !== 'string' || password.length < 4 || password.length > 200)) throw new ApiError(400, 'password must be 4-200 characters');
    if (version != null && !(Number.isSafeInteger(version) && version >= 1 && version <= a.latest_version)) throw new ApiError(404, 'no such version');
    if (typeof note !== 'string' || note.length > 200) throw new ApiError(400, 'note must be at most 200 characters');
    if (expiresIn == null && maxViews == null && password == null && version == null) throw new ApiError(400, "a limited link needs a limit: expires_in, max_views, password or version. The page's own share link has none");
    if (this.one('SELECT COUNT(*) AS n FROM share_links WHERE artifact_id = ?', a.id).n >= SHARE_LINKS_PER_PAGE) throw new ApiError(409, `a page has at most ${SHARE_LINKS_PER_PAGE} limited links: revoke one first`);
    const t = now();
    const { id } = this.one('INSERT INTO share_links (artifact_id, token, created_by, created_at, expires_at, max_views, password, n, note) VALUES (?,?,?,?,?,?,?,?,?) RETURNING id',
      a.id, randomBytes(18).toString('base64url'), userId, t, expiresIn != null ? t + expiresIn : null, maxViews ?? null,
      password != null ? hashLinkPassword(password) : null, version ?? null, note.trim());
    return shareLinkInfo(this.one('SELECT * FROM share_links WHERE id = ?', id));
  }

  /** A page's limited links, newest first, for its owner: those that ran out stay listed until revoked. */
  shareLinks(userId, slug) {
    const a = this.owned(slug, userId);
    return this.all('SELECT * FROM share_links WHERE artifact_id = ? ORDER BY id DESC', a.id).map(shareLinkInfo);
  }

  revokeShareLink(userId, id) {
    const link = this.one('SELECT l.id, a.slug FROM share_links l JOIN artifacts a ON a.id = l.artifact_id WHERE l.id = ?', id);
    if (!link) throw new ApiError(404, 'no such link');
    this.owned(link.slug, userId);
    this.run('DELETE FROM share_links WHERE id = ?', id);
    return { revoked: id, page: link.slug };
  }

  /** What a page's own files are asked with (?from=) when it was opened by a limited link: the link and proof it was opened. */
  #linkKey(link) {
    return `${link.token}~${createHmac('sha256', this.visitorSecret).update(`link/${link.token}/${link.password ?? ''}`).digest('base64url').slice(0, 22)}`;
  }

  /** The share id a ?from= value stands for: itself, or the page's own when it is a limited link's key that still holds. */
  #viaShare(via) {
    if (typeof via !== 'string' || !via.includes('~')) return via;
    const link = this.one('SELECT l.*, a.share_id FROM share_links l JOIN artifacts a ON a.id = l.artifact_id WHERE l.token = ?', via.split('~')[0]);
    if (!link || (link.expires_at != null && link.expires_at <= now()) || !sameText(this.#linkKey(link), via)) return '';
    return link.share_id;
  }

  /**
   * Open a limited link. Throws 404 for one that doesn't exist (any more), 410 for one that
   * ran out, and 401 (`password: true`) while the password is missing or wrong. `bot`: a
   * link preview or crawler, which is refused where views are counted or a password asked,
   * so an unfurl in a chat neither uses a view up nor shows the page.
   */
  #openLink(token, { password, bot = false, count = true } = {}) {
    const link = this.one('SELECT * FROM share_links WHERE token = ?', token);
    if (!link) throw new ApiError(404, 'not found');
    if (link.expires_at != null && link.expires_at <= now()) throw new ApiError(410, 'this link has expired');
    if (link.max_views != null && link.views >= link.max_views) throw new ApiError(410, 'this link has been opened as many times as it allows');
    if (bot && (link.max_views != null || link.password)) throw new ApiError(403, 'this link is for people: open it in a browser');
    if (link.password && !(typeof password === 'string' && checkLinkPassword(password, link.password))) {
      throw Object.assign(new ApiError(401, password ? 'wrong password' : 'this link needs its password'), { password: true });
    }
    if (count && !this.run('UPDATE share_links SET views = views + 1 WHERE id = ? AND (max_views IS NULL OR views < max_views)', link.id).changes) {
      throw new ApiError(410, 'this link has been opened as many times as it allows');
    }
    return link;
  }

  rotateShare(userId, slug) {
    const a = this.owned(slug, userId);
    this.replaceShare(a.id);
    this.changed();
    return this.describe(a.slug, userId);
  }

  /** trash / restore / purge */
  apply(userId, slug, event, trashedAt = null) {
    const a = this.owned(slug, userId);
    const next = transition(a.state, event);
    if (next === PURGED) {
      this.tx(() => {
        this.updateIndex(a.id);
        this.run('DELETE FROM artifacts WHERE id = ?', a.id); // versions, views, comments and links to and from it cascade
      });
      this.changed({ access: a.id });
      return { slug: a.slug, state: PURGED };
    }
    const guard = event === 'restore' && trashedAt != null;
    if (guard && !Number.isFinite(Number(trashedAt))) throw new ApiError(400, 'trashed_at must be a time');
    this.tx(() => {
      const result = this.run('UPDATE artifacts SET state = ?, updated_at = ? WHERE id = ? AND state = ?' + (guard ? ' AND updated_at = ?' : ''),
        next, Math.max(now(), a.updated_at + 0.001), a.id, a.state, ...(guard ? [Number(trashedAt)] : []));
      if (!result.changes) throw new ApiError(409, 'the page changed. Refresh Trash and try again');
      if (a.kind === 'skill' && next === TRASHED) this.run('DELETE FROM skill_pins WHERE artifact_id = ?', a.id);
    });
    this.changed({ access: a.id }); // links to it are kept, and followed again once it's restored
    return this.describe(a.slug, userId);
  }

  /**
   * Say how a version was made (the latest, unless `n`): the prompt, the model, the tool and
   * a trace page. Whoever may add versions may; all of it empty takes it away. It is what
   * the publisher says, kept as given, and shown to everyone who may read the page.
   */
  setMade(userId, slug, made, n) {
    const a = this.editable(slug, userId);
    const v = n ?? a.latest_version;
    if (!this.one('SELECT 1 AS ok FROM versions WHERE artifact_id = ? AND n = ?', a.id, v)) throw new ApiError(404, `'${a.slug}' has no v${v}`);
    this.tx(() => this.#writeMade(a.id, v, made));
    return { slug: a.slug, version: v, made: this.madeFor(a, v, userId) };
  }

  #checkedMade(made) {
    if (made == null || typeof made !== 'object' || Array.isArray(made)) throw new ApiError(400, 'send JSON: {"prompt": "...", "model": "...", "tool": "...", "skills": ["..."], "trace": "..."}');
    const unknown = Object.keys(made).filter((k) => !MADE_FIELDS.includes(k));
    if (unknown.length) throw new ApiError(400, `unknown field ${unknown.join(', ')}: give any of ${MADE_FIELDS.join(', ')}`);
    const f = {};
    for (const k of MADE_FIELDS) {
      let value = made[k] ?? '';
      if (k === 'skills' && Array.isArray(value) && value.every((s) => typeof s === 'string')) value = value.join(', ');
      if (typeof value !== 'string') throw new ApiError(400, `${k} must be text`);
      f[k] = k === 'prompt' ? value.trim() : value.replace(/\s+/g, ' ').trim();
      if (k === 'skills') f[k] = [...new Set(f[k].split(',').map((s) => s.trim()).filter(Boolean))].join(', ');
      const most = k === 'prompt' ? MADE_PROMPT_MAX : k === 'skills' ? MADE_SKILLS_MAX : MADE_FIELD_MAX;
      if (f[k].length > most) throw new ApiError(400, `${k} is at most ${most} characters`);
    }
    if (f.trace) validatePath(f.trace);
    return f;
  }

  #writeMade(id, v, made) {
    const f = this.#checkedMade(made);
    this.run('DELETE FROM version_made WHERE artifact_id = ? AND n = ?', id, v);
    if (MADE_FIELDS.some((k) => f[k])) this.run('INSERT INTO version_made (artifact_id, n, prompt, model, tool, skills, trace) VALUES (?, ?, ?, ?, ?, ?, ?)', id, v, f.prompt, f.model, f.tool, f.skills, f.trace);
  }

  /** How one version of a page was made, as this viewer may see it, or null. */
  madeFor(a, n, viewerId) { return this.#made(a.id, this.access(viewerId), Number(n)).get(Number(n)) ?? null; }

  /** How each version of a page was made, by version number; a trace is named only to those who may read it. */
  #made(id, viewer, n) {
    const out = new Map();
    const sql = 'SELECT n, prompt, model, tool, skills, trace FROM version_made WHERE artifact_id = ?';
    const rows = n == null ? this.all(sql, id) : this.all(sql + ' AND n = ?', id, n);
    const traces = new Map();
    for (const r of rows) {
      if (r.trace && !traces.has(r.trace)) {
        const page = this.find(r.trace, { exact: true });
        traces.set(r.trace, page && viewer.page(page).read ? page.slug : '');
      }
      const trace = traces.get(r.trace);
      const made = Object.fromEntries(Object.entries({ prompt: r.prompt, model: r.model, tool: r.tool, skills: r.skills ? r.skills.split(', ') : '', trace }).filter(([, v]) => v));
      if (Object.keys(made).length) out.set(Number(r.n), made);
    }
    return out;
  }

  // --- reads -----------------------------------------------------------------------
  publishReceipt(slug, viewerId, includeDigest = false) {
    const viewer = this.access(viewerId);
    const a = this.#readable(slug, viewer);
    const { url, latest_version, visibility, team, share_url, category } = viewer.summary(a);
    const sha256 = includeDigest || isInstruction(a.kind) ? this.readVersion(a).sourceInfo().sha256 : undefined;
    return { slug: a.slug, kind: a.kind, sha256, url, latest_version, visibility, team, share_url, category };
  }

  readSource(slug, viewerId, options) {
    const viewer = this.access(viewerId);
    const a = this.#readable(slug, viewer);
    const access = viewer.page(a);
    const selected = this.readVersion(a, options.version);
    const page = {
      ...projectPage(viewer.summary(a, access)), bundled: selected.bundled, synced: !!a.source,
      can_edit: access.publish, can_comment: access.comment, can_manage_collaborators: access.manage,
    };
    if (selected.n === a.latest_version) page.freshness = this.maintenance.status(a);
    if (isInstruction(a.kind)) {
      const counts = this.runs.counts([a], viewerId, { version: selected.n });
      page.run_count = counts.get(a.id).get(selected.n) ?? 0;
    }
    if (!options.metadata_only) {
      const check = this.one('SELECT verified_at FROM version_verifications WHERE artifact_id = ? AND n = ?', a.id, selected.n);
      page.verified_at = check?.verified_at;
      page.made = this.#made(a.id, viewer, selected.n).get(selected.n);
    }
    const base_check = access.publish ? this.#bundleCheck(a, viewerId, selected.n, access) : undefined;
    return { page, base_check, ...selected.readSource(options) };
  }

  describe(slug, viewerId, { summary: summaryOnly = false, version, limit, before } = {}) {
    const viewer = this.access(viewerId);
    const a = this.#readable(slug, viewer);
    const access = viewer.page(a);
    const freshness = this.maintenance.status(a);
    const details = {
      ...viewer.summary(a, access),
      ...(freshness ? { freshness } : {}),
      // Browser drafts follow a move, and stay separate for each viewer and page.
      ...(viewerId == null ? {} : { draft_key: createHmac('sha256', this.visitorSecret)
        .update(`draft/${viewerId}/${a.id}/${a.created_at}`).digest('base64url') }),
      can_move: access.move,
      can_feature: access.feature,
      can_comment: access.comment,
      can_manage_collaborators: access.manage,
      pinned_by_you: this.hasPin(viewerId, a), // the viewer's own pin; `pinned` is featured, for everyone
      ...this.#hearts(a, viewerId),
      can_edit: access.publish, // for the viewer: may they add or restore versions?
      ...(a.state === ACTIVE && a.visibility === 'public' && this.editing === 'open' ? { open_editing: true } : {}), // any signed-in user may
      synced: !!a.source, // kept in step with a folder by `sync`: an edit made here is replaced by the next one
    };
    if (freshness && details.can_move) {
      const review = this.maintenance.ownerReview(a);
      if (review) details.pending_review_url = review;
    }
    const instruction = isInstruction(a.kind);
    const selectedVersion = summaryOnly === 'version' ? version ?? a.latest_version : a.latest_version;
    const counts = this.runs.counts([a], viewerId, {
      includeOutputs: !summaryOnly || summaryOnly === 'version',
      version: summaryOnly && summaryOnly !== 'history' ? selectedVersion : undefined,
    }).get(a.id);
    if (instruction) details.run_count = counts.get(selectedVersion) ?? 0;
    if (summaryOnly === 'version') {
      const selected = this.readVersion(a, version);
      if (selected.n !== a.latest_version) details.bundled = selected.bundled;
      const check = this.one('SELECT v.sha256, c.verified_at FROM versions v LEFT JOIN version_verifications c'
        + ' ON c.artifact_id = v.artifact_id AND c.n = v.n WHERE v.artifact_id = ? AND v.n = ?', a.id, selected.n);
      if (check.verified_at == null) delete check.verified_at;
      if (!instruction && counts.has(selected.n)) details.produced_by_run = true;
      const made = this.#made(a.id, viewer, selected.n).get(selected.n) ?? null;
      return { ...details, version: selected.n, made, ...check };
    }
    const sql = 'SELECT v.n, v.sha256, v.size, v.note, v.created_at, u.name AS author, c.verified_at'
      + " , EXISTS (SELECT 1 FROM bundle_files b WHERE b.artifact_id = v.artifact_id AND b.n = v.n AND b.path = 'index.html') AS bundled"
      + ' FROM versions v LEFT JOIN users u ON u.id = v.author_id LEFT JOIN version_verifications c ON c.artifact_id = v.artifact_id AND c.n = v.n'
      + ' WHERE v.artifact_id = ?';
    const withAuthor = ({ verified_at, bundled, ...v }) => ({
      ...(!summaryOnly && a.kind === 'skill' && { builtin: builtinName(v.sha256) }),
      ...(instruction ? { run_count: counts.get(v.n) ?? 0 } : counts?.has(v.n) ? { produced_by_run: true } : {}),
      ...v, ...(bundled ? { bundled: true } : {}), author: v.author ? displayName(v.author, viewerId) : '(deleted user)', ...(verified_at == null ? {} : { verified_at }),
    });
    if (summaryOnly === 'history') {
      if (limit != null && (limit < 1 || limit > LIST_LIMIT)) throw new ApiError(400, `limit must be 1–${LIST_LIMIT} versions`);
      if (before != null && before < 1) throw new ApiError(400, 'before must be a positive version');
      const through = Math.min(a.latest_version, (before ?? a.latest_version + 1) - 1);
      const versions = this.all(sql + ' AND v.n <= ? ORDER BY v.n DESC LIMIT ?', a.id, through, limit ?? through);
      return { ...details, versions: versions.reverse().map(withAuthor) };
    }
    if (summaryOnly) {
      if (instruction) details.sha256 = this.one('SELECT sha256 FROM versions WHERE artifact_id = ? AND n = ?', a.id, a.latest_version).sha256;
      return details;
    }
    const versions = this.all(sql + ' ORDER BY v.n', a.id);
    const made = this.#made(a.id, viewer);
    for (const v of versions) if (made.has(Number(v.n))) v.made = made.get(Number(v.n));
    return {
      ...details,
      ...(a.kind === 'skill' && a.state === ACTIVE && { claude: this.skills.status(a, viewerId) }),
      made: made.get(Number(a.latest_version)) ?? null,
      moves: this.all('SELECT old_path, new_path, created_at FROM moves WHERE artifact_id = ? ORDER BY id', a.id),
      versions: versions.map(withAuthor),
    };
  }

  /** The owner's source files, in the same order as list(), without page metadata or history. */
  syncInventory(userId, source, state, limit, offset) {
    return this.all('SELECT a.slug, a.path AS source_path, a.state, a.okf,'
      + ' (SELECT v.sha256 FROM versions v WHERE v.artifact_id = a.id AND v.n = a.latest_version) AS latest_sha256'
      + ' FROM artifacts a WHERE a.owner_id = ? AND a.state = ? AND substr(a.source, 1, 256) = substr(?, 1, 256) AND a.source = ?'
      + ` ORDER BY ${PINNED_FIRST}, ${SORT_ORDER.updated} LIMIT ? OFFSET ?`, userId, state, source, source, limit, offset);
  }

  // Only the published address (including a change of case) identifies a file.
  // Resolve names in sets using the same collation and read access as describe().
  syncLookup(userId, names) {
    if (!Array.isArray(names) || !names.length || names.length > 500 ||
      names.some((s) => typeof s !== 'string' || s.length > 500 || s.includes('\0'))) {
      throw new ApiError(400, 'give 1–500 page names of at most 500 characters each');
    }
    const viewer = this.access(userId), found = new Map();
    const [visible, args] = viewer.pageFilter();
    for (let i = 0; i < names.length; i += 90) { // Cloudflare allows 100 bindings
      const part = names.slice(i, i + 90);
      const rows = this.all(`WITH requested(name) AS (VALUES ${part.map(() => '(?)').join(',')})
        SELECT r.name, a.id, a.slug, a.path AS source_path, a.state, a.owner_id, a.visibility,
          a.team_id, a.okf, v.sha256 AS latest_sha256
        FROM requested r JOIN artifacts a ON a.slug = r.name COLLATE NOCASE
        JOIN versions v ON v.artifact_id = a.id AND v.n = a.latest_version
        WHERE (${visible}) OR a.owner_id = ?
        ORDER BY a.state, a.id`, ...part, ...args, userId);
      for (const row of rows) {
        const { name, slug, source_path, state, okf, latest_sha256 } = row;
        if (slug.toLowerCase() !== name.toLowerCase()) continue;
        const prev = found.get(name);
        if (prev && (prev.state !== state || slug !== name)) continue;
        found.set(name, { slug, source_path, state, okf, latest_sha256, can_edit: viewer.page(row).publish });
      }
    }
    return names.map((name) => found.get(name) ?? null);
  }

  /**
   * `sort`: a key of SORTS (default: recently updated), or for a search 'relevance'
   * (its default). Featured pages come first unless searching. A search gives the first
   * `snippets` results a snippet (default: all of them), and with `excerpts` up to that
   * many longer passages each. `any`: pages with any of the words, not only those with all.
   */
  list(viewerId, { q, any = false, state = ACTIVE, scope, limit = 50, offset = 0, owner, team, kind, category, conceptType: type, listed = false, source, sort, snippets = limit, excerpts: passages = 0, folder, recursive = true, pinnedFirst = true } = {}, parsedWords) {
    validateSort(sort, q);
    const ranked = q && (!sort || sort === SEARCH_SORT);
    const viewer = this.access(viewerId); // once for the whole list, not per page
    const filters = { state, scope, owner, team, kind, category, conceptType: type, listed, source, folder, recursive };
    const [where, args] = this.#listFilter(viewer, filters);
    const words = q && (parsedWords ?? this.searchWords(q));
    // A one-letter search gets no snippets unless passages were requested.
    const needText = q && snippets !== 0 && (passages || requiredTerms(words).some((w) => w.word.length > 1));
    const rows = q ? this.searchRows({
      owner, scope, bodies: needText && limit > 0 && snippets >= limit,
      cols: PAGE_COLS, where, args, words, any, q: q.replace(/"/g, ''), ranked, order: SORT_ORDER[sort], limit, offset,
    }) : this.all(listQuery(this.db.backend, where, filters, sort, pinnedFirst), ...args, limit, offset);
    const counts = this.runs.counts(rows, viewerId);
    const texts = needText && rows.length && rows[0].search_body === undefined
      ? this.indexedText(rows.slice(0, snippets).map((r) => r.id)) : null;
    // The SQL checked current membership. Discard any older role information
    // before summarizing a shared result on a backend without data_version.
    if (q && viewerId != null && this.search.revision) {
      this.memo.delete(`teams:${viewerId}`);
      this.memo.delete(`collaborators:${viewerId}`);
    }
    const pending = viewer.pendingFor(rows, scope);
    return rows.map((r) => {
      const item = viewer.summary(r, viewer.page(r), pending);
      if (isInstruction(r.kind)) item.run_count = counts.get(r.id).get(r.latest_version) ?? 0;
      if (!q) return item;
      const text = r.search_body ?? texts?.get(r.id);
      const { snippet: snip, excerpts: parts } = text ? searchPassages(text, words, passages) : { snippet: null, excerpts: [] };
      // The API gets [brackets] around matched words; cards get the raw markers (HIT, not serialized).
      Object.assign(item, { snippet: snip && bracketHits(snip), title_highlight: bracketHits(r.title_hits) });
      if (passages) item.excerpts = parts.map(bracketHits);
      item[HIT] = { title: r.title_hits, snippet: snip, excerpts: parts };
      return item;
    });
  }

  /** Reuse only the order and native title marks of a small, full ranked
   * page. Views, permissions, reviews, counts and text always come from
   * the database. Review membership and account names can change without
   * a page change, so don't cache queries filtered by either. */
  searchRows(options) {
    const { cols, where, args, words, any, q, ranked, limit, offset, owner, scope } = options;
    if (!ranked || owner || scope === 'review' || !(limit > 0 && limit <= 64)) {
      return this.search.search(this, options);
    }
    const cache = this.cached('rankings', () => new Map());
    const key = JSON.stringify([q, words, any, where, args, limit, offset]);
    const hit = cache.get(key);
    if (hit) {
      const ids = hit.rows.map(([id]) => id);
      const body = options.bodies ? this.search.bodyColumn?.(this) ?? '' : '';
      const rows = this.all(`SELECT ${cols}${body} FROM artifacts a JOIN users u ON u.id = a.owner_id`
        + ` WHERE ${where} AND a.id IN (${ids.map(() => '?').join(',')})`
        + (hit.snapshot ? this.search.sameSnapshot : ''),
      ...args, ...ids, ...(hit.snapshot ? [hit.snapshot] : []));
      if (rows.length === ids.length) {
        const byId = new Map(rows.map((r) => [r.id, r]));
        return hit.rows.map(([id, title_hits]) => ({ ...byId.get(id), title_hits }));
      }
    }
    const rows = this.search.search(this, options);
    if (rows.length === limit && key.length + rows.reduce((n, r) => n + r.title_hits.length, 0) < 32768) {
      if (cache.size >= 32) cache.delete(cache.keys().next().value);
      cache.set(key, { rows: rows.map((r) => [r.id, r.title_hits]), snapshot: rows[0].search_snapshot });
    } else cache.delete(key);
    return rows;
  }

  /**
   * The pages a browser says it opened (`views`: [{ id, at }], newest first, from its cookie)
   * that this viewer may read now, in that order, each with `viewed_at`.
   */
  pagesViewed(viewerId, views) {
    const { at, ids } = recentIds(views);
    if (!ids.length) return [];
    const viewer = this.access(viewerId);
    const [where, args] = viewer.pageFilter();
    const rows = this.all(`${SELECT} WHERE a.id IN (${ids.map(() => '?').join(',')}) AND ${where}`, ...ids, ...args);
    const found = new Map(rows.map((r) => [Number(r.id), r]));
    const pending = viewer.pendingFor(rows);
    return ids.map((id) => found.get(id)).filter(Boolean).map((r) => ({
      ...viewer.summary(r, viewer.page(r), pending), viewed_at: at.get(Number(r.id)),
    }));
  }

  /**
   * Save what a signed-in person's browser opened (pagesViewed's `views`) to their own
   * history: each page once, at its latest time, the newest RECENT_KEPT kept. Pages they
   * can't read are skipped, so the history never says a private page exists.
   */
  noteViewed(userId, views) {
    const { at, ids } = recentIds(views);
    if (!ids.length) return;
    const [where, args] = this.access(userId).pageFilter();
    const readable = this.all(`SELECT a.id FROM artifacts a WHERE a.id IN (${ids.map(() => '?').join(',')}) AND ${where}`, ...ids, ...args);
    if (!readable.length) return;
    const ok = new Set(readable.map((r) => Number(r.id)));
    this.tx(() => {
      // Oldest first, each a moment after the one before: the cookie's times are whole seconds,
      // and its order is the order they were opened in.
      let last = 0;
      for (const id of ids.filter((x) => ok.has(x)).reverse()) {
        last = Math.max(at.get(id) ?? now(), last + 0.001);
        this.run('INSERT INTO recent_views (user_id, artifact_id, at) VALUES (?, ?, ?)'
          + ' ON CONFLICT(user_id, artifact_id) DO UPDATE SET at = CASE WHEN excluded.at > recent_views.at THEN excluded.at ELSE recent_views.at END',
        userId, id, last);
      }
      const oldest = this.one('SELECT at FROM recent_views WHERE user_id = ? ORDER BY at DESC LIMIT 1 OFFSET ?', userId, RECENT_KEPT - 1);
      if (oldest) this.run('DELETE FROM recent_views WHERE user_id = ? AND at < ?', userId, oldest.at);
    });
  }

  /** A person's own history, newest first: the pages they opened and may still read, each with `viewed_at`. */
  recentlyViewed(userId, limit = RECENT_SHOWN) {
    return this.#mine(userId, 'recent_views', 'viewed_at', limit);
  }

  /** Forget a person's history. */
  clearViewed(userId) { this.run('DELETE FROM recent_views WHERE user_id = ?', userId); }

  /** The pages a person pinned for themself and may still read, newest pin first, each with `pinned_at`. */
  pinsOf(userId, limit = RECENT_KEPT) { return this.#mine(userId, 'user_pins', 'pinned_at', limit); }

  /** Pin a page for yourself, or unpin it: any page you may read. Nobody else sees it. */
  pinFor(userId, slug, on) {
    const a = this.readable(slug, userId);
    if (a.state !== ACTIVE) throw new ApiError(404, 'no such artifact');
    if (on) this.run('INSERT INTO user_pins (user_id, artifact_id, at) VALUES (?, ?, ?) ON CONFLICT(user_id, artifact_id) DO NOTHING', userId, a.id, now());
    else this.run('DELETE FROM user_pins WHERE user_id = ? AND artifact_id = ?', userId, a.id);
    return { slug: a.slug, pinned_by_you: !!on };
  }

  /**
   * Give a page a heart, or take yours back: any page you may read, one heart each.
   * Everyone who may read the page sees how many it has; who gave them isn't shown.
   */
  heart(userId, slug, on) {
    const a = this.readable(slug, userId);
    if (a.state !== ACTIVE) throw new ApiError(404, 'no such artifact');
    if (on) this.run('INSERT INTO hearts (user_id, artifact_id, at) VALUES (?, ?, ?) ON CONFLICT(user_id, artifact_id) DO NOTHING', userId, a.id, now());
    else this.run('DELETE FROM hearts WHERE user_id = ? AND artifact_id = ?', userId, a.id);
    this.changed(); // lists show the count
    return { slug: a.slug, ...this.#hearts(a, userId) };
  }

  #hearts(a, viewerId) {
    return {
      hearts: Number(this.one('SELECT COUNT(*) AS n FROM hearts WHERE artifact_id = ?', a.id).n),
      hearted_by_you: viewerId != null && !!this.one('SELECT 1 AS ok FROM hearts WHERE user_id = ? AND artifact_id = ?', viewerId, a.id),
    };
  }

  /** The names of the pages a person gave a heart and may still read. */
  heartsOf(userId) {
    const [where, args] = this.access(userId).pageFilter();
    return this.all(`SELECT a.slug FROM hearts x JOIN artifacts a ON a.id = x.artifact_id WHERE x.user_id = ? AND ${where} ORDER BY x.at DESC`,
      userId, ...args).map((r) => r.slug);
  }

  /** Whether this person pinned the page for themself. */
  hasPin(userId, a) { return userId != null && !!this.one('SELECT 1 AS ok FROM user_pins WHERE user_id = ? AND artifact_id = ?', userId, a.id); }

  /** Pages a person's own table (recent_views, user_pins) names, that they may read now, newest first; `as` names each row's time. */
  #mine(userId, table, as, limit) {
    if (userId == null) return [];
    const viewer = this.access(userId);
    const [where, args] = viewer.pageFilter();
    const rows = this.all(`SELECT ${PAGE_COLS}, x.at AS x_at FROM ${table} x JOIN artifacts a ON a.id = x.artifact_id JOIN users u ON u.id = a.owner_id`
      + ` WHERE x.user_id = ? AND ${where} ORDER BY x.at DESC, a.id DESC LIMIT ?`, userId, ...args, limit);
    const pending = viewer.pendingFor(rows);
    return rows.map((r) => ({ ...viewer.summary(r, viewer.page(r), pending), [as]: r.x_at }));
  }

  /**
   * The newest pages this viewer may read, newest first, featured or not: anyone's, or with
   * `mine` only the viewer's own (none when nobody is signed in).
   */
  recentlyAdded(viewerId, { mine = false, limit = RECENT_SHOWN } = {}) {
    if (!mine) return this.list(viewerId, { sort: 'created', pinnedFirst: false, limit });
    const me = viewerId == null ? null : this.one('SELECT name FROM users WHERE id = ?', viewerId);
    return me ? this.list(viewerId, { owner: me.name, sort: 'created', pinnedFirst: false, limit }) : [];
  }

  /** Same ranking for Stats and the landing page. A visitor's hash changes daily,
   * so each person contributes one visit per day to any one page. Views recorded as the
   * owner's own don't make a page popular. */
  popularPages(viewerId, { weeks = POPULAR_WEEKS, limit = 6 } = {}) {
    const since = weeks == null ? 0 : dayStart(7 * weeks - 1).getTime() / 1000;
    const [where, args] = this.access(viewerId).pageFilter();
    const rows = this.all(`SELECT a.slug, a.title, COUNT(DISTINCT x.visitor) AS visits, COUNT(*) AS views FROM views x`
      + ` JOIN artifacts a ON a.id = x.artifact_id WHERE ${where} AND x.at >= ? AND (x.viewer_id IS NULL OR x.viewer_id <> a.owner_id)`
      + ` GROUP BY a.id ORDER BY visits DESC, views DESC, a.title, a.id LIMIT ?`, ...args, since, limit);
    return rows.map((r) => ({ ...r, url: pageUrl(r.slug) }));
  }

  /**
   * A search as /api/search answers it: one page of `results` (list()'s, by the same
   * filters), the `total` this viewer could page through, how the words were combined
   * (`match`: all of them, or any), and `expanded`, the words that matched other than as
   * typed. Unasked, several words that no page has all of are searched again as `any`.
   */
  searchPages(viewerId, { q, match, ...opts } = {}) {
    validateSort(opts.sort, q);
    if (match && !SEARCH_MATCH.includes(match)) throw new ApiError(400, `match must be one of ${SEARCH_MATCH.join(', ')}`);
    const words = this.searchWords(q);
    let any = match === 'any';
    let total = this.count(viewerId, { ...opts, q, any }, words);
    if (!total && !match && requiredTerms(words).length > 1) {
      any = true;
      total = this.count(viewerId, { ...opts, q, any }, words);
    }
    const results = total ? this.list(viewerId, { ...opts, q, any }, words) : [];
    const marked = results.flatMap((r) => [r[HIT].title, r[HIT].snippet, ...r[HIT].excerpts]);
    return { total, match: any ? 'any' : 'all', expanded: expansions(words, marked), results };
  }

  /** Match whole folder segments using the database's name comparison. */
  #folderFilter(folder, recursive = true) {
    if (!folder) return [recursive ? '1 = 1' : "instr(a.slug, '/') = 0", []];
    if (this.db.folderFilter) return this.db.folderFilter(folder, recursive);
    const prefix = folder + '/';
    const length = [...prefix].length; // SQL substr counts Unicode characters
    // In SQLite NOCASE, '/' is immediately followed by '0'. Seek the
    // exact descendant range using the existing case-insensitive slug index.
    const where = 'a.slug COLLATE NOCASE >= ? AND a.slug COLLATE NOCASE < ?';
    const args = [prefix, folder + '0'];
    return recursive ? [where, args] : [where + " AND instr(substr(a.slug, ?), '/') = 0", [...args, length + 1]];
  }

  /** Which pages a list() may give: the SQL condition on `a` (and its owner, `u`) and its values. */
  #listFilter(viewer, { state = ACTIVE, scope, owner, team, kind, category, conceptType: type, listed = false, source, folder, recursive = true } = {}) {
    if (folder != null) validatePath(folder, { folder: true });
    let [where, args] = viewer.pageFilter({ state, scope });
    if (kind) {
      if (!PAGE_KINDS.includes(kind)) throw new ApiError(400, `kind must be one of ${PAGE_KINDS.join(', ')}`);
      where += ' AND a.kind = ?'; args.push(kind);
    }
    if (owner) { where += ' AND u.name = ?'; args.push(owner.toLowerCase()); }
    if (team) { where += ' AND a.team_id = (SELECT tm.id FROM teams tm WHERE tm.name = ?)'; args.push(team.toLowerCase()); }
    if (source) {
      where += ' AND substr(a.source, 1, 256) = substr(?, 1, 256) AND a.source = ? AND a.owner_id = ?';
      args.push(source, source, viewer.id ?? -1);
    }
    // An upgraded page can still carry two formerly ordinary tags that became
    // categories. Match only its chosen one for a listed category, as the chips do.
    if (category) {
      where += this.siteCategories().some((c) => c.name === category)
        ? ' AND a.category = ?' : ' AND EXISTS (SELECT 1 FROM tags t WHERE t.artifact_id = a.id AND t.tag = ?)';
      args.push(category);
    }
    // A concept's type, as its frontmatter writes it (case aside).
    if (type) { where += ' AND lower(a.concept_type) = ?'; args.push(type.toLowerCase()); }
    // What a folder's cards list: not a bundle's index.md (the folder page shows it) or log.md.
    if (listed) where += " AND a.okf NOT IN ('index', 'log')";
    if (folder != null) {
      const [inFolder, params] = this.#folderFilter(folder, recursive);
      where += ` AND ${inFolder}`; args.push(...params);
    }
    return [where, args];
  }

  /** How many pages list() would give with these filters and no limit: all the matches this viewer can see. */
  count(viewerId, { q, any = false, ...filters } = {}, parsedWords) {
    const [where, args] = this.#listFilter(this.access(viewerId), filters);
    if (!q) return this.one(`SELECT COUNT(*) AS n FROM artifacts a JOIN users u ON u.id = a.owner_id WHERE ${where}`, ...args).n;
    return this.search.count(this, { where, args, owner: filters.owner, words: parsedWords ?? this.searchWords(q), any });
  }

  /**
   * A page picked at random from the ones list() would give with these filters (in a folder,
   * with a tag): its name, or null when there are none. Not `not` (the page you're on) unless
   * it's the only one.
   */
  random(viewerId, { not, ...filters } = {}) {
    const [where, args] = this.#listFilter(this.access(viewerId), filters);
    const pick = (skip) => this.one(`SELECT a.slug FROM artifacts a JOIN users u ON u.id = a.owner_id WHERE ${where}`
      + `${skip ? ' AND a.slug <> ? COLLATE NOCASE' : ''} ORDER BY random() LIMIT 1`, ...args, ...(skip ? [skip] : []))?.slug ?? null;
    return (not && pick(not)) || pick();
  }

  /** The text indexed for these pages, by id. */
  indexedText(ids) { return this.search.bodies(this, ids); }

  /**
   * The links this viewer sees, worked out once per change to the site: every page they can
   * see (active), and each link on those pages going to the best page it may mean that they
   * can see (link_targets). Edges are distinct, none from a page to itself. In a knowledge
   * bundle only concepts link (OKF §6.4): a link from or to its index.md, log.md or a file
   * that isn't a concept is a way to get around, not a relationship, so it makes no edge.
   */
  linkGraph(viewerId) {
    // Only graph() retains this snapshot. Its nodes already contain the page metadata.
    const [where, args] = this.access(viewerId).pageFilter();
    const pages = this.all(`SELECT a.id, a.slug, a.title, a.category, a.concept_type, a.okf, ${TAGS} FROM artifacts a`
      + ` WHERE ${where} ORDER BY a.id`, ...args).filter(p => !p.okf || p.okf === 'concept');
    return { pages, edges: this.#visibleEdges(pages) };
  }

  #visibleEdges(pages, previous) {
    const ids = new Set(pages.map((p) => p.id));
    // Only a body edit that leaves all names, membership and access
    // unchanged can reach this path with a previous graph. Re-read every
    // candidate of the edited pages, including competing private targets.
    const pending = previous?.relink;
    const sources = pending?.size <= RELINK_BATCH ? [...pending] : null;
    // Only a page with competing targets needs the written link to
    // distinguish one choice from another. Keep the first visible slot
    // for each link even when a better candidate occurs later in the scan.
    const rows = sources ? this.all(`SELECT from_id, target_id, rank, to_slug AS name
      FROM link_targets WHERE from_id IN (${sources.map(() => '?').join(',')})`, ...sources)
      : this.all(`SELECT from_id, target_id, rank,
      CASE WHEN from_id IN (SELECT from_id FROM link_targets WHERE rank > 0) THEN to_slug END AS name
      FROM link_targets`);
    const chosen = [], choices = new Map();
    for (const row of rows) {
      if (!ids.has(row.from_id) || !ids.has(row.target_id)) continue;
      if (row.name != null) {
        let from = choices.get(row.from_id);
        if (!from) choices.set(row.from_id, from = new Map());
        const winner = from.get(row.name);
        if (winner) {
          if (row.rank < winner.rank) { winner.target_id = row.target_id; winner.rank = row.rank; }
          continue;
        }
        from.set(row.name, row);
      }
      chosen.push(row);
    }
    const edges = sources ? previous.edges.filter(e => !pending.has(e.source)) : [];
    const seen = new Map();
    for (const { from_id: source, target_id: target } of chosen) {
      if (source === target) continue;
      let targets = seen.get(source);
      if (!targets) seen.set(source, targets = new Set());
      if (targets.has(target)) continue;
      targets.add(target);
      edges.push({ source, target });
    }

    return edges;
  }

  /**
   * Pages as nodes and the links between them as edges, for the graph overlay and API. Only pages this
   * viewer can see, and only links whose target exists and is visible too. `views`:
   * also count each page's views (the global graph shows them; a page's own box doesn't).
   */
  graph(viewerId, { focus, depth = 1, views = true } = {}) {
    let { nodes, edges } = this.catalog(viewerId, 'graph', (reader, previous) => {
      const { pages, edges: all } = previous
        ? { pages: previous.nodes, edges: this.#visibleEdges(previous.nodes, previous) }
        : this.linkGraph(reader);
      const linksIn = new Map(), linksOut = new Map();
      for (const { source, target } of all) {
        linksOut.set(source, (linksOut.get(source) || 0) + 1);
        linksIn.set(target, (linksIn.get(target) || 0) + 1);
      }
      return { edges: all, nodes: pages.map(n => {
        const incoming = linksIn.get(n.id) || 0, outgoing = linksOut.get(n.id) || 0;
        if (previous) {
          if (n.links_in === incoming && n.links_out === outgoing) return n;
          return { ...n, links_in: incoming, links_out: outgoing };
        }
        return { id: n.id, slug: n.slug, title: n.title, category: n.category, type: n.concept_type || undefined, url: pageUrl(n.slug),
          links_in: incoming, links_out: outgoing, tags: n.tags_csv ? n.tags_csv.split(',').sort() : [] };
      }) };
    });
    let focusId = null;
    if (focus) {
      // A local graph: the page plus everything within `depth` links of it, either direction.
      const page = this.readable(focus, viewerId);
      focusId = page.id;
      const index = graphIndex(nodes, edges);
      if (index.bySlug.has(page.slug)) {
        nodes = index.around(focusId, depth);
        edges = index.within(new Set(nodes.map(n => n.id)));
      } else {
        // A bundle index or log has no edges and stands alone when focused.
        nodes = [{ id: page.id, slug: page.slug, title: page.title, category: page.category, url: pageUrl(page.slug), links_in: 0, links_out: 0, tags: [] }];
        edges = [];
      }
    }
    if (views && nodes.length) {
      // Counts change on every visit. For small neighborhoods only read
      // those pages' views, within the Durable Object parameter limit.
      const ids = focus && nodes.length <= 90 ? nodes.map(n => n.id) : [];
      const where = ids.length ? ` WHERE artifact_id IN (${ids.map(() => '?').join(',')})` : '';
      // On Node SQLite, data_version covers other connections. The local
      // change count must also match exactly, including API log inserts.
      // Never read or retain a tally from an uncommitted transaction.
      const reuse = !focus && nodes.length > 256 && this.dataVersion != null && this.db.isTransaction === false;
      const changes = reuse && this.one('SELECT total_changes() AS n').n;
      const previous = reuse && this.memo.get('view-counts');
      let counts = previous && previous.changes === changes && previous.counts;
      if (!counts) {
        counts = new Map(this.all(`SELECT artifact_id AS id, COUNT(*) AS n FROM views${where} GROUP BY artifact_id`, ...ids).map((r) => [r.id, r.n]));
        if (reuse && counts.size <= MAX_VIEW_COUNTS) this.memo.set('view-counts', { changes, counts });
        else if (reuse) this.memo.delete('view-counts');
      }
      nodes = nodes.map((n) => ({ ...n, views: counts.get(n.id) || 0 }));
    }
    return { focus: focusId, edges, nodes };
  }

  /**
   * Hover previews for the pages a note links to: title, tags and the opening text,
   * keyed by slug. Only pages this viewer can see.
   */
  previews(slugs, viewerId) {
    const want = [...new Set(slugs)].slice(0, 200);
    if (!want.length) return {};
    const found = [];
    const [where, args] = this.access(viewerId).pageFilter();
    for (let i = 0; i < want.length; i += 90) {
      const part = want.slice(i, i + 90); // leave room for the viewer (bound three times) within Cloudflare's 100 bindings
      found.push(...this.all(`SELECT a.id, a.slug, a.title, a.description, a.concept_type, ${TAGS} FROM artifacts a`
        + ` WHERE a.slug IN (${part.map(() => '?').join(',')}) AND ${where}`,
      ...part, ...args));
    }
    const bodies = this.indexedText(found.map((r) => r.id));
    const rows = found.filter((r) => bodies.has(r.id)).map((r) => ({ ...r, body: bodies.get(r.id) }));
    const out = {};
    for (const r of rows) {
      let text = (r.body || '').replace(/\s+/g, ' ').trim();
      if (r.description && text.startsWith(r.description)) text = text.slice(r.description.length).trim();
      if (text.startsWith(r.title)) text = text.slice(r.title.length).trim(); // the page's own heading
      out[r.slug] = { title: r.title, description: r.description, ...(r.concept_type ? { type: r.concept_type } : {}), tags: r.tags_csv ? r.tags_csv.split(',').sort() : [],
        text: text.length > PREVIEW_CHARS ? `${text.slice(0, PREVIEW_CHARS).replace(/\s+\S*$/, '')}…` : text };
    }
    return out;
  }

  // Fetch small, authorized sources together. Read larger notes one at a
  // time while rendering to bound memory across the 40 preview slots.
  previewSources(slugs, viewerId) {
    const [where, args] = this.access(viewerId).pageFilter();
    const pages = new Map();
    for (let i = 0; i < slugs.length; i += 40) {
      const part = slugs.slice(i, i + 40);
      const rows = this.all(`SELECT a.id, a.slug, a.latest_version, a.owner_id, a.visibility, a.state, a.path, a.share_id, a.team_id, v.base_path,
        CASE WHEN v.size <= 32768 THEN v.html END AS source
        FROM artifacts a JOIN versions v ON v.artifact_id = a.id AND v.n = a.latest_version
        WHERE a.slug IN (${part.map(() => '?').join(',')}) AND ${where}`, ...part, ...args);
      for (const page of rows) pages.set(page.slug, page);
    }
    return pages;
  }

  /** Every page this viewer can see, lightly: what the explorer sidebar lists. */
  explorer(viewerId) {
    return this.catalog(viewerId, 'explorer', (reader, graph) => {
      const [where, args] = this.access(reader).pageFilter();
      // The graph often reaches the same reader first. Share its strings,
      // retaining the explorer's own permissions, order and paths.
      const pages = graph && new Map(graph.nodes.map(n => [n.slug, n]));
      return this.all('SELECT a.slug, a.title, a.path, a.okf, EXISTS (SELECT 1 FROM moves m WHERE m.artifact_id = a.id) AS moved FROM artifacts a'
        + ` WHERE ${where} ORDER BY lower(a.title)`, ...args)
        .map(r => {
          const n = pages?.get(r.slug);
          if (n) r.slug = n.slug;
          return { slug: r.slug, title: n?.title === r.title ? n.title : r.title, path: this.presentationPath(r), url: n?.url ?? pageUrl(r.slug), ...(r.okf ? { okf: r.okf } : {}) };
        });
    });
  }

  /**
   * The concept types in use among the pages a list() with these filters would give, with
   * counts, most used first: what a folder or the home page offers to filter by.
   */
  conceptTypes(viewerId, filters = {}) {
    const [where, args] = this.#listFilter(this.access(viewerId), { ...filters, conceptType: undefined });
    return this.all(`SELECT a.concept_type AS type, COUNT(*) AS count FROM artifacts a JOIN users u ON u.id = a.owner_id WHERE ${where} AND a.concept_type != ''`
      + ' GROUP BY a.concept_type ORDER BY COUNT(*) DESC, a.concept_type', ...args).map((r) => ({ type: r.type, count: Number(r.count) }));
  }

  /**
   * A folder's own index.md and log.md when they came with a knowledge bundle (OKF §8, §9),
   * as this viewer sees them: { index, log }, either null. `index` is the listing the file
   * is: its title and description, what a bundle-root index says of the bundle (`bundle`),
   * and its `sections` of entries, each link going to the page or folder it means for this
   * viewer (`href` null when there is no such page yet). `log` is where the history is.
   */
  folderFiles(folder, viewerId) {
    const viewer = this.access(viewerId);
    const [where, args] = this.#listFilter(viewer, { folder, recursive: false });
    const rows = this.all(`${SELECT} WHERE ${where} AND a.okf IN ('index', 'log')`, ...args);
    const light = (a) => ({ slug: a.slug, title: a.title, url: pageUrl(a.slug) });
    const log = rows.find((r) => r.okf === 'log'), idx = rows.find((r) => r.okf === 'index');
    if (!idx) return { index: null, log: log ? light(log) : null };
    const { source, basePath: path } = this.readVersion(idx);
    const text = source.toString('utf8'), root = publishedRoot(path, idx.path);
    const target = (href) => {
      if (/^https?:\/\//i.test(href)) return href;
      if (/^[a-z][a-z0-9+.-]*:|^\/\//i.test(href)) return null; // no other scheme is a link here
      const page = pageHref(href, path, root);
      if (page) {
        const hit = viewer.linkTarget(page.name) ?? (page.alt ? viewer.linkTarget(page.alt) : null);
        return hit ? pageUrl(hit.slug) + page.hash : null;
      }
      if (!href.endsWith('/')) return null;
      // A subdirectory: from the top of the bundle, or from this folder.
      const parts = href.startsWith('/') ? (root ? root.split('/') : []) : path.split('/').slice(0, -1);
      for (const p of safeDecode(href).split('/')) { if (p === '..') parts.pop(); else if (p && p !== '.') parts.push(noteSlug(p)); }
      const dir = parts.filter(Boolean).join('/');
      try { return dir && this.folder(dir, viewerId) ? `/${encodePath(dir)}/` : null; } catch { return null; }
    };
    const data = frontmatter(text);
    const sections = indexSections(text).map((s) => ({ heading: s.heading, items: s.items.map((it) => (it.href ? { ...it, href: target(it.href) } : it)) }));
    return { index: { ...light(idx), description: idx.description, bundle: bundleInfo(data), sections }, log: log ? light(log) : null };
  }

  /**
   * Categories among pages this viewer can see, with counts: the site's own list first, in
   * its order and with its descriptions (`listed`, even with no pages yet), then every
   * other tag in use.
   */
  categories(viewerId, scope, kind) {
    const listed = this.siteCategories();
    const names = new Set(listed.map((c) => c.name));
    const counts = new Map(this.tags(viewerId, [...names], scope, kind).map(({ tag, count }) => [tag, Number(count)]));
    return [
      ...listed.map((c) => ({ category: c.name, count: counts.get(c.name) ?? 0, listed: true, description: c.description })),
      ...[...counts].filter(([tag]) => !names.has(tag)).map(([tag, count]) => ({ category: tag, count })),
    ];
  }

  /** The site's own categories, as its admins listed them: [{ name, description }]. None until someone lists some. */
  siteCategories() {
    try { return JSON.parse(this.setting('site_categories', '[]')); } catch { return []; }
  }

  /**
   * Set the site's list of categories (an admin): each a tag's name with a line saying
   * what belongs in it, which is what a person or an agent chooses by. Pages already in a
   * category that is dropped keep it as an ordinary tag.
   */
  setSiteCategories(user, list) {
    if (!user?.is_admin) throw new ApiError(403, 'admin only');
    if (!Array.isArray(list)) throw new ApiError(400, 'send {"categories": [{"name": "...", "description": "..."}]}');
    if (list.length > MAX_SITE_CATEGORIES) throw new ApiError(400, `at most ${MAX_SITE_CATEGORIES} categories`);
    const out = [];
    for (const c of list) {
      const name = normalizeTag(c?.name);
      if (!name) throw new ApiError(400, `'${c?.name ?? ''}' can't be a category: use letters, digits and dashes (up to 40)`);
      if (out.some((x) => x.name === name)) throw new ApiError(400, `'${name}' is listed twice`);
      const description = String(c.description ?? '').replace(/\s+/g, ' ').trim();
      if (description.length > CATEGORY_DESCRIPTION_MAX) throw new ApiError(400, `a description is at most ${CATEGORY_DESCRIPTION_MAX} characters`);
      out.push({ name, description });
    }
    this.tx(() => {
      const names = out.map((c) => c.name);
      if (names.length) {
        const choices = `tag IN (${names.map(() => '?').join(', ')})`;
        const clash = this.one(`SELECT artifact_id FROM tags WHERE ${choices} GROUP BY artifact_id HAVING COUNT(*) > 1 LIMIT 1`, ...names);
        if (clash) {
          // The admin may not have access to the page. Only identify the conflicting tags.
          const tags = this.all(`SELECT tag FROM tags WHERE artifact_id = ? AND ${choices} ORDER BY tag`, clash.artifact_id, ...names);
          throw new ApiError(409, `a page has more than one proposed category (${tags.map((r) => r.tag).join(', ')}). Remove the overlap before listing them`);
        }
        this.#indexCategories(names);
      } else if (this.siteCategories().length) this.run("UPDATE artifacts SET category = ''");
      this.setSetting('site_categories', JSON.stringify(out));
    });
    this.changed();
    return out;
  }

  /**
   * Put a page in one of the site's categories, or (with '') in none. A category is a tag
   * the site lists, and a page has at most one of them: choosing one takes the others off.
   * Its other tags stay. With no list, any tag's name will do.
   */
  setCategory(userId, slug, category) {
    const result = this.tx(() => {
      const a = this.editable(slug, userId);
      const listed = this.siteCategories().map((c) => c.name);
      const changes = this.#writeTags(a, listed, { choice: category });
      this.index(a.id);
      return { slug: a.slug, ...changes };
    });
    this.changed();
    return result;
  }

  #indexCategories(names) {
    this.run(`UPDATE artifacts SET category = COALESCE((SELECT MIN(tag) FROM tags
      WHERE artifact_id = artifacts.id AND tag IN (${names.map(() => '?').join(', ')})), '')`, ...names);
  }

  #oneCategory(tags, listed) {
    const found = listed.filter((t) => tags.includes(t));
    if (found.length > 1) throw new ApiError(400, `choose only one category from ${found.join(', ')}`);
    return found[0] ?? '';
  }

  // Shared by publishing, bulk tags and category assignment. A single newly added
  // category replaces an old one. An explicit choice takes precedence over source tags.
  #writeTags(a, listed, options) {
    const { tags, category } = this.#nextTags(a, listed, options);
    const current = a.tags_csv ? a.tags_csv.split(',') : [];
    for (const t of current) if (!tags.includes(t)) this.run('DELETE FROM tags WHERE artifact_id = ? AND tag = ?', a.id, t);
    for (const t of tags) if (!current.includes(t)) this.run('INSERT OR IGNORE INTO tags (artifact_id, tag) VALUES (?, ?)', a.id, t);
    const stored = options.stored === undefined ? a.category : options.stored;
    if (stored !== category) this.run('UPDATE artifacts SET category = ? WHERE id = ?', category ?? '', a.id);
    return { category, tags };
  }

  #nextTags(a, listed, { add = [], remove = [], choice, source }) {
    const current = a.tags_csv ? a.tags_csv.split(',') : [];
    let tags = [...new Set([...current.filter((t) => !remove.includes(t)), ...add])];
    let category = source ?? (remove.includes(a.category) ? '' : a.category);
    if (choice !== undefined) {
      if (typeof choice !== 'string') throw new ApiError(400, 'category must be text');
      category = choice ? normalizeTag(choice) : '';
      if (choice && !category) throw new ApiError(400, `'${choice}' can't be a category: use letters, digits and dashes (up to 40)`);
      if (category && listed.length && !listed.includes(category)) throw new ApiError(400, `'${category}' isn't one of this site's categories: ${listed.join(', ')}`);
      tags = tags.filter((t) => !listed.includes(t));
      if (category && !tags.includes(category)) tags.push(category);
    } else if (listed.length) {
      category = this.#oneCategory(add, listed) || this.#oneCategory(tags, listed);
      tags = tags.filter((t) => !listed.includes(t) || t === category);
    }
    if ((source === undefined || choice !== undefined) && tags.length > MAX_TAGS_PER_PAGE) {
      throw new ApiError(400, `at most ${MAX_TAGS_PER_PAGE} tags per page`);
    }
    return { category, tags: tags.sort() };
  }

  /**
   * Everything /stats shows, for the pages this viewer can see (public pages, plus
   * their own private ones). Days and weeks are in the server's local time, and
   * every series is filled in, so a quiet day is a zero rather than a gap.
   * `popular`: the Popular list's period in weeks (null: all time).
   */
  stats(viewerId, { days = 30, weeks = 12, top = 10, popular = POPULAR_WEEKS } = {}) {
    const [vis, args] = this.access(viewerId).pageFilter();
    // Aggregate each series once, using the same visibility condition before
    // grouping. A visitor counts once per local day, including across pages.
    const first = dayStart(days - 1);
    const since = first.getTime() / 1000;
    const previous = dayStart(2 * days - 1).getTime() / 1000;
    const tags = this.tags(viewerId);
    const pages = this.one(`SELECT COUNT(*) AS pages, COUNT(a.pinned_at) AS featured FROM artifacts a WHERE ${vis}`, ...args);
    // CROSS JOIN keeps SQLite scanning the covering metadata index first.
    const versions = this.one(`SELECT COUNT(*) AS versions, COUNT(DISTINCT x.author_id) AS authors,
      COALESCE(SUM(x.size) FILTER (WHERE x.n = a.latest_version), 0) AS bytes
      FROM versions x CROSS JOIN artifacts a WHERE a.id = x.artifact_id AND ${vis}`, ...args);
    const views = this.one(`SELECT COUNT(*) AS total, COUNT(*) FILTER (WHERE x.at >= ? AND x.at < ?) AS previous
      FROM views x JOIN artifacts a ON a.id = x.artifact_id WHERE ${vis}`, previous, since, ...args);
    // SQLite can group on small integers inside the chart and full dates
    // beyond it. PostgreSQL needs a single type across the CASE branches.
    const [day, boundaries, labels] = calendarGroup('x.at', first, days, { positions: this.db.backend !== 'postgres' });
    const daily = this.all(`SELECT ${day} AS day, COUNT(*) AS n, COUNT(DISTINCT x.visitor) AS visitors
      FROM views x JOIN artifacts a ON a.id = x.artifact_id WHERE ${vis} AND x.at >= ? GROUP BY day`, ...boundaries, ...args, since);
    const totals = {
      ...pages, versions: versions.versions, views: views.total,
      comments: this.one(`SELECT COUNT(*) AS n FROM comments x JOIN artifacts a ON a.id = x.artifact_id WHERE ${vis}`, ...args).n,
      tags: tags.length, authors: versions.authors, bytes: versions.bytes,
      views_recent: daily.reduce((sum, d) => sum + d.n, 0),
      visitor_days_recent: daily.reduce((sum, d) => sum + d.visitors, 0),
      views_previous: views.previous,
    };
    const byDay = new Map(daily.map(r => [labels[r.day] ?? r.day, r.n]));

    const viewsByDay = [];
    for (let i = days - 1; i >= 0; i--) {
      const d = dayStart(i).toLocaleDateString('en-CA');
      viewsByDay.push({ day: d, views: byDay.get(d) || 0 });
    }

    // Weeks start on Monday; label each by its Monday.
    const monday = (t) => { const d = new Date(t); d.setHours(0, 0, 0, 0); d.setDate(d.getDate() - ((d.getDay() + 6) % 7)); return d; };
    const thisWeek = monday(Date.now());
    const start = new Date(thisWeek); start.setDate(start.getDate() - 7 * (weeks - 1));
    const [week, starts] = calendarGroup('x.created_at', start, weeks, { step: 7 });
    const uploads = this.all(`SELECT ${week} AS day, COUNT(*) AS n
      FROM versions x JOIN artifacts a ON a.id = x.artifact_id WHERE ${vis} AND x.created_at >= ? GROUP BY day`,
      ...starts, ...args, start.getTime() / 1000);
    const uploadsByWeek = Array.from({ length: weeks }, (_, i) => {
      const w = new Date(start); w.setDate(w.getDate() + 7 * i);
      return { week: w.toLocaleDateString('en-CA'), versions: 0 };
    });
    for (const u of uploads) {
      const i = Math.round((monday(u.day + 'T12:00:00') - start) / (7 * 86400000));
      if (uploadsByWeek[i]) uploadsByWeek[i].versions += u.n;
    }

    const pageRows = (sql, ...more) => this.all(sql, ...args, ...more, top).map((r) => ({ ...r, url: pageUrl(r.slug) }));
    return {
      totals,
      views_by_day: viewsByDay,
      uploads_by_week: uploadsByWeek,
      popular: {
        weeks: popular,
        pages: this.popularPages(viewerId, { weeks: popular, limit: top }),
      },
      most_viewed: pageRows(`SELECT a.slug, a.title, COUNT(*) AS views FROM views x JOIN artifacts a ON a.id = x.artifact_id`
        + ` WHERE ${vis} GROUP BY a.id ORDER BY views DESC, a.title LIMIT ?`),
      most_edited: pageRows(`SELECT a.slug, a.title, a.latest_version AS versions FROM artifacts a WHERE ${vis} AND a.latest_version > 1`
        + ' ORDER BY a.latest_version DESC, a.title LIMIT ?'),
      tags: tags.sort((x, y) => y.count - x.count || x.tag.localeCompare(y.tag)),
      recent: this.all(`SELECT a.slug, a.title, x.n, x.note, x.created_at, u.name AS author FROM versions x`
        + ` JOIN artifacts a ON a.id = x.artifact_id LEFT JOIN users u ON u.id = x.author_id WHERE ${vis}`
        + ' ORDER BY x.created_at DESC LIMIT ?', ...args, top)
        .map((r) => ({ ...r, author: r.author ? displayName(r.author, viewerId) : '(deleted user)', url: pageUrl(r.slug) })),
    };
  }

  /** Tags in use on pages this viewer can see, with counts, alphabetical. */
  tags(viewerId, categories = [], scope, kind) {
    const [where, args] = this.#listFilter(this.access(viewerId), { scope, kind });
    // Keep the full tag inventory for editors. Category counts use the single
    // indexed choice even before an editor resolves any pre-upgrade overlap.
    const selected = categories.length ? ` AND (t.tag = a.category OR t.tag NOT IN (${categories.map(() => '?').join(', ')}))` : '';
    const read = () => this.all('SELECT t.tag, COUNT(*) AS count FROM tags t JOIN artifacts a ON a.id = t.artifact_id'
      + ` WHERE ${where}${selected} GROUP BY t.tag ORDER BY t.tag`, ...args, ...categories);
    // Review status can change through a comment or explicit acknowledgement
    // without a page change. Never cache that queue.
    const key = 'tags:' + JSON.stringify([scope, kind, categories]);
    const rows = scope === 'review' ? read() : this.catalog(viewerId, key, read);
    return rows.map(r => ({ ...r }));
  }

  /**
   * Add and remove tags on many pages at once. Each page is checked on its own (you
   * may edit some and not others), so the result reports per page: { slug, tags } or
   * { slug, error }. Pages that worked are saved even if others didn't.
   */
  tagPages(userId, slugs, { add = [], remove = [] } = {}) {
    const fix = (list) => [...new Set(list.map((t) => {
      const n = normalizeTag(t);
      if (!n) throw new ApiError(400, `'${t}' can't be a tag: use letters, digits and dashes (up to 40)`);
      return n;
    }))];
    [add, remove] = [fix(add), fix(remove)];
    if (!slugs.length || (!add.length && !remove.length)) throw new ApiError(400, 'give pages and tags to add or remove');
    const listed = this.siteCategories().map((c) => c.name);
    this.#oneCategory(add, listed);
    let dirty = false;
    const out = this.tx(() => {
      const results = [];
      for (let i = 0; i < slugs.length; i += 90) {
        const insert = [], del = [], categories = new Map(), changes = new Map();
        results.push(...this.#selection(userId, slugs.slice(i, i + 90), (a, access) => {
          if (!access.edit) throw new ApiError(403, `'${a.slug}' belongs to ${a.owner}`);
          const current = a.tags_csv ? a.tags_csv.split(',') : [];
          const { tags, category } = this.#nextTags(a, listed, { add, remove });
          if (a.category !== category) categories.set(a.id, category ?? '');
          if (!changes.has(a.id) && (current.length !== tags.length || current.some(t => !tags.includes(t)))) {
            changes.set(a.id, { ...a, tags });
            for (const t of current) if (!tags.includes(t)) del.push([a.id, t]);
            for (const t of tags) if (!current.includes(t)) insert.push([a.id, t]);
          }
          return { slug: a.slug, tags };
        }, true));
        if (categories.size) {
          dirty = true;
          this.updateById('artifacts', 'id', 'category', [...categories]);
        }
        if (!changes.size) continue;
        dirty = true;
        for (let j = 0; j < del.length; j += 45) {
          const part = del.slice(j, j + 45);
          this.run('DELETE FROM tags WHERE ' + part.map(() => '(artifact_id = ? AND tag = ?)').join(' OR '), ...part.flat());
        }
        this.insertPairs('INSERT OR IGNORE INTO tags (artifact_id, tag)', insert);
        this.#indexTags(changes);
      }
      return results;
    });
    if (dirty) this.changed();
    return out;
  }

  // Only the searchable name changes. Keep titles and bodies inside the
  // database. A warm vocabulary needs the per-term document count delta
  // across the batch, including words also present in the unchanged body.
  #indexTags(changes) {
    this.memo.delete('rankings');
    if (this.vocab) this.refreshCaches();
    const ids = [...changes.keys()];
    const aliases = new Map(ids.map(id => [id, []]));
    for (const row of this.all(`SELECT artifact_id, alias FROM aliases WHERE artifact_id IN (${ids.map(() => '?').join(',')})`, ...ids)) {
      aliases.get(row.artifact_id).push(row.alias);
    }
    const before = this.vocab && this.search.batchTerms(this, ids);
    this.search.retag(this, ids.map(id => {
      const a = changes.get(id);
      return [id, searchName(a.slug, a.title, [...aliases.get(id), ...a.tags])];
    }));
    if (!before) return;
    const after = this.search.batchTerms(this, ids);
    const revision = this.search.revision?.(this);
    if (this.search.revision && revision !== this.searchRevision + ids.length) {
      this.vocab = null;
      return;
    }
    this.searchRevision = revision;
    this.vocab.replaceCounts(before, after);
  }

  // --- assets: images and PDFs that notes embed ---------------------------------------
  #assetDestination(userId, name) {
    const ext = (name.match(/\.([a-z0-9]+)$/i)?.[1] || '').toLowerCase();
    if (!ASSET_TYPES[ext]) throw new ApiError(400, `assets must be one of: ${Object.keys(ASSET_TYPES).join(', ')}`);
    const clean = name.trim().replace(/\s+/g, '-');
    if (!SLUG_RE.test(clean)) throw new ApiError(400, 'asset names must be file names (letters, digits, . _ -)');
    const old = this.one('SELECT id, owner_id, sha256, updated_at FROM assets WHERE name = ?', clean);
    if (old && old.owner_id !== userId) throw new ApiError(409, `'${clean}' belongs to someone else`);
    return { clean, old, ext };
  }

  #assetPlan(userId, { clean, old }) {
    // A note can refer to a file before it is uploaded. Its grant already counts.
    const grants = this.all('SELECT DISTINCT a.visibility, t.name AS team FROM asset_grants r'
      + ' JOIN artifacts a ON a.id = r.artifact_id LEFT JOIN teams t ON t.id = a.team_id'
      + ' WHERE a.owner_id = ? AND a.state = ? AND r.name = ? ORDER BY a.visibility, t.name', userId, ACTIVE, clean);
    const teams = grants.filter((g) => g.visibility === 'team').map((g) => g.team);
    const visibility = grants.some((g) => g.visibility === 'public') ? 'public' : teams.length ? 'team' : 'private';
    return { kind: 'asset', path: clean, replace: !!old, visibility, teams,
      check: this.#uploadCheck(null, userId, 'asset', clean, old?.id, old?.sha256, old?.updated_at, grants) };
  }

  /** Store (or replace) an asset by file name. */
  putAsset(userId, name, data, uploadCheck) {
    if (!data.length || data.length > MAX_ASSET_BYTES) throw new ApiError(413, `an asset must be 1 byte to ${MAX_ASSET_BYTES / 1024 / 1024} MB`);
    const sha = createHash('sha256').update(data).digest('hex');
    const clean = this.tx(() => {
      const target = this.#assetDestination(userId, name);
      if (uploadCheck != null && this.#assetPlan(userId, target).check !== uploadCheck) {
        throw new ApiError(409, 'the asset or its audience changed. Review this file before uploading again');
      }
      const { old, clean, ext } = target;
      if (old) this.run('UPDATE assets SET data = ?, sha256 = ?, size = ?, mime = ?, updated_at = ? WHERE id = ?', data, sha, data.length, ASSET_TYPES[ext], now(), old.id);
      else this.run('INSERT INTO assets (name, mime, data, sha256, size, owner_id, updated_at) VALUES (?,?,?,?,?,?,?)', clean, ASSET_TYPES[ext], data, sha, data.length, userId, now());
      return clean;
    });
    this.changed();
    return assetInfo(this.asset(clean, { data: false }));
  }

  /** An asset by the name a note uses for it (any case, spaces or dashes); null if none. `data: false` leaves the file out. */
  asset(name, { data = true } = {}) {
    const base = String(name).split('/').pop().trim();
    const sql = `SELECT ${data ? '*' : ASSET_META} FROM assets WHERE name = ?`;
    return this.one(sql, base) ?? this.one(sql, base.replace(/\s+/g, '-')) ?? null;
  }

  // Read only the exact file that passed the page's access check. A
  // concurrent deletion or replacement cannot substitute another body.
  assetBytes(asset) {
    return this.one('SELECT data FROM assets WHERE id = ? AND owner_id = ? AND sha256 = ?',
      asset.id, asset.owner_id, asset.sha256)?.data;
  }

  // The sandbox can see public files and files authorized by this page,
  // never the viewer's own files. A reference is only a lookup key.
  noteAssetRefs(page) {
    const [visible, args] = this.access(null).pageFilter();
    const rows = this.all(`SELECT f.name AS ref, x.id, x.name, x.mime, x.size, x.sha256, x.owner_id
      FROM asset_refs f LEFT JOIN assets x ON x.name = f.name
        AND EXISTS (${assetGrant(visible, 'x.name', 'x.owner_id')})
      WHERE f.artifact_id = ?`, ...args, page.share_id ?? '', null, page.id);
    return new Map(rows.map(x => [x.ref, x.id == null ? null : x]));
  }

  // Load metadata only when the first preview needs a file. Each row
  // carries its own page's proof. Keep separate maps even for the same
  // name since the authorization and final asset URL can differ.
  previewAssetRefs(pages) {
    const byPage = new Map();
    if (pages.size < 2 || pages.size > 40) return byPage;
    const [visible, args] = this.access(null).pageFilter();
    const notes = [...pages.values()];
    const rows = this.all(`WITH notes(page_id, proof) AS (VALUES ${notes.map(() => '(CAST(? AS BIGINT), ?)').join(',')})
      SELECT f.artifact_id, f.name AS ref, x.id, x.name, x.mime, x.size, x.sha256, x.owner_id
      FROM notes JOIN asset_refs f ON f.artifact_id = notes.page_id
      LEFT JOIN assets x ON x.name = f.name
        AND EXISTS (${assetGrant(visible, 'x.name', 'x.owner_id', 'notes.proof')})
      LIMIT 513`, ...notes.flatMap(p => [p.id, p.share_id]), ...args, null);
    // For unusually file-heavy notes keep the per-note memory bound.
    if (rows.length > 512) return byPage;
    for (const p of notes) byPage.set(p.id, new Map());
    for (const x of rows) byPage.get(x.artifact_id).set(x.ref, x.id == null ? null : x);
    return byPage;
  }

  /**
   * May this viewer have asset `x`? The person who uploaded it may; anyone else through a
   * readable page of the uploader's with an authorized reference (including history),
   * or whose share link they hold (`via`, its share id). A page only vouches for its own
   * owner's files, so naming someone else's file in your page doesn't publish it.
   */
  canReadAsset(x, viewerId, { via, publicPages = true, sso = false } = {}) {
    const viewer = this.access(viewerId);
    if (viewer.owns(x)) return true;
    via = this.#viaShare(via);
    // A sandboxed request without an SSO session can use only its page capability.
    const [visible, args] = publicPages ? viewer.pageFilter() : ['1=0', []];
    const pageId = this.assetLinkPage(via, sso);
    return !!this.one(assetGrant(visible, '?', '?'), x.name, x.owner_id, ...args, via ?? '', pageId);
  }

  // Sandboxed pages have no credentials. A private named render gets file-only
  // URLs, never a share ID or user identity. Deleting the random grant ID
  // invalidates those URLs even if the same account is invited again.
  assetKey(page, grantId, sso) {
    const mac = createHmac('sha256', this.visitorSecret)
      .update(`assets/${page.id}/${grantId || page.share_id}/${!!sso}`).digest('hex');
    return `${page.id}-${grantId || ''}-${mac}`;
  }

  assetLinkPage(via, sso) {
    const match = /^([1-9]\d{0,9})-([a-f0-9]{32})?-[a-f0-9]{64}$/.exec(via);
    if (!match || Number(match[1]) > 2147483647) return null;
    const page = this.filePage(Number(match[1]), match[2]);
    if (!page || !timingSafeEqual(Buffer.from(via), Buffer.from(this.assetKey(page, match[2], sso)))) return null;
    return page.id;
  }

  filePage(id, grantId) {
    return this.one('SELECT id, share_id, latest_version FROM artifacts WHERE id = ? AND state = ?'
      + (grantId ? " AND visibility = 'private' AND id IN (SELECT artifact_id FROM collaborators WHERE grant_id = ?)" : ''),
    id, ACTIVE, ...(grantId ? [grantId] : []));
  }

  /** The assets this user uploaded, or every one for an admin. */
  listAssets(user) {
    return this.all(`SELECT ${ASSET_META} FROM assets${user.is_admin ? '' : ' WHERE owner_id = ?'} ORDER BY name`, ...(user.is_admin ? [] : [user.id])).map(assetInfo);
  }

  deleteAsset(userId, name) {
    const a = this.asset(name, { data: false });
    if (!a) throw new ApiError(404, 'no such asset');
    if (a.owner_id !== userId) throw new ApiError(403, 'only its owner can delete an asset');
    this.run('DELETE FROM assets WHERE id = ?', a.id);
    this.changed();
  }

  // Bulk actions still check each exact name, in input order. Fall back to
  // exact() for a miss so a visible near match gets the same suggestion.
  #selection(userId, slugs, visit, tags = false) {
    const found = new Map();
    for (let i = 0; i < slugs.length; i += 90) {
      const part = slugs.slice(i, i + 90);
      const rows = this.all(`SELECT a.id, a.slug, a.title, a.owner_id, a.visibility, a.state, a.team_id, a.category, a.pinned_at, u.name AS owner${tags ? ', ' + TAGS : ''}
        FROM artifacts a JOIN users u ON u.id = a.owner_id WHERE a.slug IN (${part.map(() => '?').join(',')})`, ...part);
      for (const row of rows) found.set(row.slug, row);
    }
    const viewer = this.access(userId);
    return slugs.map(slug => {
      try {
        const a = found.get(slug) ?? this.#exact(slug, viewer);
        const access = viewer.page(a);
        if (!access.read) throw new ApiError(404, 'no such artifact');
        return visit(a, access);
      } catch (e) {
        if (!e.status) throw e;
        return { slug, error: e.message };
      }
    });
  }

  #requireFeature(access) {
    if (!access.feature) throw new ApiError(403, 'a private invitation does not grant featuring rights');
  }

  /** Only admins can change the home page's Featured section, and only for pages they can see. */
  pin(user, slug, on) {
    if (!user?.is_admin) throw new ApiError(403, 'admin only');
    const a = this.exact(slug, user.id);
    this.#requireFeature(this.access(user.id).page(a));
    if (on && a.pinned_at == null) this.run('UPDATE artifacts SET pinned_at = ? WHERE id = ?', now(), a.id);
    if (!on) this.run('UPDATE artifacts SET pinned_at = NULL WHERE id = ?', a.id);
    this.changed({ keepCatalog: true });
    return this.describe(a.slug, user.id);
  }

  pinPages(user, slugs, pinned) {
    if (!user?.is_admin) throw new ApiError(403, 'admin only');
    const results = this.tx(() => {
      const changed = new Set();
      const out = this.#selection(user.id, slugs, (a, access) => {
        this.#requireFeature(access);
        if (pinned !== (a.pinned_at != null)) changed.add(a.id);
        return { slug: a.slug, pinned };
      });
      // Keep the selection order even when a batch fits in a millisecond.
      const at = now();
      this.updateById('artifacts', 'id', 'pinned_at', [...changed].map((id, i) => [id, pinned ? at + i / 1e6 : null]));
      return out;
    });
    this.changed({ keepCatalog: true });
    return results;
  }

  searchWords(q) {
    return queryWords(q, () => this.vocabulary(), { hasTerm: (term) => this.search.has(this, term) });
  }

  /** Every indexed word. Only steers matching; results are still visibility-filtered. */
  vocabulary() {
    this.refreshCaches();
    if (this.search.revision) {
      const revision = this.search.revision(this);
      if (revision !== this.searchRevision) this.vocab = null;
      this.searchRevision = revision;
    }
    if (!this.vocab) {
      const counts = [];
      this.vocab = new Vocabulary(this.search.terms(this, counts), counts);
    }
    return this.vocab;
  }

  /** Read one version of a page the caller has permission to use. */
  readVersion(page, n) { return new Version(this, page, n); }

  // Keep the original public/share key format. A named reader gets a separate
  // key scoped to their grant, independent of the page's share-link lifetime.
  bundleKey(page, n, sso, grantId) {
    const mac = createHmac('sha256', this.visitorSecret).update(`bundle/${page.id}/${grantId || page.share_id}/${n}/${!!sso}`).digest('hex');
    return grantId ? `${grantId}-${mac}` : mac;
  }

  listBundleFiles(slug, viewerId, { version, prefix = '', offset = 0, limit = 50 } = {}) {
    const viewer = this.access(viewerId);
    const a = this.#readable(slug, viewer);
    version ??= a.latest_version;
    if (limit < 1 || limit > MAX_FILE_LIST) throw new ApiError(400, `limit must be 1–${MAX_FILE_LIST} files`);
    const access = viewer.page(a);
    const all = this.readVersion(a, version).bundleManifest();
    const matches = all.filter((f) => f.path.startsWith(prefix));
    const files = matches.slice(offset, offset + limit);
    return {
      name: a.slug, version, latest_version: a.latest_version, state: a.state, can_edit: access.publish, synced: !!a.source,
      base_check: this.#bundleCheck(a, viewerId, version, access),
      visibility: a.visibility, ...(a.team ? { team: a.team } : {}),
      file_count: all.length, total_bytes: all.reduce((sum, f) => sum + f.size, 0),
      total: matches.length, offset, next_offset: offset + files.length < matches.length ? offset + files.length : null, files,
    };
  }

  readBundleFile(slug, viewerId, { version, path, offset = 0, limit = 16384, encoding = 'auto' }) {
    const a = this.readable(slug, viewerId);
    version ??= a.latest_version;
    checkPath(path);
    if (limit < 4 || limit > MAX_FILE_READ) throw new ApiError(400, `limit must be 4–${MAX_FILE_READ} bytes`);
    if (!['auto', 'utf8', 'base64'].includes(encoding)) throw new ApiError(400, 'encoding must be auto, utf8 or base64');
    const file = this.readVersion(a, version).fileSlice(path, offset, limit, encoding);
    return { name: a.slug, version, latest_version: a.latest_version, base_check: this.#bundleCheck(a, viewerId, version), ...file };
  }

  bundleFile(id, n, key, path, sso) {
    const match = /^(?:([a-f0-9]{32})-)?[a-f0-9]{64}$/.exec(key);
    if (!Number.isSafeInteger(id) || !Number.isSafeInteger(n) || id > 2147483647 || !match) throw new ApiError(404, 'no such file');
    const grantId = match[1], page = this.filePage(id, grantId);
    if (!page || !timingSafeEqual(Buffer.from(key), Buffer.from(this.bundleKey(page, n, sso, grantId)))) throw new ApiError(404, 'no such file');
    return this.readVersion(page, n).bundleFile(path);
  }

  /** Raw source; trashed pages still readable here by their owner. */
  versionFor(slug, n, viewerId) { return this.readVersion(this.readable(slug, viewerId), n); }

  /** `visit` is [ip, userAgent] to count a page view, or null not to. */
  render(slug, n, viewerId, visit) {
    const a = this.readable(slug, viewerId);
    if (a.state !== ACTIVE) throw new ApiError(404, 'no such artifact');
    n ??= a.latest_version;
    const version = this.readVersion(a, n);
    this.countView(a, n, visit, 'url', viewerId);
    return { version, latest: a.latest_version, page: a };
  }

  /** Capability link: works for private artifacts too, never for trashed ones. */
  renderShare(shareId, n, visit, viewerId = null, { password } = {}) {
    let a = this.one('SELECT * FROM artifacts WHERE share_id = ?', shareId), link = null;
    if (!a) {
      // A limited link (createShareLink). A request that isn't counted as a visit (HEAD, a card's preview) isn't a view of it either.
      link = this.#openLink(shareId, { password, bot: !!visit && BOT_UA_RE.test(visit[1] || ''), count: !!visit });
      a = this.one('SELECT * FROM artifacts WHERE id = ?', link.artifact_id);
    }
    if (!a || a.state !== ACTIVE) throw new ApiError(404, 'not found');
    n = link?.n ?? n ?? a.latest_version;
    const version = this.readVersion(a, n);
    this.countView(a, n, visit, 'share', viewerId);
    if (link && visit) this.emit({ type: 'link.opened', page: a.id, version: n, link: { id: link.id, views: link.views + 1, max_views: link.max_views ?? null, note: link.note } });
    return { version, latest: link?.n ?? a.latest_version, page: a, ...(link ? { via: this.#linkKey(link) } : {}) };
  }

  /**
   * Record one API request (handleRequest calls this). At most hourly, requests older
   * than the retention period are folded into the daily totals, then deleted.
   */
  recordApiCall({ client, name = '', method, route, status, userId = null }) {
    const t = now();
    const insert = this.run('INSERT INTO api_calls (at, client, name, method, route, status, user_id) VALUES (?,?,?,?,?,?,?)',
      t, client, name, method, route, status, userId);
    this.#trackViewCounts(insert);
    if (!this.lastPrune || t - this.lastPrune > 3600) {
      this.lastPrune = t;
      this.rollUpApiCalls(t - API_CALL_RETENTION_DAYS * 86400);
      this.run('DELETE FROM search_queries_daily WHERE day < ?', localDay(t - API_CALL_RETENTION_DAYS * 86400));
    }
  }

  /**
   * Count one search (the server calls this once a search has settled, see src/search-log.js),
   * on the day it was made. Nothing is counted unless the deployment keeps searches.
   */
  recordSearch({ query, empty = false, at = now() }) {
    if (!query || !this.trackSearches) return;
    this.run('INSERT INTO search_queries_daily (day, query, searches, empty) VALUES (?,?,1,?)'
      + ' ON CONFLICT (day, query) DO UPDATE SET searches = search_queries_daily.searches + 1, empty = search_queries_daily.empty + excluded.empty',
    localDay(at), query, empty ? 1 : 0);
  }

  /**
   * What was searched for over the last `days` local days (all that is kept, when null): the
   * totals, the searches made most, and the ones that most often found nothing, which is
   * what people look for here and don't find. `empty` counts the searches that found no page.
   */
  searchStats({ days = 30, top = 20 } = {}) {
    const { sinceDay } = usageWindow(days);
    const t = this.one('SELECT COALESCE(SUM(searches), 0) AS searches, COALESCE(SUM(empty), 0) AS empty, COUNT(DISTINCT query) AS queries'
      + ' FROM search_queries_daily WHERE day >= ?', sinceDay);
    const list = (having, order) => this.all('SELECT query, SUM(searches) AS searches, SUM(empty) AS empty FROM search_queries_daily'
      + ` WHERE day >= ? GROUP BY query ${having} ORDER BY ${order} DESC, query LIMIT ?`, sinceDay, top);
    return {
      track_searches: this.trackSearches,
      retention_days: API_CALL_RETENTION_DAYS,
      totals: { searches: Number(t.searches), empty: Number(t.empty), queries: Number(t.queries) },
      top: list('', 'SUM(searches)'),
      empty: list('HAVING SUM(empty) > 0', 'SUM(empty)'),
    };
  }

  /** Fold requests from before `cutoff` into api_calls_daily (adding to any day already there), then drop them. */
  rollUpApiCalls(cutoff) {
    this.tx(() => {
      if (this.trackPeople) {
        this.run('INSERT INTO api_calls_user_daily (day, user_id, client, name, calls, errors)'
          + " SELECT date(at, 'unixepoch', 'localtime'), user_id, client, name, COUNT(*), SUM(CASE WHEN status >= 400 THEN 1 ELSE 0 END)"
          + ' FROM api_calls WHERE at < ? AND user_id IS NOT NULL GROUP BY 1, 2, 3, 4 ORDER BY 1'
          + ' ON CONFLICT (day, user_id, client, name) DO UPDATE SET calls = api_calls_user_daily.calls + excluded.calls,'
          + ' errors = api_calls_user_daily.errors + excluded.errors', cutoff);
      }
      this.run("INSERT INTO api_calls_daily (day, client, name, method, route, calls, errors, server_errors)"
        + " SELECT date(at, 'unixepoch', 'localtime'), client, name, method, route, COUNT(*),"
        + ' SUM(CASE WHEN status >= 400 THEN 1 ELSE 0 END), SUM(CASE WHEN status >= 500 THEN 1 ELSE 0 END)'
        + ' FROM api_calls WHERE at < ? GROUP BY 1, 2, 3, 4, 5 ORDER BY 1'
        + ' ON CONFLICT (day, client, name, method, route) DO UPDATE SET calls = api_calls_daily.calls + excluded.calls,'
        + ' errors = api_calls_daily.errors + excluded.errors, server_errors = api_calls_daily.server_errors + excluded.server_errors', cutoff);
      this.run('DELETE FROM api_calls WHERE at < ?', cutoff);
    });
  }

  /**
   * API usage for admins, over the last `days` (server's local days), or all of it when
   * `days` is null: recent requests and the daily totals they're folded into, read as one
   * (a request is only ever in one of the two). Totals by kind of client, calls over time
   * split by kind (per day up to 120 days, per week up to two years, else per month; every
   * period present), the most used MCP tools and CLI commands, the busiest routes, errors.
   * `users` counts API callers in the detailed records. `unique_users` counts everyone
   * in People, including recorded views and per-user daily totals.
   */
  usage({ days = 30, top = 10 } = {}) {
    const today = new Date();
    const dayStr = (d) => d.toLocaleDateString('en-CA');
    const ago = (n) => { const d = new Date(today); d.setDate(d.getDate() - n); return d; };
    const { since, sinceDay } = usageWindow(days, today);
    const ALL = "(SELECT date(at, 'unixepoch', 'localtime') AS day, client, name, method, route, 1 AS calls,"
      + ' CASE WHEN status >= 400 THEN 1 ELSE 0 END AS errors, CASE WHEN status >= 500 THEN 1 ELSE 0 END AS server_errors FROM api_calls WHERE at >= ?'
      + ' UNION ALL SELECT day, client, name, method, route, calls, errors, server_errors FROM api_calls_daily WHERE day >= ?) AS calls_all';
    const q = (sql, ...more) => this.all(sql.replace('$ALL', ALL), since, sinceDay, ...more);

    const kinds = Object.fromEntries(CLIENT_KINDS.map((k) => [k, 0]));
    for (const r of q('SELECT client, SUM(calls) AS n FROM $ALL GROUP BY client')) kinds[r.client] = r.n;
    const t = q('SELECT SUM(calls) AS calls, SUM(errors) AS errors, SUM(server_errors) AS server_errors, MIN(day) AS first FROM $ALL')[0];
    const users = this.one('SELECT COUNT(DISTINCT user_id) AS n FROM api_calls WHERE at >= ?', since).n;

    // Periods from the start (or the first record, for all time) to today.
    const start = days == null ? new Date(`${t.first || dayStr(today)}T12:00`) : ago(days - 1);
    const span = Math.round((today - start) / 86400000) + 1;
    const unit = span <= 120 ? 'day' : span <= 730 ? 'week' : 'month';
    const periodOf = (dayText) => {
      const d = new Date(`${dayText}T12:00`);
      if (unit === 'week') d.setDate(d.getDate() - ((d.getDay() + 6) % 7)); // weeks start on Monday
      if (unit === 'month') d.setDate(1);
      return dayStr(d);
    };
    const series = new Map();
    // Compared as dates, not times: before noon, today's noon is still ahead and today would drop off.
    for (let d = new Date(`${periodOf(dayStr(start))}T12:00`); dayStr(d) <= dayStr(today);) {
      series.set(dayStr(d), Object.fromEntries(CLIENT_KINDS.map((k) => [k, 0])));
      if (unit === 'day') d.setDate(d.getDate() + 1); else if (unit === 'week') d.setDate(d.getDate() + 7); else d.setMonth(d.getMonth() + 1);
    }
    for (const r of q('SELECT day, client, SUM(calls) AS n FROM $ALL GROUP BY day, client')) {
      const p = series.get(periodOf(r.day));
      if (p) p[r.client] = (p[r.client] || 0) + r.n;
    }
    const named = (client) => q('SELECT name, SUM(calls) AS calls, SUM(errors) AS errors FROM $ALL'
      + " WHERE client = ? AND name != '' GROUP BY name ORDER BY calls DESC, name LIMIT ?", client, top);
    const people = this.peopleActivity(since, sinceDay);
    return {
      days,
      unit,
      retention_days: API_CALL_RETENTION_DAYS,
      totals: { calls: t.calls || 0, ...kinds, errors: t.errors || 0, server_errors: t.server_errors || 0, users, unique_users: people.length },
      retention: this.userRetention(days, sinceDay, dayStr(today)),
      series: [...series].map(([period, counts]) => ({ period, ...counts })),
      mcp_tools: named('mcp'),
      cli_commands: named('cli'),
      routes: q('SELECT method, route, SUM(calls) AS calls, SUM(errors) AS errors FROM $ALL'
        + ' GROUP BY method, route ORDER BY calls DESC, route LIMIT ?', top),
      track_people: this.trackPeople,
      searches: this.searchStats({ days }),
      people,
      users_total: this.one('SELECT COUNT(*) AS n FROM users').n,
    };
  }

  /**
   * Retention across the same signed-in activity as People. Compare the selected period
   * through today with the equally long period immediately before it. Exact-day returns
   * use the last `days` complete local dates so nobody is marked absent partway through a day.
   */
  userRetention(days, sinceDay, today) {
    const returnStart = days == null ? '' : shiftDay(today, -days);
    const period = days == null ? null : {
      previous_start: shiftDay(sinceDay, -days), previous_end: shiftDay(sinceDay, -1),
      current_start: sinceDay, current_end: today, previous_users: 0, retained_users: 0,
    };
    const byDay = [1, 7, 30].map((day) => ({
      day, first_seen_start: days == null ? null : shiftDay(returnStart, -day),
      first_seen_end: shiftDay(today, -day - 1), eligible_users: 0, retained_users: 0,
    }));
    const grids = ['day', 'week', 'month'].map((unit) => [unit, cohortGrid(unit, returnStart, today)]);
    // Before the earliest window we only need to know that this isn't a new user.
    // Collapse that history to one empty marker per account. UNION deduplicates days
    // across sources, then the aggregate returns one row per account.
    const oldest = period ? [period.previous_start, ...byDay.map((r) => r.first_seen_start)].sort()[0] : '';
    const cutoff = oldest ? new Date(`${oldest}T00:00`).getTime() / 1000 : 0;
    // Visits have the most events. Apply the chart's date shortcut to the
    // newest views, using normal date conversion for the rest.
    const recent = new Date(`${shiftDay(today, 1 - CALENDAR_PERIODS)}T00:00`);
    const [day, boundaries] = calendarGroup('at', recent, CALENDAR_PERIODS);
    const activity = this.all(`
      SELECT MIN(day) AS first_day, MAX(day) AS last_day, MAX(day) FILTER (WHERE day < ?) AS previous_day,
             group_concat(day, ',') FILTER (WHERE day >= ? AND day < ?) AS return_days
      FROM (
        SELECT user_id, CASE WHEN at < ? THEN '' ELSE date(at, 'unixepoch', 'localtime') END AS day
          FROM api_calls WHERE user_id IS NOT NULL
        UNION SELECT user_id, CASE WHEN day < ? THEN '' ELSE day END FROM api_calls_user_daily
        UNION SELECT viewer_id, CASE WHEN at < ? THEN '' WHEN at < ? THEN date(at, 'unixepoch', 'localtime') ELSE ${day} END
          FROM views WHERE viewer_id IS NOT NULL
      ) AS active_days GROUP BY user_id`, sinceDay, returnStart, today, cutoff, oldest, cutoff, recent.getTime() / 1000, ...boundaries);
    for (const user of activity) {
      if (period && user.previous_day && user.previous_day >= period.previous_start) {
        period.previous_users++;
        if (user.last_day >= sinceDay) period.retained_users++;
      }
      if (!user.first_day) continue;
      const active = new Set(user.return_days?.split(','));
      for (const [, grid] of grids) grid.add(user.first_day, active);
      for (const row of byDay) {
        if (user.first_day > row.first_seen_end || (row.first_seen_start && user.first_day < row.first_seen_start)) continue;
        row.eligible_users++;
        if (active.has(shiftDay(user.first_day, row.day))) row.retained_users++;
      }
    }
    if (period) period.rate = period.previous_users ? period.retained_users / period.previous_users : null;
    for (const row of byDay) row.rate = row.eligible_users ? row.retained_users / row.eligible_users : null;
    return { period, by_day: byDay, cohorts: Object.fromEntries(grids.map(([unit, grid]) => [unit, grid.result()])) };
  }

  /**
   * Each user's activity from `since` (`sinceDay` for the daily totals): API calls by kind
   * of client, errors, distinct pages uploaded and viewed, and when they were last seen.
   * The full table lists active users, busiest first. Calls come from the detailed rows and,
   * past those, from the per-user daily totals; views only from views kept with a viewer.
   */
  peopleActivity(since, sinceDay, userId = null) {
    const only = userId == null ? '' : ' AND user_id = ?';
    const more = userId == null ? [] : [userId];
    const users = this.all('SELECT id, name, is_admin FROM users' + (userId == null ? '' : ' WHERE id = ?'), ...more);
    const people = new Map(users.map((u) => [u.id, {
      name: u.name, admin: !!u.is_admin, calls: 0, ...Object.fromEntries(CLIENT_KINDS.map((k) => [k, 0])),
      errors: 0, pages_uploaded: 0, views: 0, pages: 0, last_seen: null }]));
    const seen = (p, t) => { if (t != null && (p.last_seen == null || t > p.last_seen)) p.last_seen = t; };
    for (const r of this.all('SELECT user_id, client, SUM(calls) AS calls, SUM(errors) AS errors, MAX(at) AS last FROM'
      + ` (SELECT user_id, client, 1 AS calls, CASE WHEN status >= 400 THEN 1 ELSE 0 END AS errors, at FROM api_calls WHERE user_id IS NOT NULL AND at >= ?${only}`
      + ` UNION ALL SELECT user_id, client, calls, errors, NULL AS at FROM api_calls_user_daily WHERE day >= ?${only}) AS c GROUP BY user_id, client`,
    since, ...more, sinceDay, ...more)) {
      const p = people.get(r.user_id);
      if (!p) continue;
      p[r.client] = (p[r.client] || 0) + r.calls;
      p.calls += r.calls;
      p.errors += r.errors;
      seen(p, r.last);
    }
    // A day's totals say only the day: count it as that day's noon.
    for (const r of this.all(`SELECT user_id, MAX(day) AS day FROM api_calls_user_daily WHERE day >= ?${only} GROUP BY user_id`, sinceDay, ...more)) {
      const p = people.get(r.user_id);
      if (p) seen(p, new Date(`${r.day}T12:00`).getTime() / 1000);
    }
    // Credit each version's author once per page, even when someone else owns it.
    for (const r of this.all('SELECT author_id, COUNT(DISTINCT artifact_id) AS pages_uploaded FROM versions'
      + ` WHERE author_id IS NOT NULL AND created_at >= ?${userId == null ? '' : ' AND author_id = ?'} GROUP BY author_id`, since, ...more)) {
      const p = people.get(r.author_id);
      if (p) p.pages_uploaded = r.pages_uploaded;
    }
    for (const r of this.all('SELECT viewer_id, COUNT(*) AS views, COUNT(DISTINCT artifact_id) AS pages, MAX(at) AS last FROM views'
      + ` WHERE viewer_id IS NOT NULL AND at >= ?${userId == null ? '' : ' AND viewer_id = ?'} GROUP BY viewer_id`, since, ...more)) {
      const p = people.get(r.viewer_id);
      if (!p) continue;
      Object.assign(p, { views: r.views, pages: r.pages });
      seen(p, r.last);
    }
    // Keep the active population in sync with retention. A single account always gets its totals.
    return [...people.values()].filter((p) => userId != null || p.calls || p.views)
      .sort((a, b) => (b.calls + b.views) - (a.calls + a.views) || a.name.localeCompare(b.name));
  }

  /**
   * One user's activity for admins, over the last `days` (or all of it): their totals as in
   * peopleActivity, the MCP tools and CLI commands they used most, and the pages they viewed,
   * most recent first. A page the asking admin can't see (another user's private page, or one
   * in the trash) is counted but not named.
   */
  personActivity(name, { days = 30, top = 10, pages = 100 } = {}, viewerId = null) {
    const u = this.one('SELECT id, name, is_admin, created_at FROM users WHERE name = ?', String(name ?? '').trim().toLowerCase());
    if (!u) throw new ApiError(404, 'no such user');
    const { since, sinceDay } = usageWindow(days);
    const [totals] = this.peopleActivity(since, sinceDay, u.id);
    const tools = this.all('SELECT client, name, SUM(calls) AS calls, SUM(errors) AS errors FROM'
      + " (SELECT client, name, 1 AS calls, CASE WHEN status >= 400 THEN 1 ELSE 0 END AS errors FROM api_calls WHERE user_id = ? AND at >= ? AND name != ''"
      + " UNION ALL SELECT client, name, calls, errors FROM api_calls_user_daily WHERE user_id = ? AND day >= ? AND name != '') AS c"
      + ' GROUP BY client, name ORDER BY calls DESC, name LIMIT ?', u.id, since, u.id, sinceDay, top);
    const viewed = this.all('SELECT a.id, a.slug, a.title, a.state, a.visibility, a.owner_id, a.team_id, COUNT(*) AS views, MAX(x.at) AS last FROM views x'
      + ' JOIN artifacts a ON a.id = x.artifact_id WHERE x.viewer_id = ? AND x.at >= ? GROUP BY a.id ORDER BY last DESC', u.id, since);
    const viewer = this.access(viewerId);
    const shown = [], hidden = { pages: 0, views: 0 };
    let more = 0;
    for (const a of viewed) {
      if (!viewer.page(a).read) { hidden.pages++; hidden.views += a.views; }
      else if (shown.length < pages) shown.push({ slug: a.slug, title: a.title, url: pageUrl(a.slug), views: a.views, last: a.last });
      else more++;
    }
    return {
      name: u.name,
      admin: !!u.is_admin,
      days,
      track_people: this.trackPeople,
      totals,
      tools: tools.map((r) => ({ ...r })),
      pages: shown,
      more_pages: more,
      hidden,
    };
  }

  // Account for exactly one known write. Any other local changes force a
  // fresh aggregate at the next read. A rollback can include inserts too.
  #trackViewCounts(insert, pageId) {
    const tally = this.memo.get('view-counts');
    if (!tally) return;
    if (this.db.isTransaction || insert?.changes !== 1) {
      this.memo.delete('view-counts');
      return;
    }
    tally.changes++;
    if (pageId == null) return;
    tally.counts.set(pageId, (tally.counts.get(pageId) ?? 0) + 1);
    if (tally.counts.size > MAX_VIEW_COUNTS) this.memo.delete('view-counts');
  }

  countView(a, n, visit, via, viewerId = null) {
    if (!visit) return;
    const [ip, ua] = visit;
    if (BOT_UA_RE.test(ua || '')) return;
    const t = now();
    const visitor = sha256(`${this.visitorSecret}|${localDay(t)}|${ip}|${ua}`).slice(0, 16);
    const insert = this.run('INSERT INTO views (artifact_id, n, at, visitor, via, viewer_id) VALUES (?,?,?,?,?,?)',
      a.id, n ?? a.latest_version, t, visitor, via, viewerId != null && this.trackPeople ? viewerId : null);
    this.#trackViewCounts(insert, a.id);
  }

  /** Owner-only traffic report for one page (a read: found by name as pages are). */
  views(userId, slug, days = VIEW_REPORT_DAYS) {
    const a = this.readable(slug, userId);
    if (!this.access(userId).owns(a)) throw new ApiError(403, `'${a.slug}' belongs to ${a.owner}`);
    const total = this.one('SELECT COUNT(*) AS views, COUNT(DISTINCT visitor) AS visitors, MAX(at) AS last'
      + ' FROM views WHERE artifact_id = ?', a.id);
    // The last `days` local days, today included, from midnight on the first (as on /stats).
    const byDay = this.all("SELECT date(at, 'unixepoch', 'localtime') AS day, COUNT(*) AS views,"
      + ' COUNT(DISTINCT visitor) AS visitors FROM views WHERE artifact_id = ? AND at >= ?'
      + ' GROUP BY day ORDER BY day DESC', a.id, dayStart(days - 1).getTime() / 1000);
    const byVersion = this.all('SELECT n, COUNT(*) AS c FROM views WHERE artifact_id = ? GROUP BY n ORDER BY n', a.id);
    const byVia = this.all('SELECT via, COUNT(*) AS c FROM views WHERE artifact_id = ? GROUP BY via', a.id);
    return {
      slug: a.slug,
      views: total.views,
      visitor_days: total.visitors, // a visitor counts once per day, so this is visitor-days over all time
      last_viewed_at: total.last,
      [`last_${days}_days`]: byDay.map((r) => ({ ...r })),
      by_version: Object.fromEntries(byVersion.map((r) => [String(r.n), r.c])),
      by_link: Object.fromEntries(byVia.map((r) => [r.via, r.c])),
    };
  }

  /**
   * A page's activity, for anyone who can read it: when it was made, its views and viewers,
   * and the signed-in people among them, latest first. A guest is known only by a hash that
   * changes daily, so one who comes back another day is another viewer. Names are for
   * signed-in readers, and on a private page for its owner alone: its readers there are its
   * invitations, which nobody else may list (see collaborators).
   */
  activity(viewerId, slug) {
    const a = this.readable(slug, viewerId);
    const hidden = viewerId == null ? 'signed-out' : a.visibility === 'private' && !this.access(viewerId).owns(a) ? 'private' : null;
    const t = this.one('SELECT COUNT(*) AS views, COUNT(DISTINCT viewer_id) AS people,'
      + ' COUNT(DISTINCT CASE WHEN viewer_id IS NULL THEN visitor END) AS guests, MAX(at) AS last FROM views WHERE artifact_id = ?', a.id);
    const people = hidden ? null : this.all('SELECT u.id, u.name, COUNT(*) AS views, MAX(v.at) AS last FROM views v JOIN users u ON u.id = v.viewer_id'
      + ' WHERE v.artifact_id = ? GROUP BY u.id, u.name ORDER BY last DESC, u.id LIMIT ?', a.id, ACTIVITY_PEOPLE);
    return {
      slug: a.slug,
      owner: displayName(a.owner, viewerId),
      created_at: a.created_at,
      views: t.views,
      viewers: t.people + t.guests,
      guests: t.guests,
      last_viewed_at: t.last,
      track_people: this.trackPeople,
      people: people && people.map((p) => ({
        name: p.name, views: p.views, last_viewed_at: p.last,
        ...(p.id === a.owner_id ? { owner: true } : {}), ...(p.id === viewerId ? { you: true } : {}),
      })),
      ...(hidden ? { people_hidden: hidden } : { more_people: Math.max(t.people - people.length, 0) }),
    };
  }

  /** Resolve access once for the entry, file list and any requested file contents. */
  diff(slug, viewerId, from, to, of = 'text', { file = null, proposal = null } = {}) {
    if (proposal != null) {
      // An unpublished update has no version or file manifest of its own.
      const { page, base_version: base, source } = this.maintenance.pending(viewerId, slug, proposal);
      if (file != null || !['text', 'source'].includes(of)) throw new ApiError(400, 'proposals support only text or source comparisons');
      return { from: base, proposed: true, files: [], entry: compareEntry(page, of, this.readVersion(page, base).source, source) };
    }
    const page = this.readable(slug, viewerId);
    if (!['text', 'source', 'files', 'claims'].includes(of)) throw new ApiError(400, 'of must be text, source, claims or files');
    if (of === 'claims' && file != null) throw new ApiError(400, 'compare claims separately from file changes');
    if (of === 'files' && file != null) throw new ApiError(400, 'choose a file or request the file list');
    to ??= page.latest_version;
    from ??= Math.max(to - 1, 1);
    return compareVersions(page, this.readVersion(page, from), this.readVersion(page, to), of, file);
  }

  // --- page data -------------------------------------------------------------------
  /**
   * Who may do what with a page's data. Reading it takes being able to read the page. The
   * owner may always write. Anyone else may only on a page that says it keeps data
   * (<meta name="html-server-data">, in its latest version): their own values ('mine') whoever
   * they are, invited viewers and commenters too, and 'each' and 'shared' when signed in, or anyone when the page says
   * shared-write=anyone; shared-write=owner keeps 'shared' to the owner.
   * `anon`: the id a browser that isn't signed in keeps for itself.
   */
  #dataAccess(slug, viewerId, scope, anon, write) {
    if (!DATA_SCOPES.includes(scope)) throw new ApiError(400, `scope must be one of ${DATA_SCOPES.join(', ')}`);
    const a = this.readable(slug, viewerId);
    if (a.state !== ACTIVE) throw new ApiError(404, 'no such artifact');
    if (anon != null && !/^[A-Za-z0-9_-]{16,64}$/.test(anon)) throw new ApiError(400, 'bad reader id');
    const reader = scope === 'shared' ? '' : viewerId != null ? `u${viewerId}` : anon != null ? `a${anon}` : null;
    const access = this.access(viewerId).page(a), owner = access.owner;
    if (write && !owner) {
      if (!access.writeData && scope !== 'mine') throw new ApiError(403, 'you need editor access to change data that others see here');
      const { saves, sharedWrite: mode } = pageDeclarations(this.readVersion(a).source.toString('utf8'));
      if (!saves) throw new ApiError(403, `'${a.slug}' doesn't keep data from its readers; its owner can write to it`);
      if (scope === 'shared' && mode === 'owner') throw new ApiError(403, `only ${a.owner} writes this page's shared data`);
      if (scope !== 'mine' && viewerId == null && mode !== 'anyone') throw new ApiError(401, 'sign in to write this');
    }
    if (reader == null && (write || scope === 'mine')) throw new ApiError(401, 'sign in to keep data of your own on this page');
    return { a, reader, owner };
  }

  #dataItem(r, reader, viewerId) {
    return {
      key: r.key, value: JSON.parse(r.value), rev: r.rev, updated_at: r.updated_at,
      by: r.author ? displayName(r.author, viewerId) : null,
      ...(r.scope === 'each' ? { mine: r.reader === reader } : {}),
    };
  }

  /** A page's data in one scope, by key: 'shared' and 'mine' one item a key; 'each' every reader's. `key` narrows it to one. */
  pageData(slug, viewerId, scope, { key, anon, snapshot = false } = {}) {
    const { a, reader } = this.#dataAccess(slug, viewerId, scope, anon, false);
    const rows = this.all('SELECT d.scope, d.reader, d.key, d.value, d.rev, d.updated_at, u.name AS author FROM page_data d'
      + ' LEFT JOIN users u ON u.id = d.author_id WHERE d.artifact_id = ? AND d.scope = ?'
      + `${scope === 'each' ? '' : ' AND d.reader = ?'}${key != null ? ' AND d.key = ?' : ''} ORDER BY d.key, d.updated_at, d.reader`,
    ...[a.id, scope, ...(scope === 'each' ? [] : [reader]), ...(key != null ? [key] : [])]);
    const items = rows.map((r) => this.#dataItem(r, reader, viewerId));
    return snapshot ? { items, initialized: !!a.shared_initialized } : items;
  }

  /**
   * Set one value. `ifRev`: the rev it was read at (0: it must not be there yet); refused with
   * a 409 if it has changed since, so two readers adding to one list don't lose either's.
   */
  setPageData(slug, viewerId, scope, key, value, { anon, ifRev } = {}) {
    const { a, reader } = this.#dataAccess(slug, viewerId, scope, anon, true);
    const [row] = this.#writeData(a, reader, viewerId, scope, [{ key, value, ifRev }], false);
    this.#dataChanged({ artifactId: a.id, scope, items: [this.#eventItem(row)] });
    return this.#dataItem(row, reader, viewerId);
  }

  // --- live drafts (src/live-notes.js) ------------------------------------------------
  /** A note's live draft: { state, gen, base_version, unsaved, updated_by, updated_at }, or null. */
  liveDraft(artifactId) {
    const row = this.one('SELECT state, gen, base_version, unsaved, updated_by, updated_at FROM live_drafts WHERE artifact_id = ?', artifactId);
    return row ? { ...row, state: Buffer.from(row.state), unsaved: !!row.unsaved } : null;
  }
  createLiveDraft(id, state, gen, base) {
    this.run('INSERT INTO live_drafts (artifact_id, state, gen, base_version, updated_at) VALUES (?, ?, ?, ?, ?)',
      id, Buffer.from(state), gen, base, now());
  }
  saveLiveDraft(id, { state, gen, base, unsaved, by, previous = gen }) {
    const result = this.run('UPDATE live_drafts SET state = ?, gen = ?, base_version = ?, unsaved = ?, updated_by = ?, updated_at = ? WHERE artifact_id = ? AND gen = ?',
      Buffer.from(state), gen, base, unsaved ? 1 : 0, by ?? null, now(), id, previous);
    if (!result.changes) throw new ApiError(409, 'this draft has been replaced');
  }

  /**
   * Several values at once, all or none: `items` is [{ key, value, if_rev }] (`delete: true`
   * removes the key, if_rev checked as for a set). For a board laying out many things at once.
   */
  setPageDataBatch(slug, viewerId, scope, items, { anon, initialize } = {}) {
    const first = initialize !== undefined;
    if (first && (scope !== 'shared' || !Number.isSafeInteger(initialize) || initialize < 1)) throw new ApiError(400, 'initialize needs a shared scope and a version number');
    if (!Array.isArray(items) || (!first && !items.length)) throw new ApiError(400, 'items must be a list of {key, value} (or {key, delete: true})');
    // The whole initial layout must fit in one transaction, including labels.
    const max = first ? MAX_DATA_SHARED_KEYS : MAX_DATA_BATCH;
    if (items.length > max) throw new ApiError(413, `at most ${max} items at once`);
    if (first && (items.some((i) => i?.delete) || new Set(items.map((i) => i?.key)).size !== items.length)) {
      throw new ApiError(400, 'initialize needs distinct keys with values');
    }
    const { a, reader } = this.#dataAccess(slug, viewerId, scope, anon, true);
    const rows = this.#writeData(a, reader, viewerId, scope, items, true, initialize);
    const done = rows.filter(Boolean);
    for (let i = 0; i < done.length; i += MAX_DATA_BATCH) {
      this.#dataChanged({ artifactId: a.id, scope, items: done.slice(i, i + MAX_DATA_BATCH).map((r) => this.#eventItem(r)) });
    }
    return rows.map((r, i) => (r?.deleted ? { key: items[i].key, deleted: true } : r ? this.#dataItem(r, reader, viewerId) : { key: items[i].key, deleted: false }));
  }

  #eventItem(r) {
    return r.deleted ? { key: r.key, reader: r.reader, deleted: true, rev: r.rev ?? null, updated_at: now() }
      : { key: r.key, reader: r.reader, value: JSON.parse(r.value), rev: r.rev, updated_at: r.updated_at, author: r.author };
  }

  // One quota calculation for the whole transaction. Each change sees the previous
  // item's effect, including a delete and recreation of the same key in one batch.
  #writeData(a, reader, viewerId, scope, items, batch, initialize) {
    return this.tx(() => {
      if (initialize !== undefined) {
        const result = this.run('UPDATE artifacts SET shared_initialized = 1 WHERE id = ? AND latest_version = ? AND shared_initialized = 0', a.id, initialize);
        if (!result.changes) throw new ApiError(409, 'shared data already initialized or the page changed. Read it again');
      }
      const usage = this.one('SELECT COALESCE(SUM(octet_length(value)), 0) AS bytes,'
        + ' COUNT(CASE WHEN scope = ? AND reader = ? THEN 1 END) AS keys,'
        + ' (SELECT data_rev_floor FROM artifacts WHERE id = ?) AS floor FROM page_data WHERE artifact_id = ?', scope, reader, a.id, a.id);
      const most = scope === 'shared' ? MAX_DATA_SHARED_KEYS : MAX_DATA_READER_KEYS;
      const author = viewerId == null ? null : this.userName(viewerId);
      const keys = [...new Set(items.map((item) => item?.key).filter((key) => typeof key === 'string'))];
      const existing = new Map();
      // Stay below the Worker's bound-parameter limit, even for a full batch.
      for (let i = 0; i < keys.length; i += 90) {
        const part = keys.slice(i, i + 90);
        for (const r of this.all('SELECT key, rev, octet_length(value) AS bytes FROM page_data'
          + ` WHERE artifact_id = ? AND scope = ? AND reader = ? AND key IN (${part.map(() => '?').join(',')})`,
        a.id, scope, reader, ...part)) existing.set(r.key, r);
      }
      let floor = usage.floor;
      const rows = items.map((item, i) => {
        try {
          if (!item || typeof item !== 'object' || Array.isArray(item)) throw new ApiError(400, 'give {key, value} or {key, delete: true}');
          const { key, value } = item;
          if (typeof key !== 'string' || !/^[\w.:/-]{1,200}$/.test(key)) throw new ApiError(400, 'a key is 1-200 letters, digits or _ . : / -');
          const ifRev = item.if_rev ?? item.ifRev;
          if (ifRev != null && !Number.isSafeInteger(ifRev)) throw new ApiError(400, 'if_rev must be a whole number');
          const old = existing.get(key);
          if (ifRev != null && (old?.rev ?? 0) !== ifRev) {
            throw new ApiError(409, old ? `'${key}' is at rev ${old.rev} now, but you read rev ${ifRev}; read it again` : `'${key}' is no longer there; read it again`);
          }
          usage.bytes -= old?.bytes ?? 0;
          if (item.delete === true) {
            if (!old) return null;
            this.run('DELETE FROM page_data WHERE artifact_id = ? AND scope = ? AND reader = ? AND key = ?', a.id, scope, reader, key);
            floor = Math.max(floor, old.rev);
            usage.keys--;
            existing.delete(key);
            return { key, reader, deleted: true, rev: old.rev };
          }
          if (value === undefined) throw new ApiError(400, 'give a value (any JSON)');
          const json = JSON.stringify(value);
          const bytes = Buffer.byteLength(json);
          if (bytes > MAX_DATA_VALUE_BYTES) throw new ApiError(413, `a value is at most ${MAX_DATA_VALUE_BYTES / 1024} KB as JSON`);
          if (!old) usage.keys++;
          if (usage.keys > most) throw new ApiError(413, `this page keeps at most ${most} ${scope === 'shared' ? 'shared keys' : 'keys for each reader'}`);
          usage.bytes += bytes;
          if (usage.bytes > MAX_DATA_PAGE_BYTES) throw new ApiError(413, `this page's data is full (${MAX_DATA_PAGE_BYTES / 1024 / 1024} MB)`);
          const rev = (old?.rev ?? floor) + 1, updated_at = now();
          this.run('INSERT INTO page_data (artifact_id, scope, reader, key, value, rev, author_id, updated_at) VALUES (?,?,?,?,?,?,?,?)'
            + ' ON CONFLICT(artifact_id, scope, reader, key) DO UPDATE SET value = excluded.value, rev = excluded.rev, author_id = excluded.author_id, updated_at = excluded.updated_at',
          a.id, scope, reader, key, json, rev, viewerId, updated_at);
          existing.set(key, { rev, bytes });
          return { key, reader, scope, value: json, rev, author, updated_at };
        } catch (e) {
          if (batch && e instanceof ApiError) throw new ApiError(e.status, `items[${i}]: ${e.message}`);
          throw e;
        }
      });
      if (floor > usage.floor) this.#rememberDeleted(a.id, floor);
      if (scope === 'shared' && !a.shared_initialized && initialize === undefined && rows.some(Boolean)) {
        this.run('UPDATE artifacts SET shared_initialized = 1 WHERE id = ?', a.id);
      }
      return rows;
    });
  }

  #rememberDeleted(id, rev) {
    if (rev) this.run('UPDATE artifacts SET data_rev_floor = ? WHERE id = ? AND data_rev_floor < ?', rev, id, rev);
  }

  /**
   * Delete one's value at `key` (in 'shared', everyone's one value). With no key, the page's
   * owner empties the whole scope, every reader's values included. Returns how many went.
   */
  deletePageData(slug, viewerId, scope, key, { anon } = {}) {
    const { a, reader, owner } = this.#dataAccess(slug, viewerId, scope, anon, true);
    if (key == null) {
      if (!owner) throw new ApiError(403, `only ${a.owner} can empty this page's data; give a key to delete your own`);
      const where = 'FROM page_data WHERE artifact_id = ? AND scope = ?';
      const n = this.tx(() => {
        const row = this.one(`SELECT COUNT(*) AS n, MAX(rev) AS rev ${where}`, a.id, scope);
        this.#rememberDeleted(a.id, row.rev);
        if (scope === 'shared' && !a.shared_initialized) this.run('UPDATE artifacts SET shared_initialized = 1 WHERE id = ?', a.id);
        this.run(`DELETE ${where}`, a.id, scope);
        return Number(row.n);
      });
      if (n) this.#dataChanged({ artifactId: a.id, scope, cleared: true });
      return n;
    }
    const [gone] = this.#writeData(a, reader, viewerId, scope, [{ key, delete: true }], false);
    if (gone) this.#dataChanged({ artifactId: a.id, scope, items: [this.#eventItem(gone)] });
    return gone ? 1 : 0;
  }

  // --- comments --------------------------------------------------------------------
  comments(slug, viewerId, n, thread) {
    const a = this.readable(slug, viewerId);
    const access = this.access(viewerId).page(a);
    const where = ['c.artifact_id = ?'], args = [a.id];
    if (n != null) { where.push('c.n = ?'); args.push(n); }
    if (thread != null) { where.push('(c.id = ? OR c.parent_id = ?)'); args.push(thread, thread); }
    return this.all(COMMENT_SELECT + ' WHERE ' + where.join(' AND ') + ' ORDER BY c.id', ...args)
      .map((c) => commentForViewer(c, viewerId, access));
  }

  /** The open threads a reader sees in Review. A cursor follows the last
   * (thread descending, reply ascending) pair, so even one long thread is
   * bounded and resolving a thread between requests never skips the next. */
  openFeedback(slug, viewerId, { version, since, cursor, limit = 10, threadId, compact } = {}) {
    const viewer = this.access(viewerId);
    const a = this.#readable(slug, viewer);
    if (a.state !== ACTIVE) throw new ApiError(409, 'restore the page before reviewing feedback');
    const access = viewer.page(a);
    if (limit < 1 || limit > 50) throw new ApiError(400, 'limit must be 1–50');
    const where = ['c.artifact_id = ?', 'c.parent_id IS NULL', 'c.resolved_at IS NULL'];
    const args = [a.id];
    if (threadId != null) { where.push('c.id = ?'); args.push(threadId); }
    if (version != null) {
      if (version < 1 || version > a.latest_version) throw new ApiError(404, 'no such version');
      where.push('c.n = ?');
      args.push(version);
    }
    if (since != null) {
      if (!Number.isFinite(since)) throw new ApiError(400, 'since must be a time');
      where.push('(c.created_at > ? OR EXISTS (SELECT 1 FROM comments x WHERE x.parent_id = c.id AND x.created_at > ?))');
      args.push(since, since);
    }
    let thread;
    if (cursor != null) {
      if (!/^[1-9]\d*:\d+$/.test(cursor) || cursor.split(':').some((n) => Number(n) > 2147483647)) {
        throw new ApiError(400, 'use next_cursor from get_open_feedback or omit cursor to start again');
      }
      const [parent, reply] = cursor.split(':').map(Number);
      thread = parent;
      where.push('(c.id < ? OR (c.id = ? AND r.id > ?))');
      args.push(parent, parent, reply);
    }
    const rows = this.all('SELECT c.id, c.n AS version, c.anchor, c.author_id, u.name AS author, c.body, c.created_at,'
      + ' r.id AS reply, ru.name AS respondent, r.body AS response, r.created_at AS replied_at'
      + ' FROM comments c JOIN users u ON u.id = c.author_id LEFT JOIN comments r ON r.parent_id = c.id'
      + ' LEFT JOIN users ru ON ru.id = r.author_id WHERE ' + where.join(' AND ') + ' ORDER BY c.id DESC, r.id LIMIT ?', ...args, limit + 1);
    const threads = [];
    let used = 0, size = 0;
    for (const row of rows.slice(0, limit)) {
      const start = threads.at(-1)?.id !== row.id;
      const chars = (start ? row.body.length : 0) + (row.response?.length ?? 0);
      if (used && size + chars > 24000) break;
      if (start) threads.push({
        id: row.id, version: row.version, stale: row.version < a.latest_version, continued: row.id === thread,
        review_url: `/review/${encodePath(a.slug)}?v=${row.version}#comment-${row.id}`,
        can_resolve: access.changeComment(row.author_id), author: displayName(row.author, viewerId),
        body: feedbackText(row.body), created_at: row.created_at,
        ...commentTarget(row.anchor, true), replies: [],
      });
      if (row.reply != null) threads.at(-1).replies.push({ id: row.reply, author: displayName(row.respondent, viewerId), body: feedbackText(row.response), created_at: row.replied_at });
      used++;
      size += chars;
    }
    if (compact) {
      for (const t of threads) {
        delete t.review_url;
        delete t.created_at;
        for (const reply of t.replies) delete reply.created_at;
      }
    }
    const last = rows[used - 1];
    return { name: a.slug, latest_version: a.latest_version, can_edit: access.publish, threads,
      next_cursor: used < rows.length ? `${last.id}:${last.reply ?? 0}` : null };
  }

  /**
   * The comments waiting on a user: open (unresolved) top-level comments on their own active
   * pages, newest first, each with its replies and whether the page has moved on since
   * (`stale`: it was made on an older version). A named reader or editor can also request
   * one page by `slug`. `since` limits results to comments made after that time.
   */
  openComments(userId, { slug, since, limit = LIST_LIMIT } = {}) {
    const page = slug != null ? this.exact(slug, userId) : null;
    if (page && !this.access(userId).page(page).openThreads) throw new ApiError(403, `'${page.slug}' belongs to ${page.owner}`);
    if (since != null && !Number.isFinite(since)) throw new ApiError(400, 'since must be a time');
    const where = `c.parent_id IS NULL AND c.resolved_at IS NULL AND a.state = ? AND ${page ? 'a.id = ?' : 'a.owner_id = ?'}${since != null ? ' AND c.created_at > ?' : ''}`;
    const args = [ACTIVE, page ? page.id : userId, ...(since != null ? [since] : [])];
    const from = 'FROM comments c JOIN artifacts a ON a.id = c.artifact_id';
    const rows = this.all(`SELECT c.id, c.n AS version, c.body, c.created_at, c.anchor, u.name AS author, a.slug, a.title, a.latest_version ${from}`
      + ` JOIN users u ON u.id = c.author_id WHERE ${where} ORDER BY c.created_at DESC, c.id DESC LIMIT ?`, ...args, limit);
    const replies = this.all(`SELECT r.id, r.parent_id, r.body, r.created_at, u.name AS author FROM comments r JOIN comments c ON c.id = r.parent_id`
      + ` JOIN artifacts a ON a.id = c.artifact_id JOIN users u ON u.id = r.author_id WHERE ${where} ORDER BY r.id`, ...args);
    return rows.map((c) => ({
      id: c.id, page: c.slug, title: c.title, url: pageUrl(c.slug), version: c.version, latest_version: c.latest_version, stale: c.version < c.latest_version,
      author: displayName(c.author, userId), body: c.body, created_at: c.created_at, ...commentSummary(c.anchor),
      replies: replies.filter((r) => r.parent_id === c.id).map((r) => ({ id: r.id, author: displayName(r.author, userId), body: r.body, created_at: r.created_at })),
    }));
  }

  addComment(userId, slug, body, n, parentId, anchor, claim) {
    body = typeof body === 'string' ? body.trim() : '';
    anchor = commentAnchor(anchor, parentId ? undefined : claim);
    if (anchor && parentId) throw new ApiError(400, 'a reply has no quote of its own: it answers the comment it is under');
    if (!body || body.length > MAX_COMMENT_CHARS) throw new ApiError(400, `comment must be 1-${MAX_COMMENT_CHARS} characters`);
    const a = this.readable(slug, userId);
    if (a.state !== ACTIVE) throw new ApiError(409, 'restore the page before commenting on it');
    const access = this.access(userId).page(a);
    if (!access.comment) throw new ApiError(403, 'you need comment access on this page');
    if (parentId) {
      const parent = this.one('SELECT n, parent_id, anchor FROM comments WHERE id = ? AND artifact_id = ?', parentId, a.id);
      if (!parent) throw new ApiError(404, 'no such comment on this page');
      if (parent.parent_id) throw new ApiError(400, 'reply to the top-level comment, not to a reply');
      n = parent.n;
      anchor = commentAnchor(null, commentTarget(parent.anchor).claim);
    }
    n ??= a.latest_version;
    if (n < 1 || n > a.latest_version) throw new ApiError(404, 'no such version');
    const id = this.tx(() => {
      const comment = Number(this.one('INSERT INTO comments (artifact_id, n, parent_id, author_id, body, created_at, anchor) VALUES (?,?,?,?,?,?,?) RETURNING id',
        a.id, n, parentId || null, userId, body, now(), anchor).id);
      this.notifications.commented(a, { id: comment, version: n, parent: parentId }, userId);
      this.emit({ type: 'comment.added', page: a.id, version: n, by: userId, comment });
      return comment;
    });
    this.#commentsChanged(a.id);
    return commentForViewer(this.one(`${COMMENT_SELECT} WHERE c.id = ?`, id), userId, access);
  }

  /** Tell whoever has the page open live (src/live-pages.js) to read its comments again. */
  #commentsChanged(id) { for (const fn of this.commentListeners) fn(id); }

  /** A comment ID is never a capability. Recheck access even for its author. */
  commentForChange(userId, id) {
    const c = this.one('SELECT a.id, a.owner_id, a.team_id, a.state, a.visibility, c.author_id, c.parent_id'
      + ' FROM comments c JOIN artifacts a ON a.id = c.artifact_id WHERE c.id = ?', id);
    if (!c) throw new ApiError(404, 'no such comment');
    const access = this.access(userId).page(c);
    if (!access.read) throw new ApiError(404, 'no such comment');
    if (!access.changeComment(c.author_id)) {
      throw new ApiError(403, "only the comment's author with comment access or the page's owner can do that");
    }
    return { access, parent: c.parent_id, page: c.id };
  }

  resolveComment(userId, id, resolved) {
    const { access, parent, page } = this.commentForChange(userId, id);
    if (parent) throw new ApiError(400, 'resolve the top-level comment; replies go with it');
    this.tx(() => {
      const was = this.one('SELECT id, artifact_id, n, author_id, resolved_at FROM comments WHERE id = ?', id);
      this.run('UPDATE comments SET resolved_at = ? WHERE id = ?', resolved ? now() : null, id);
      if (!!was.resolved_at !== !!resolved) this.notifications.resolved(was, userId, resolved);
    });
    this.#commentsChanged(page);
    return commentForViewer(this.one(`${COMMENT_SELECT} WHERE c.id = ?`, id), userId, access);
  }

  deleteComment(userId, id) {
    const { access, page } = this.commentForChange(userId, id);
    this.run('DELETE FROM comments WHERE id = ?', id); // replies cascade
    this.#commentsChanged(page);
    // Removing the last comment can put this page back in the review queue.
    return { deleted: id, ...(access.reviewer && { needs_review: access.needsReview }) };
  }
}

