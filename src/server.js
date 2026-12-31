// The HTTP server: the route table (which also generates the /api docs page) and
// its handlers. The command line (serve, create-user, put, ls, ...) is src/cli.js.
import { createServer } from 'node:http';
import { encodePublicGraph } from './graph.js';
import { compress } from './compression.js';
import { createHash } from 'node:crypto';
import { fileBytes, fileRevision } from './files.js';
import {
  CLI_FROM_GITHUB, CARD_SNIPPETS, LIST_LIMIT, MAX_BODY_BYTES, MAX_PUBLISH_LINE_BYTES, MAX_EXCERPTS, SEARCH_LIMIT, SEARCH_RATE, PAGE_SIZE, POPULAR_MAX_WEEKS, POPULAR_WEEKS, PREVIEW_CSP, RENDER_CSP, renderCsp,
  FALLBACK_URL,
  githubSignIn,
  publicOrigin,
  sso,
  RECENT_COOKIE, RECENT_KEPT, RECENT_PAGES, RECENT_SHOWN,
} from './config.js';
import { bundleMime, decodeBundle, MAX_BUNDLE_NOTE_BYTES, typedFiles } from './bundle.js';
import { SCOPES } from './permissions.js';
import { ACTIVE, TRASHED } from './lifecycle.js';
import { cliPackage } from './package.js';
import { SESSION_COOKIE, clearLoginCookie, clearSessionCookie, finishLogin, logoutUrl, sessionCookie, startLogin } from './sso.js';
import { logSignInFailure } from './sso-log.js';
import { USAGE_DAYS, VIEWS, aboutMarkdown, accountPage, apiMarkdown, mcpMarkdown, movedDocs, claimPage, claimProblemPage, claimedPage, sharedLinkPage, countLabel, deckEditPage, docsMarkdown, documentPage, editPage, galleryMenus, galleryPage, landingPage, markdownPage, pagerNav, personSection, popularList, recentPage, resultsBody, reviewPage, runPage, sheetPage, statsPage, trashPage, usageSection } from './pages.js';
import { OUTCOMES_API, OUTCOME_DAYS, TEAM_OUTCOMES_API, outcomesSection, pageOutcomes, reportTeams, teamOutcomes, teamSection } from './page-outcomes.js';
import { exampleCategories, exampleHtml, findExamples } from './examples.js';
import { DocsSearch, guidePage, guideSections, renderGuide } from './guide.js';
import { encodePath, pageUrl, parentPath, validatePath } from './paths.js';
import { Store, projectPage } from './store.js';
import { readOptions, textSlice } from './page-source.js';
import { TOOLS as MCP_TOOLS } from './mcp.js';
import { PageDelivery } from './page-delivery.js';
import { unifiedComparison } from './comparison.js';
import { ApiError } from './text.js';
import { RateLimiter, clientAddress } from './rate-limit.js';
import { attachRooms, roomHub } from './rooms.js';
import { documentSuggestions } from './live-documents.js';
import { sheetCells } from './live-sheets.js';
import { SearchLog } from './search-log.js';
import { vendorFile } from './vendor.js';
import { Webhooks, webhook, webhookInfo } from './webhooks.js';
import { wantsMarkdown, llmsTxt } from './markdown-form.js';
import { NAMED_KINDS, editorAsked } from '../public/page-address.js';
import { builtIn, typeFiles } from './built-in-types.js';
import { buildTypePage, renderTemplate, typeDefinition, typeInfo, typeNamed, typedContent, types } from './types.js';

const FILE = '(?<slug>[\\p{L}\\p{N}][\\p{L}\\p{N}\\p{M}_.-]*)'; // a page or asset name (see SLUG_RE)
const SLUG = '(?<slug>[\\p{L}\\p{N}][\\p{L}\\p{N}\\p{M}_./-]*)'; // a page or asset name (see SLUG_RE)
const RUN = '(?<rid>[a-f0-9]{24})';
const SKILL = '(?<handle>[a-f0-9]{24})';
const CID = '(?<cid>\\d+)';

/** "`?kind=document`, `?kind=sheet` or …", for the routes that take one. */
const kindFilters = (sign) => NAMED_KINDS.map((kind) => `\`${sign}kind=${kind}\``).join(', ').replace(/, (?=[^,]*$)/, ' or ');

// [method, path regex, handler, who may call it, what it does]. The /api docs page
// renders from this table, so documenting a route means filling in its row; rows
// with no description stay off the page. The bare /<slug> page route matches last.
export const ROUTES = [
  ['GET', '/(?<folder>[\\p{L}\\p{N}][\\p{L}\\p{N}\\p{M}_./-]*)/', 'folder', 'anyone*', 'Folder contents, subfolders, and scoped search. `?recursive=1` includes descendants'],
  ['POST', '/api/upload-plan', 'uploadPlan', 'token', 'Preview up to 100 destinations with the upload sharing options and JSON `{"files":[{"kind":"page","path":"report.html"}]}`. Use kind page, bundle or asset. Send each returned check as `X-Upload-Plan` on its PUT to reject a changed destination, version or audience'],
  ['PUT', `/api/publish/${SLUG}`, 'publish', 'token', 'Publish with attribution and category in one transaction. First line JSON {kind: "page", "bundle" or "content", made?, category?}, then LF and the ordinary upload body'],
  ['POST', `/api/publish/${SLUG}`, 'publish', 'token', 'Publish at a new name with the same options as `PUT /api/publish/<slug>`'],
  ['GET', `/api/bundles/${SLUG}`, 'readBundle', 'anyone*',
    'List paths, sizes, MIME types and SHA-256 hashes. Optional `?v=` (default latest), `prefix`, `offset` and `limit` (1–100, default 50).'
    + ' With `path` read one file. Then `offset` and `limit` count bytes (4–65536, default 16384) and `encoding` is auto, utf8 or base64. Continue at `next_offset` on the same version'],
  ['PATCH', `/api/bundles/${SLUG}`, 'patchBundle', 'whoever may edit it',
    'Publish one atomic version. JSON `{"base_version":3,"changes":[{"op":"edit","path":"chart.js","old_text":"Q2","new_text":"Q3"}]}`. Also add or replace (text or base64) and delete. Optional base_check, if_sha256 on existing files, note (1024 bytes), made, category and dry_run. A stale base returns 409'],
  ['PUT', `/api/bundles/${SLUG}`, 'putBundle', 'token', 'Replace the entire static folder in one version. Send JSON with a files array of relative path and base64 pairs, including index.html. Accepts the same options as a page upload'],
  ['GET', '/_bundle/(?<id>[0-9]+)/(?<n>[0-9]+)/(?<key>(?:[a-f0-9]{32}-)?[a-f0-9]{64})/(?<file>.*)', 'bundleFile', 'version file link', null],
  ['POST', `/api/artifacts/${SLUG}/preview`, 'preview', 'whoever may edit it',
    'A Markdown note as it would read with the Markdown in the body: the rendered note, for an editor\'s preview. Nothing is stored'],
  ['GET', `/api/artifacts/${SLUG}/data`, 'data', 'anyone*',
    'Page data: what a page keeps of what its readers do. `?scope=shared` (one value a key, everyone\'s), `each` (every reader\'s own value, with whose it is: votes, sign-ups)'
    + ' or `mine` (yours alone). Use `&key=` for one key. Each item has `key`, `value`, `rev`, `updated_at` and `by`. For shared data, `?snapshot=1` also reports whether the layout has been initialized'],
  ['PUT', `/api/artifacts/${SLUG}/data`, 'setData', 'anyone*',
    'Set a value: body `{"scope": "shared", "key": "agenda", "value": <any JSON>}`; `"if_rev": n` refuses (409) if it has changed since rev n (0: if it exists).'
    + ' Or several, all or none: `{"scope": "shared", "items": [{"key", "value", "if_rev"} or {"key", "delete": true}, …]}`, up to 100.'
    + ' To initialize untouched shared data once, send `initialize` with the displayed version number and `items` with up to 1,000 distinct keys and values. A concurrent change returns 409.'
    + ' The owner always may. On a private page, named viewers and commenters write only `mine`. Others only on a page with `<meta name="html-server-data">`: `mine` anyone, `each` and `shared` when signed in'
    + ' (`content="shared-write=anyone"` opens them to all, `shared-write=owner` keeps `shared` to the owner)'],
  ['POST', `/api/artifacts/${SLUG}/room-ticket`, 'roomTicket', 'anyone*',
    'A ticket to the page\'s live room, for whoever may read it: `{ticket, expires_at, url}`. Open a WebSocket to `url?ticket=` within 30 seconds; the ticket opens one connection.'
    + ' The room carries who is there and their presence (`{"t": "presence", "data": ...}`, relayed, never stored), page data as it is written (`{"t": "data", ...}`) and, for a Markdown note, its live edits'],
  ['DELETE', `/api/artifacts/${SLUG}/data`, 'deleteData', 'anyone*', 'Delete your value: `?scope=&key=`. With no key, the owner empties the scope, every reader\'s values included'],
  ['GET', '/api/types', 'types', 'anyone*',
    'Page types: ready-made pages that draw a small JSON document, their content. The server\'s own (slides, dashboard, sheet, sql, trace, whiteboard; `builtin: true`) and the type pages you can read,'
    + ' named by their path, with their `owner`. Each with its `schema` and an `example`'],
  ['GET', `/api/types/${SLUG}`, 'type', 'anyone*', 'One page type, by a built-in\'s name or a type page\'s path. `?v=n` for an old version of a type page, `?template=1` to include its template'],
  ['PUT', `/api/types/${SLUG}`, 'putType', 'token',
    'Publish a page type of your own as a type page, or its next version: body `{"template": "<!doctype html>...", "definition": {"title", "description", "schema", "example"}}`.'
    + ' The template is one HTML page holding `<script type="application/json" id="page-content">{{content}}</script>` and `<meta name="html-server-type" content="{{type}}">`.'
    + ' The page shows the example, and whoever can read it can make pages from it. Accepts `?note=`, `?visibility=`, `?team=` and `?base=n` as a page upload does'],
  ['GET', `/api/artifacts/${SLUG}/content`, 'content', 'anyone*', 'The content of a page made from a type, as JSON: `{type, version, content}`. `?format=pptx` downloads a slides page as a PowerPoint file, `?format=xlsx` a sheet as an Excel file. `?v=n` for an old version. `?summary=1` for the type and version without content or file paths'],
  ['POST', `/api/artifacts/${SLUG}/content`, 'putContent', 'token', 'Create a typed page at a new name. Accepts the same content as `PUT /api/artifacts/<slug>/content` and returns 409 if the name is taken'],
  ['PUT', `/api/artifacts/${SLUG}/content`, 'putContent', 'token',
    'Make a page from a type, or give it new content as its next version: body `{"type": "slides", "content": {...}}` (`type` only for a new page; a type page\'s path for a type of your server\'s).'
    + ' The server writes the page from the type\'s template. A page made from a type page keeps the version of the type it was made with; `"type_version": "latest"` moves it to the newest.'
    + ' `"files": [{"path": "details/0.json", "text": "..."}]` (or `base64`) keeps files beside the page, which it fetches by relative URL; without `files` a new version keeps the last one\'s.'
    + ' Accepts `?note=`, `?visibility=` and `?base=n` as a page upload does'],
  ['POST', '/api/moves', 'movePages', 'owner', 'Move pages atomically: `{"moves":[{"from":"report.html","to":"research/report.html"}]}`. History and share links survive; old addresses redirect'],
  ['POST', '/api/sync/lookup', 'syncLookup', 'token',
    'Look up up to 500 page names for sync with `{"names":["report.html"]}`. Returns visible addresses and latest hashes in request order, with null for misses. Ignores aliases and redirects'],
  ['POST', '/api/sync/moves', 'syncMoves', 'owner',
    'Move up to 500 synced files atomically. Send `source` and `moves` with `from`, `to`, `previous_path`, `path` and the expected latest `sha256`. Set `dry_run` to true to validate only'],
  ['GET', '/api/folders', 'folders', 'anyone*', 'Folder choices visible to the viewer'],
  ['POST', '/api/folders/team', 'folderTeam', 'admin, or a maintainer of the team',
    'Give a folder to a team: `?folder=handbook&to=NAME`. Only its members then make pages in it or move pages into it, and a page made there starts as the team\'s'
    + ' (`&team_only=1`: and readable by the team alone). Folders inside follow it; pages already there are untouched. `?to=` (empty) takes it back.'
    + ' To claim a folder, a maintainer must own every page in its subtree. Where anyone can create teams, at least one page must be active. An admin can assign any folder.'],
  ['POST', '/api/folders/adopt', 'adoptFolder', 'member of the folder\'s team',
    'Give the folder\'s team your pages in it that have no team yet: `?folder=handbook`. Who reads each page stays as it was'],
  ['GET', '/', 'gallery', 'anyone', 'Browse public artifacts or sign in for `?scope=shared` or `?scope=review`. Filter by `?category=` or `?team=`, search with `?q=`, sort with `?sort=updated|created|views|title` or switch to `?view=list`. Featured items stay on top. Title matches come first in search results'],
  ['GET', '/stats', 'stats', 'anyone*',
    `Totals, views and uploads over time, the most popular pages (most visits over the last ${POPULAR_WEEKS} weeks; \`?weeks=\` 1-${POPULAR_MAX_WEEKS} or \`all\`), the most edited, tags, recent uploads`],
  ['GET', '/api/stats', 'statsData', 'anyone*', 'Get the data from `/stats` as JSON. Use `?weeks=` to set the Popular period'],
  ['GET', '/api/stats/pages', 'outcomesData', 'token', OUTCOMES_API],
  ['GET', '/stats/pages', 'outcomes', 'token', null], // the same, as the section /stats opens with
  ['GET', '/api/stats/teams/(?<team>[^/]+)', 'teamOutcomesData', 'member or admin', TEAM_OUTCOMES_API],
  ['GET', '/stats/teams', 'teamOutcomes', 'token', null], // the same, as a section of /stats: ?team=, or the first
  ['GET', '/random', 'random', 'anyone*',
    'Go to a random page you can see (a redirect). `?folder=` or `?category=` picks one in a folder or with a tag; `?not=<name>` skips that page'],
  ['GET', '/api/stats/usage', 'usageData', 'admin',
    'API usage over the last 30 days (`?days=365` or `?days=all`), with calls by client, tools, commands, routes and errors. '
    + '`people[].pages_uploaded` counts distinct pages each user contributed a version to during the period. '
    + '`totals.unique_users` counts signed-in accounts across API calls and recorded views. `retention.period` compares with the previous equal period. '
    + '`retention.by_day` measures exact day 1, 7 and 30 returns after first recorded activity, for return dates through yesterday. Rates are fractions or `null` when unavailable. '
    + '`retention.cohorts` groups first activity by day, week and month for up to 31 complete periods. Each row gives the group size (`users`) and active counts (`retained`) from period 0 onward. '
    + 'API details are kept 90 days. Enable `track-people` for signed-in views and per-user daily totals beyond 90 days. '
    + 'With `config track-searches on`, `searches` has what was searched for (`top`) and what found nothing (`empty`), per day and without who searched, kept 90 days'],
  ['GET', '/stats/usage', 'usage', 'admin', null], // the same, as the section /stats shows admins
  ['GET', '/api/stats/usage/people/(?<name>[^/]+)', 'personData', 'admin',
    'One user\'s activity for the last 30 days or a chosen `?days=` period. Includes API calls by kind of client, errors, distinct pages uploaded (`totals.pages_uploaded`), the MCP tools and CLI commands they used most,'
    + ' and the pages they viewed while signed in, most recent first (viewers are recorded only with `html-server config track-people on`)'],
  ['GET', '/stats/usage/people/(?<name>[^/]+)', 'person', 'admin', null], // the same, as /stats shows it
  ['GET', '/api/graph', 'graphData', 'anyone*',
    'Get the graph as JSON with `nodes` (pages with incoming and outgoing links) and `edges` (source and target page IDs). Filter by `?page=` and `?depth=`'],
  ['GET', '/gallery/?', 'examples', 'anyone', 'Browse the bundled example pages, filter by `?category=` or search with `?q=`'],
  ['GET', '/gallery/(?<file>[A-Za-z0-9][\\w.-]*\\.html)', 'example', 'anyone',
    'One example page, as a page is: on its own, or in the site\'s frame when opened from the site or with `?frame=1`'],
  ['GET', '/docs/?', 'docs', 'anyone', 'The docs: using HTML Server from the browser, the command line, MCP and HTTP'],
  ['GET', '/docs/mcp', 'mcpDocs', 'anyone', 'Connect an AI app over MCP: setup, prompts to try and every tool. As Markdown: `/docs/mcp.md`'],
  ['GET', '/docs/api', 'apiDocs', 'anyone', 'The HTTP API: a quickstart, the rules and every endpoint. As Markdown: `/docs/api.md`'],
  ['GET', '/api/?', 'apiDocs', 'anyone', 'Alias for `/docs/api`'],
  ['GET', '/docs/guide/(?<name>[a-z0-9-]+)', 'guideDocs', 'anyone', 'One page of the guide, such as `/docs/guide/sso`. As Markdown: `/docs/guide/sso.md`'],
  ['GET', '/docs/guide/(?<name>[a-z0-9-]+)\\.md', 'guideSource', 'anyone', null],
  ['GET', '/api/docs/search', 'searchDocs', 'anyone*',
    'Search the docs and the guide by section: `?q=` and `&limit=` (default 5, up to 20). Each result has the section\'s `title`, `page`, `url`, `snippet` and `markdown` (passages only, with `partial`, when it is long). `match` is `any` when no section has every word. Shares the limits of `/api/search`'],
  ['GET', '/docs\\.md', 'docsSource', 'anyone', 'All of the docs on one page, as Markdown'],
  ['GET', '/docs/mcp\\.md', 'mcpSource', 'anyone', null],
  ['GET', '/docs/api\\.md', 'apiSource', 'anyone', null],
  ['GET', '/about', 'about', 'anyone', 'About HTML Server: why HTML, why a server for it, and the effective-html skills the gallery\'s examples were made with'],
  ['GET', '/about\\.md', 'aboutSource', 'anyone', null],
  ['GET', '/api/docs\\.md', 'docsSource', 'anyone', null],
  ['GET', '/_static/(?<file>[\\w.-]+)', 'static', 'anyone', null],
  ['GET', '/_static/fonts/(?<font>[\\w.-]+\\.woff2)', 'font', 'anyone', null],
  ['GET', '/_static/vendor/(?<file>[\\w.@-]+(?:/[\\w.-]+)+)', 'vendor', 'anyone', null],
  ['GET', '/api/cli/?', 'cliInfo', 'anyone',
    'How to install this server\'s command line from the server itself: `{version, tarball, install}`. No sign-in needed'],
  ['GET', '/api/cli/html-server\\.tgz', 'cliLatest', 'anyone',
    'The `html-server` command line, as the npm package of the version this server runs (a redirect to `html-server-<version>.tgz`): `npm install -g <this URL>`'],
  ['GET', '/api/cli/html-server-(?<version>[\\w.-]+)\\.tgz', 'cliTarball', 'anyone', null],
  ['GET', '/healthz', 'health', 'anyone',
    'For load balancers and uptime monitors (HEAD works too): `{"status":"ok"}` once the database answers, else a 503. Not counted in the usage stats'],
  // Asked for by browsers and crawlers on every visit: answered straight away, never a page lookup.
  ['GET', '/favicon\\.ico', 'favicon', 'anyone', null],
  ['GET', '/robots\\.txt', 'notFound', 'anyone', null],
  ['GET', '/llms\\.txt', 'llmsTxt', 'anyone*', 'The site\'s index for agents ([llmstxt.org](https://llmstxt.org)): the pages you may read, newest first, each linked as Markdown, and where the API is'],
  ['GET', `/pages/${SLUG}`, 'render', 'anyone*',
    'The page itself, e.g. `/pages/trip-plan` or `/pages/trip-plan.html` (`.html` optional). `?v=n` for an old version.'
    + ' A note always renders in the site layout; an HTML page in a browser tab is shown on its own under the page bar (`?bar=1` asks for that),'
    + ' and gets the site\'s frame only when opened from the site\'s own pages or with `?frame=1`. `?raw=1`: the page with nothing of the site\'s,'
    + ' as other clients get it. `?embed=1`: the page as the frame shows it, sized to fit'],
  ['GET', `/${SLUG}`, 'render', 'anyone*', 'Short alias for `/pages/<slug>`, e.g. `/trip-plan.html`'],
  ['GET', '/v/(?<share>[\\w-]+)', 'renderShare', 'anyone with the link',
    'A page by its `share_url`, or by a limited link (`/api/artifacts/<name>/links`); works for private pages. `?v=n` for an old version'],
  ['POST', '/v/(?<share>[\\w-]+)', 'openShare', 'anyone with the link', null],
  ['GET', `/review/${SLUG}/runs`, 'runPage', 'anyone*', 'View a prompt or skill and its runs. Use `?v=n` to open a specific version'],
  ['GET', `/review/${SLUG}`, 'review', 'anyone*',
    'Review a page with its comments, version picker, changes and restore. `?of=visual&from=1&to=3` compares two rendered versions. Choose `mode=side|toggle|slider` and `viewport=desktop|tablet|mobile`. `?edit=deck`: edit a slides page. `?edit=1`: edit a Markdown note beside its preview and save it as a new version. `?doc=1`: open a document in its editor. `?sheet=1`: open a sheet in its editor'],
  ['GET', `/history/${SLUG}`, 'history', 'anyone*',
    'Every version of a page with its date, author and note; view any version, or compare any two'],
  ['GET', `/review/${SLUG}/changes`, 'reviewChanges', 'anyone*',
    'Side-by-side changes for `?from=1&to=3` (default previous vs latest). Use `?of=source` for source, `?file=app.js` for a bundled file or `?of=visual` to open visual review. Owners can use `?proposal=ID` for a pending update'],
  ['GET', '/api/maintenance', 'stalePages', 'owner or agent key',
    'Overdue or unverified pages you own. Includes pending reviews. Use `?limit=50&offset=0` (up to 200) and follow `next_offset`'],
  ['GET', `/api/maintenance/pages/${SLUG}`, 'getMaintenance', 'owner or agent key',
    'Get a maintenance spec, its revision, freshness and pending review. Add `?source=1` for complete source or `?source=1&source_offset=0` for a chunk. Resume at `next_source_offset`'],
  ['PUT', `/api/maintenance/pages/${SLUG}`, 'setMaintenance', 'owner',
    'Set a plan with `{"spec":{"purpose":"…","data_sources":["…"],"instructions":"…","freshness_days":7,"validation_criteria":["…"]}}`. Include the current `spec_revision` when replacing it'],
  ['DELETE', `/api/maintenance/pages/${SLUG}`, 'removeMaintenance', 'owner',
    'Remove the plan and any pending proposal. Requires `?revision=SPEC_REVISION`'],
  ['POST', `/api/maintenance/proposals/${SLUG}`, 'proposeUpdate', 'owner or agent key',
    'Submit `{base_version, spec_revision, source, summary, checks}` for review. Give one `{"passed":true,"evidence":"…"}` per criterion. The published version stays unchanged'],
  ['GET', `/api/maintenance/preview/${SLUG}`, 'proposalPreview', 'owner',
    'Preview a pending update by `?proposal=ID` in an isolated frame with scripts disabled'],
  ['POST', `/api/maintenance/decisions/${SLUG}`, 'decideUpdate', 'owner',
    'Decide the proposal you reviewed with `{"proposal_id":"…","decision":"approve"}` or `"reject"`. Approval adds a verified version'],
  ['POST', '/api/maintenance/token', 'makeMaintenanceToken', 'owner',
    'Make or replace your maintenance key. It can discover, read and propose updates for all your active maintained pages, including private ones'],
  ['DELETE', '/api/maintenance/token', 'revokeMaintenanceToken', 'owner', 'Revoke your maintenance key'],
  ['GET', '/api/artifacts/?', 'list', 'anyone*',
    'List readable pages, featured first, then recently updated. Filter by ' + kindFilters('?') + '. Run counts cover visible runs on the latest version. Sign in for `?scope=shared` or `?scope=review`. `?sort=updated|created|views|title`, `?q=` search, `?category=`, `?concept_type=` (the `type` in a note\'s frontmatter), `?owner=`, `?team=`, `?limit=` (up to 500) and `?offset=` for the next ones, `?state=trashed` (your own trash, token required).'
    + ' For sync, `?inventory=1&source=DIR` lists your files from that source with their address, source path, state, OKF role and latest SHA-256'],
  ['GET', '/api/recent', 'recent', 'anyone*',
    'History and your pages includes `viewed`, the pages you opened last (signed in, your own history, which this browser\'s `recent` cookie is saved into; otherwise that cookie), `added`, the newest pages you may read, whoever made them,'
    + ' `added_by_you`, your own newest, and `pinned`, the pages you pinned for yourself. Newest first; `?limit=` (default 5, up to 200)'],
  ['GET', '/api/notifications', 'notifications', 'token',
    'Your notifications, newest first: `{unread, notifications, next_before}`. Each has `id`, `type`, `read`, `at`, `actor`, `page` and `url`, and what its type needs of `version`, `role`, `team` and `comment`.'
    + ' Types: `page.invited`, `page.role`, `page.published`, `comment.added`, `comment.replied`, `comment.resolved`, `update.proposed`, `team.added`, `team.role`.'
    + ' `?unread=1` for unread ones, `?limit=` (default 20, up to 100, 0 for the count alone), `?before=<next_before>` for older ones. Not counted in the usage stats'],
  ['POST', '/api/notifications/read', 'markNotifications', 'token',
    'Mark your notifications read: `{"ids": [12, 15]}` (up to 100), or `{"through": 15}` for every one up to that id. `"read": false` marks them unread again. Answers `{unread}`'],
  ['DELETE', '/api/recent', 'clearRecent', 'anyone*', 'Forget what you viewed: this browser\'s list and, signed in, your history'],
  ['GET', '/api/search', 'search', 'anyone*',
    'Search readable pages. Narrow by ' + kindFilters('&') + '. Filter with `&scope=shared` or `&scope=review`. `?q=` (required; typo-tolerant, titles rank first, then pages with the words whole and close together; words like "how" and "the" aren\'t insisted on beside others; `"quoted words"` match as a phrase and `-word` leaves pages out), `&tag=`, `&concept_type=` (the `type` in a note\'s frontmatter), `&folder=`, `&owner=`, `&team=`,'
    + ' `&limit=` (default 20, up to 200) and `&offset=` for the next ones, `&sort=` (default `relevance`; or updated, created, views, hearts, title, after the pages whose title has the words),'
    + ' `&docs=N` (also up to 20 sections of the docs, under `docs`), `&match=all|any` (unasked: every word, or any of them when no page has them all), `&excerpts=N` (up to 5 longer passages a page). Answers `total` (every match, not only this page of them),'
    + ' `match`, and `expanded` (words matched through a typo, another form, or written together or apart); results carry'
    + ' `title_highlight`, `snippet` and `excerpts` with matched words in [brackets]. Answers cross-origin requests (sandboxed'
    + ' notes search with it), which carry no token: public pages only. Up to 300 searches a minute from one address, or 900 by one signed-in user;'
    + ' past that a 429 with `Retry-After`, the seconds to wait'],
  ['GET', `/assets/${FILE}`, 'assetFile', 'anyone*',
    'An image or PDF that notes embed: for whoever uploaded it, and for anyone who can see one of their pages that shows it'],
  ['GET', '/api/assets', 'assets', 'token', 'Your assets (images, PDFs; an admin: every one) with their size and sha256'],
  ['PUT', `/api/assets/${FILE}`, 'putAsset', 'token', 'Upload or replace an asset (png, jpg, gif, webp, avif, svg, pdf; up to 10 MB). Notes embed it by file name'],
  ['DELETE', `/api/assets/${FILE}`, 'deleteAsset', 'owner', 'Delete an asset'],
  ['GET', '/api/categories', 'categories', 'anyone', 'Categories, with counts: the site\'s own list first (`listed`, each with its `description`), then every other tag in use, as `{category, count}`'],
  ['PUT', '/api/categories', 'setCategories', 'admin', 'Set the site\'s list of categories: `{"categories": [{"name", "description"}]}`, in the order to show them. A description says what belongs there: it is what people and agents choose by'],
  ['PUT', `/api/artifacts/${SLUG}/category`, 'setCategory', 'whoever may edit it', 'Put a page in one of the site\'s categories: `{"category": "name"}`, or `""` for none. A page has one at most; its other tags stay'],
  ['GET', '/api/webhooks', 'webhooks', 'admin', 'The site\'s webhooks: `id`, `url`, `events`, `scope`, `format`, `signed`, and `last` (when one was last sent and how it was answered, since the server started)'],
  ['POST', '/api/webhooks', 'addWebhook', 'admin',
    'Add a webhook: `{"url": "https://..."}`, told by POST when something happens. `"events"`: any of `page.published`, `comment.added`, `link.opened` (default: all).'
    + ' `"scope"`: `public` (default: only what happens to public pages) or `all`. `"format"`: `json` (the whole event), `slack`, `discord` or `text` (one line and a link; chosen from the address for Slack, Discord and ntfy.sh).'
    + ' `"secret"`: each request is then signed, `X-HTML-Server-Signature: sha256=<HMAC of the body>`. Up to 20'],
  ['DELETE', '/api/webhooks/(?<id>[0-9a-f]{8})', 'deleteWebhook', 'admin', 'Remove a webhook'],
  ['POST', '/api/webhooks/(?<id>[0-9a-f]{8})/test', 'testWebhook', 'admin', 'Send a test event to a webhook and report how it was answered: `{status, error}`'],
  ['GET', '/api/tags', 'tags', 'anyone*', 'Tags in use on pages you can see, with counts'],
  ['POST', '/api/tags', 'tagPages', 'token',
    'Tag many pages at once: body `{"pages": ["a.html", "b"], "add": ["trips"], "remove": ["draft"]}`.'
    + ' Each page needs edit rights; the result reports each page\'s tags or its error'],
  ['POST', '/api/pins', 'pinPages', 'admin',
    'Feature or unfeature up to 100 pages in selection order. Send `{"pages":["a.html","b.md"],"pinned":true}`. Each page returns its status or error.'],
  ['POST', `/api/artifacts/${SLUG}/pin`, 'pin', 'admin', 'Pin a page to the Featured section of the home page'],
  ['DELETE', `/api/artifacts/${SLUG}/pin`, 'unpin', 'admin', 'Unpin a featured page'],
  ['POST', `/api/artifacts/${SLUG}/my-pin`, 'pinMine', 'token', 'Pin a page you may read for yourself: only you see your pins (`pinned` in `/api/recent`, `pinned_by_you` on a page)'],
  ['DELETE', `/api/artifacts/${SLUG}/my-pin`, 'unpinMine', 'token', 'Remove your own pin'],
  ['POST', `/api/artifacts/${SLUG}/heart`, 'heart', 'token', 'Give a page you may read a heart, one each: answers `{slug, hearts, hearted_by_you}`. A page says how many it has (`hearts`), never who gave them'],
  ['DELETE', `/api/artifacts/${SLUG}/heart`, 'unheart', 'token', 'Take your heart back'],
  ['GET', '/api/hearts', 'hearts', 'token', 'The names of the pages you gave a heart: `{pages}`'],
  ['PUT', `/api/artifacts/${SLUG}/made`, 'setMade', 'whoever may edit it',
    'Say how a version was made (the latest, or `?v=`), as JSON: `prompt`, `model`, `tool`, `skills` (names) and `trace` (a trace page\'s name), each optional; `{}` takes it away. Readers of the page see it (`made` on the page and on each of its versions). It is the publisher\'s word: nothing checks it'],
  ['PUT', `/api/artifacts/${SLUG}`, 'put', 'token',
    'Upload a page or add a version to a page you may edit, including as an invited editor. Set `?kind=document`, `?kind=prompt`, `?kind=skill` or `X-Kind` for Markdown. SKILL.md and PROMPT.md are recognized automatically. `?note=` / `X-Note`,'
    + ' `X-Title`, `X-Visibility: private` (or `team`), `?team=` / `X-Team` (a team you are in: its members may add versions; a new page in a team\'s folder is that team\'s unless you say otherwise, and only its members make one there); use `?new_visibility=team-or-private` or `private` in place of `visibility` to set access only on creation. The former uses team visibility when the new page has a team, otherwise private. `?base=n` requires an existing page at version n. Use `?base=0` to create only. The name is exact: a'
    + ' new name that another page already answers to (`report` while `report.html` exists) is refused, naming that page.'
    + ' `?rename_from=` your page whose name differs only in case renames it (what `sync` does when a file is renamed so).'
    + ' Use `?summary=1` for current metadata without history on uploads, copies, version restores and approvals'],
  ['PUT', '/api/artifacts/?', 'putNoName', 'token', null],
  ['POST', `/api/artifacts/${SLUG}`, 'put', 'token', 'Upload a page or add a version with the same options as `PUT /api/artifacts/<slug>`'],
  ['POST', `/api/source/${SLUG}`, 'source', 'anyone*', 'Read source with optional version, UTF-16 offset, limit and literal find. Resume at end on the same version. A range may end early to keep a character intact. Use metadata_only or if_sha256 to skip unchanged content'],
  ['PATCH', `/api/artifacts/${SLUG}`, 'patchPage', 'whoever may edit it', 'Apply 1–50 exact old_str/new_str edits to base_version atomically. Use dry_run for a preview'],
  ['GET', `/api/artifacts/${SLUG}`, 'describe', 'anyone*', 'Metadata and version history, including `role`, `needs_review`, `can_comment`, `can_edit`, `can_move` and `can_manage_collaborators`. Use `?summary=1` for metadata alone, `?summary=version&v=n` to include one version’s attribution or `?summary=history&limit=10&before=20` for recent history without moves or attribution'],
  ['GET', `/api/artifacts/${SLUG}/versions/(?<n>\\d+)`, 'raw', 'anyone*', 'The source of version n as text. Supports `If-None-Match` on raw reads. `?format=md` reads it as Markdown without recording a view. Add `&preview=1` for up to 200000 UTF-16 units and an `X-Source-Truncated` flag. `?download=1` saves it as a file under the page\'s name'],
  ['POST', `/api/artifacts/${SLUG}/duplicate`, 'duplicate', 'token',
    'Copy a page you can read into a new private page of your own: body `{"to": "my-copy.html"}`. The copy starts at v1 from the latest version, with its bundled files, and keeps the file extension'],
  ['GET', `/api/artifacts/${SLUG}/diff`, 'diff', 'anyone*',
    'Unified diff with bundled file changes. `?from=1&to=3` defaults to previous vs latest. Use `?of=source` for source, `?of=files` for a JSON summary of changed files, `?of=claims` for evidence changes by claim ID or `?file=css/site.css` for one changed file'],
  ['POST', `/api/artifacts/${SLUG}/versions/(?<n>\\d+)/restore`, 'restoreVersion', 'owner',
    'Make version n current again. Adds a new version copied from n, so nothing is lost'],
  ['POST', `/api/artifacts/${SLUG}/visibility`, 'visibility', 'owner',
    '`?to=public`, `?to=team` (only its team reads it; `&team=NAME` gives it one of yours first) or `?to=private`. When fewer people may read a page than before, its old share link stops working'],
  ['POST', `/api/artifacts/${SLUG}/team`, 'pageTeam', 'owner',
    'Give a page to a team you are in: `?to=NAME`, so its members add versions to it; `?to=` (empty) takes it back. A page only its team could read becomes private when it loses its team'],
  ['POST', `/api/artifacts/${SLUG}/share`, 'rotateShare', 'owner', 'Revoke the old share link and return a new owner-only share_url. The page\'s limited links end with it'],
  ['GET', `/api/artifacts/${SLUG}/collaborators`, 'collaborators', 'owner', 'List named collaborators and their roles'],
  ['GET', `/api/artifacts/${SLUG}/invitees`, 'invitees', 'owner',
    'Up to 8 usernames containing `?q=` to invite to an active private page. An admin searches every account. Anyone else finds members of their teams, owners of pages they can read and people they have invited before'],
  ['PUT', `/api/artifacts/${SLUG}/collaborators`, 'setCollaborator', 'owner',
    'Invite an existing user or change their role on an active private page. Send `{"name":"bob","role":"commenter"}`. Roles are viewer, commenter and editor'],
  ['DELETE', `/api/artifacts/${SLUG}/collaborators`, 'revokeCollaborator', 'owner', 'Remove one collaborator by `?name=bob`. Other grants and the share link stay valid'],
  ['POST', `/api/artifacts/${SLUG}/reviewed`, 'markReviewed', 'invited commenter or editor', 'Mark the latest version reviewed for yourself. Send `{"version":2}`. A later version needs a new review'],
  ['GET', `/api/artifacts/${SLUG}/links`, 'shareLinks', 'owner', 'The page\'s limited links, newest first: `id`, `url`, `expires_at`, `max_views`, `views`, `has_password`, `version`, `note`, and `active` (false once it ran out)'],
  ['POST', `/api/artifacts/${SLUG}/links`, 'createShareLink', 'owner',
    'Make a limited link, which opens the page like its share link until it runs out: body `{"expires_in": "7d"}` (or seconds; at most a year), `"max_views": n`, `"password": "..."` (asked before the page is shown; link previews are refused),'
    + ' `"version": n` (that version only), `"note": "who it is for"`. At least one limit. Up to 50 a page'],
  ['DELETE', '/api/links/(?<id>\\d+)', 'revokeShareLink', 'owner', 'Revoke a limited link'],
  ['DELETE', `/api/artifacts/${SLUG}`, 'delete', 'owner',
    'Move to trash. `?purge=1` deletes permanently, and only works on something already trashed'],
  ['POST', `/api/artifacts/${SLUG}/restore`, 'restore', 'owner', 'Take out of the trash. Optional `?trashed_at=` must match the trashed page’s `updated_at`'],
  ['GET', `/api/feedback/${SLUG}`, 'openFeedback', 'anyone*',
    'Open threads across versions with replies, anchors, stale flags and Review links. Optional `version`, `thread_id`, `compact=true`, `since` (thread or reply), `limit` (1–50 rows) and `cursor` from `next_cursor`. A continued thread repeats the parent'],
  ['PUT', `/api/artifacts/${SLUG}/claude`, 'enableSkill', 'signed-in reader',
    'Enable one exact skill version for your account. Send `version`, its `sha256` and `base_version` (your current pin, or 0 for none)'],
  ['DELETE', `/api/artifacts/${SLUG}/claude`, 'disableSkill', 'signed-in reader', 'Disable your pin with `?base=n` for the enabled version'],
  ['PUT', `/api/artifacts/${SLUG}/promotion`, 'promoteSkill', 'owner',
    'Recommend a skill version, including an earlier one. Send `version`, `sha256` and `base_version` (current promoted version, or 0). Personal pins stay in place'],
  ['DELETE', `/api/artifacts/${SLUG}/promotion`, 'unpromoteSkill', 'owner', 'Withdraw the recommendation with `?base=n` for the promoted version'],
  ['GET', '/api/skills', 'skills', 'token', 'MCP manifests for your enabled skill versions. The CLI supplies the two built-ins separately'],
  ['POST', '/api/skills/runs', 'recordSkillRun', 'comment permission',
    'Record a private run using `skill_uri` and an `output_page` with name, version and sha256. For built-ins include `builtin_sha256` from the manifest. Repeating a private link returns its existing run'],
  ['GET', `/api/skills/${SKILL}`, 'skill', 'token', 'The manifest for one of your enabled skills'],
  ['GET', `/api/skills/${SKILL}/source`, 'skillSource', 'token', 'The exact SKILL.md text of one of your enabled skills'],
  ['GET', `/api/artifacts/${SLUG}/runs`, 'runs', 'anyone*', 'Runs you can see, newest first. Filter by `?version=n`. Supports `limit` (default 50, max 90) and `offset`'],
  ['POST', `/api/artifacts/${SLUG}/runs`, 'addRun', 'comment permission',
    'Attach a run to this prompt or skill. Send JSON with an exact `version` and at least one of `outputs` (array), `trace` or `output_page`.'
    + ' Files take `name` and either `content` or `base64`. Optional `prompt`, `skill` and `output_page` links take `name` and `version`.'
    + ' Any version can include `sha256` to verify the source. Optional `title`, `agent`, `model`, `note`, `visibility` (private by default or shared) and `share_trace` (false by default)'],
  ['GET', `/api/runs/${RUN}`, 'run', 'anyone*', 'One visible run, with pinned source and file links'],
  ['GET', `/api/runs/${RUN}/trace`, 'runFile', 'author or shared trace reader', 'Download the original trace'],
  ['GET', `/api/runs/${RUN}/outputs/(?<slot>[1-9]\\d?)`, 'runFile', 'run reader', 'Download one output by its 1-based position'],
  ['POST', `/api/runs/${RUN}/visibility`, 'shareRun', 'run author', 'Set `visibility` to `private` or `shared`. Sharing a trace also requires `share_trace: true`'],
  ['DELETE', `/api/runs/${RUN}`, 'deleteRun', 'run author or page owner', 'Permanently remove a run and its uploaded files. Linked pages stay in place'],
  ['GET', `/api/artifacts/${SLUG}/comments`, 'comments', 'anyone*', 'Comments, oldest first. Filter by `version` or `thread_id`. `can_change` marks comments the viewer can resolve or delete, and replies they can delete'],
  ['POST', `/api/artifacts/${SLUG}/comments`, 'addComment', 'token with comment access',
    'Comment: body `{"body": "..."}`, optionally `"version": n` (default latest) or `"parent": id` to reply.'
    + ' `"quote": "text from the page"` says which words the comment is about (or `"anchor": {"quote", "prefix", "suffix"}`, with the text on either side when the words appear more than once); the page shows it there. `claim` names a report claim on that version'],
  ['GET', `/api/artifacts/${SLUG}/suggestions`, 'suggestions', 'token with comment access',
    'The suggestions waiting on a document: `{name, version, suggestions}`. Each has its `id`, `author`, `created_at`, the text `added` and `removed`, `format` changes and the paragraph around it as `context`'],
  ['POST', `/api/artifacts/${SLUG}/suggestions`, 'suggest', 'token with comment access',
    'Suggest edits to a document without changing it: body `{"edits": [{"find": "words in one paragraph", "replace": "Markdown, or empty to delete them"}]}`, up to 50, all or none.'
    + ' `find` must appear once. People with the document open see each beside the text, to accept or reject'],
  ['POST', `/api/artifacts/${SLUG}/suggestions/decide`, 'decideSuggestions', 'whoever may edit it',
    'Accept or reject suggestions: body `{"ids": ["..."], "decision": "accept"}` or `"reject"`, or `"ids": "all"`. Anyone may reject their own'],
  ['GET', `/api/artifacts/${SLUG}/cells`, 'cells', 'anyone*',
    'Part of a sheet as it is now, unsaved edits included: `{name, version, title, sheets, sheet, range, cells, formulas, shown, charts, errors}`. `?sheet=` names a tab (default: the first) and `?range=A1:D20` a part of it.'
    + ' `cells` has values, `formulas` the formulas behind them, `shown` numbers as their format shows them. At most 5,000 cells; `next_range` asks for the rest'],
  ['POST', `/api/artifacts/${SLUG}/cells`, 'changeCells', 'token',
    'Change one tab of a sheet, all or none: body `{"sheet": "Budget", "cells": {"B2": 1200, "B3": "=B2*1.2", "B4": null}, "formats": {"A1:C1": {"bold": true}}}`. Also `insert` and `remove` (`{"rows": "3:5"}` or `{"columns": "B:C"}`, done first), `widths`, `frozen`, `charts` (`{"sales": {"type": "column", "range": "A1:B9"}}`), `rename`,'
    + ' and `"new_sheet": true` to add the tab. People with it open see it at once; it becomes a version a minute after the last edit'],
  ['GET', '/api/comments', 'openComments', 'token',
    'The comments waiting on you: open (unresolved) comments on your own pages, newest first, each with its replies, the version it was made on and'
    + ' whether the page has moved on since (`stale`). `?page=` for one page you may edit or one shared with you by name. `?since=` (seconds, or a date) for those made after'],
  ['POST', `/api/comments/${CID}/resolve`, 'resolveComment', 'author with comment access or owner', 'Resolve a comment; `?undo=1` reopens it'],
  ['DELETE', `/api/comments/${CID}`, 'deleteComment', 'author with comment access or owner', 'Delete a comment and its replies'],
  ['GET', `/api/artifacts/${SLUG}/views`, 'views', 'owner',
    'Page views: total, visitors, per day for the last 30 days, per version, and by link (URL or share link)'],
  ['GET', `/api/artifacts/${SLUG}/activity`, 'activity', 'anyone*',
    'When a page was made, its total views and viewers, and `people`: who viewed it while signed in, how often and when last (recorded only with `html-server config track-people on`).'
    + ' `people` is null, with the reason in `people_hidden`, for anyone not signed in and, on a private page, for anyone but its owner. `guests` are viewers without a name, counted once a day each'],
  ['GET', '/api/me', 'me', 'token', 'Who the token belongs to'],
  ['GET', '/api/users', 'listUsers', 'admin', 'List users'],
  ['POST', '/api/users', 'createUser', 'admin',
    'Create a user: body `{"name": "bob"}`, add `"admin": true` for an admin, or `"claims_only": true` for a token that can only make claim links (for CI). Returns the token once'],
  ['POST', '/api/me/token', 'rotateOwnToken', 'token',
    'Replace your own token, e.g. if it leaked. Returns the new one once; the old one stops working'],
  ['POST', '/api/users/(?<name>[^/]+)/token', 'resetToken', 'admin',
    'Issue a new token for a user who lost theirs. Their pages are untouched; the old token stops working'],
  ['DELETE', '/api/users/(?<name>[^/]+)', 'deleteUser', 'admin', 'Delete a user and all of their pages'],
  ['POST', '/api/users/(?<name>[^/]+)/claim', 'claimLink', 'admin, or a claims-only token',
    'A one-time link that shows the user a new token in their browser, making the user if there is none. Returns `claim_path`, `claim_url` and `expires_at`, never the token, so it can run in a CI log (guide: Users and admins). A new link replaces an unused one; the old token works until the link is used. With GitHub sign-in on, NAME is a GitHub login, and only someone signed in to GitHub as it gets the token'],
  ['GET', '/api/teams', 'listTeams', 'token', 'The teams you are in, with your role, and how many members and pages each has (an admin: every team, `role` null where they are not a member)'],
  ['POST', '/api/teams', 'createTeam', 'token (admin on restricted servers)', 'Create a team with body `{"name": "docs"}` and optional `"members": ["alice"]`, `"maintainers": ["bob"]`. A regular user becomes the first maintainer. For an admin, only the users listed in the request join the team.'],
  ['GET', '/api/teams/(?<team>[^/]+)', 'team', 'member or admin', 'One team: its members and their roles'],
  ['DELETE', '/api/teams/(?<team>[^/]+)', 'deleteTeam', 'maintainer or admin', 'Delete a team. Its pages stay their owners\'; those only the team could read become private'],
  ['PUT', '/api/teams/(?<team>[^/]+)/members/(?<name>[^/]+)', 'setTeamMember', 'maintainer or admin',
    'Add someone to a team, or change their role: `?role=member` (the default) or `?role=maintainer`, who also adds and removes members'],
  ['DELETE', '/api/teams/(?<team>[^/]+)/members/(?<name>[^/]+)', 'removeTeamMember', 'maintainer, admin or yourself',
    'Take someone out of a team (or leave it). The share links of pages only that team reads are replaced'],
  ['GET', '/api/oidc/login', 'oidcLogin', 'anyone', 'Sign in through the OIDC provider (single sign-on, when it\'s set up); `?next=` is where to go after'],
  ['GET', '/api/oidc/callback', 'oidcCallback', 'anyone', 'Where the OIDC provider sends the browser back after signing in'],
  ['POST', '/api/oidc/logout', 'oidcLogout', 'anyone', 'Sign out: ends this browser\'s session, and the provider\'s too if it offers that'],
  ['GET', '/account/trash', 'trashPage', 'anyone', 'Your trashed pages and Restore, filled in after sign-in'],
  ['GET', '/account/recent', 'recentPage', 'anyone', 'The pages you viewed last, the newest pages, your own newest and your pins, in full (filled in the browser from `/api/recent`)'],
  ['GET', '/account', 'account', 'signed in', 'Your account: make or replace your API token (for the CLI, MCP and scripts); an admin also sees the users'],
  ['GET', '/api/claim/callback', 'claimCallback', 'anyone', 'Where GitHub sends someone back after signing in for a claim link (with GitHub sign-in on)'],
  ['GET', '/api/claim/(?<code>[\\w-]+)', 'claimPage', 'anyone with the link', 'The claim link: whose token it shows, and a button that shows it'],
  ['POST', '/api/claim/(?<code>[\\w-]+)', 'claim', 'anyone with the link', 'Show the token, once: it replaces the user\'s old one, and the link stops working. With GitHub sign-in on, it first sends you to sign in to GitHub as the link\'s account'],
].map(([method, path, handler, who, doc]) => ({ method, path, handler, who, doc, re: new RegExp(`^${path}$`, 'u'), label: routeLabel(path) }))
  .sort((a, b) => routePriority(a) - routePriority(b));

/** An address for a Location header, which is ASCII: anything else in it, percent-encoded. */
const asciiLocation = (path) => path.replace(/[^\x00-\x7f]+/gu, encodeURIComponent);
/** A page's address for a Location header. */
const pageLocation = (slug) => asciiLocation(pageUrl(slug));

function routePriority(r) {
  if (r.handler === 'render') return 4;
  if (r.handler === 'folder') return 3;
  if (['describe', 'put', 'delete', 'review'].includes(r.handler)) return 2;
  return 0;
}

// Handlers a claims-only token may call (see Ctx.user's `claims`).
const CLAIMS_OK = new Set(['me', 'rotateOwnToken', 'claimLink']);
// A maintenance key is never a login or a general publishing credential.
const MAINTENANCE_OK = new Set(['stalePages', 'getMaintenance', 'proposeUpdate']);
const PRIVATE_JSON = { 'Cache-Control': 'private, no-store' };

// With SSO on, what can be reached without signing in: signing in itself, health checks,
// the files the sign-in pages need, claim links (they carry their own proof), and the
// command line's package (npm can't sign in), and bundle files whose scoped,
// revocable version key is validated by Store before returning any bytes.
const OPEN_WITH_SSO = new Set(['oidcLogin', 'oidcCallback', 'oidcLogout', 'health', 'static', 'font', 'vendor', 'notFound', 'favicon',
  'bundleFile', 'claimPage', 'claim', 'claimCallback', 'cliInfo', 'cliLatest', 'cliTarball']);

/**
 * Not signed in: a browser opening a page is sent to sign in, and comes back here after;
 * anything else gets a 401. `path` as the browser sent it, still percent-encoded, so the
 * address it comes back to can go in a Location header.
 */
function signInFirst(c, path) {
  const h = c.req.headers;
  const opening = (c.req.method === 'GET' || c.head) && (h['sec-fetch-dest'] === 'document' || (!h['sec-fetch-dest'] && /text\/html/.test(h.accept || '')));
  if (opening) {
    const next = encodeURIComponent(path + c.url.search);
    return c.send(302, 'text/plain; charset=utf-8', '', { Location: `/api/oidc/login?next=${next}`, 'Cache-Control': 'no-store' });
  }
  throw new ApiError(401, 'sign in, or send a bearer token');
}

const CLAIM_HEADERS = { 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'X-Robots-Tag': 'noindex' };
// The sign-in under way, so GitHub's answer is taken only in the browser that asked (login CSRF).
const CLAIM_COOKIE = 'html_server_claim';
const githubCallback = (c, gh) => gh.callbackUrl || `${c.origin()}/api/claim/callback`;

/**
 * Who signed in, from GitHub: the code exchanged for a token (the app's secret stays on this
 * server), then their login, numeric id and email addresses. The token is revoked straight
 * after (best effort): nothing of GitHub's is kept.
 */
async function githubUser(gh, code, redirectUri) {
  const exchange = await fetch(`${gh.web}/login/oauth/access_token`, {
    method: 'POST', headers: { Accept: 'application/json', 'Content-Type': 'application/json', 'User-Agent': 'html-server' },
    body: JSON.stringify({ client_id: gh.clientId, client_secret: gh.clientSecret, code, redirect_uri: redirectUri }),
  });
  const { access_token: token, error, error_description: why } = await exchange.json().catch(() => ({}));
  if (!token) throw new Error(why || error || `GitHub answered ${exchange.status}`);
  const headers = { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'User-Agent': 'html-server' };
  const get = async (path) => {
    const r = await fetch(`${gh.api}${path}`, { headers });
    if (!r.ok) throw new Error(`GitHub ${path}: ${r.status}`);
    return r.json();
  };
  try {
    const [user, emails] = await Promise.all([get('/user'), get('/user/emails')]);
    return { login: user.login, id: user.id, emails };
  } finally {
    await fetch(`${gh.api}/applications/${encodeURIComponent(gh.clientId)}/token`, {
      method: 'DELETE', body: JSON.stringify({ access_token: token }),
      headers: { Authorization: `Basic ${Buffer.from(`${gh.clientId}:${gh.clientSecret}`).toString('base64')}`, Accept: 'application/vnd.github+json', 'User-Agent': 'html-server', 'Content-Type': 'application/json' },
    }).catch(() => {});
  }
}
const COMPRESSIBLE = /^(text\/|application\/json|image\/svg)/;
/** What the API says of a type page `a` at version `n`, with its definition: a user's own page type. */
const typeSummary = (a, n, { template, ...definition }) => ({ name: a.slug, ...definition, version: n, latest_version: a.latest_version, owner: a.owner, builtin: false, url: pageUrl(a.slug) });

/**
 * A page type by name, ready to draw content (renderTemplate): one of the server's own, or
 * a type page this viewer can read. A trusted pin grants continued use of its exact version.
 */
function resolveType(c, name, viewerId, { version, pin, upgrade = false } = {}) {
  if (types().some((t) => t.name === name)) return { ...typeNamed(name), category: name, builtin: true };
  const lost = () => new ApiError(404, `no page type is named '${name}'; there are ${types().map((t) => t.name).join(', ')}, and the type pages GET /api/types lists`);
  if (pin) {
    const source = pin.id == null ? null : c.store.artifactById(pin.id);
    if (!source) throw new ApiError(409, `this page was made with v${pin.version} of the '${name}' type, which is gone: upload the page's HTML instead`);
    if (upgrade) return resolveType(c, source.slug, viewerId);
    const definition = typeDefinition(c.store.readVersion(source, pin.version).source);
    if (!definition) throw lost();
    return { ...definition, name, version: pin.version, pin, category: definition.title };
  }
  let a;
  try { a = c.store.readable(name, viewerId); } catch (e) { if (e.status === 404) throw lost(); throw e; }
  const n = version ?? a.latest_version;
  const d = typeDefinition(c.store.readVersion(a, n).source);
  if (!d) throw a.is_type ? new ApiError(404, `v${n} of '${a.slug}' is not a page type`) : lost();
  return { ...typeSummary(a, n, d), template: d.template, category: d.title, pin: { id: a.id, version: n } };
}

const STATIC_TYPES = { css: 'text/css; charset=utf-8', js: 'text/javascript; charset=utf-8', svg: 'image/svg+xml' };

// This cache is only for the package's public scripts, styles and fonts.
// Verify the file still exists on every request, including a revalidation.
const staticFiles = new Map();
// A public graph buffer is immutable. Its identity changes on any graph
// or view-count change, so its compressed representation can expire with it.
const graphEncodings = new WeakMap();
function sendStatic(c, rel, type, policy) {
  let file = staticFiles.get(rel);
  try {
    const revision = fileRevision(rel);
    if (file?.revision !== revision) {
      const body = fileBytes(rel);
      const tag = '"' + createHash('sha256').update(body).digest('base64url') + '"';
      file = { revision, body, tag };
      if (staticFiles.size >= 128) staticFiles.delete(staticFiles.keys().next().value);
      staticFiles.set(rel, file);
    }
  } catch {
    staticFiles.delete(rel);
    throw new ApiError(404, 'not found');
  }
  const headers = { 'Cache-Control': policy, ETag: 'W/' + file.tag };
  const matches = (c.req.headers['if-none-match'] || '').split(',').some(s => ['*', file.tag, headers.ETag].includes(s.trim()));
  if (matches) return c.send(304, type, '', headers);
  c.send(200, type, file.body, headers, file);
}

/** The server's live sheets, whose cells the API reads and changes. */
const sheets = (c) => { roomHub(c.store); return sheetCells(c.store); };
/** The server's live documents, whose suggestions the API reads and makes. */
const documents = (c) => { roomHub(c.store); return documentSuggestions(c.store); };

class Ctx {
  constructor(store, req, res, url, csp = RENDER_CSP) {
    Object.assign(this, { store, req, res, url, query: url.searchParams, csp });
  }

  send(status, type, body, headers = {}, encodingCache) {
    let buf = Buffer.isBuffer(body) ? body : Buffer.from(body);
    // Text goes gzipped to clients that take it: notes carry their styles and fonts inline.
    // Vary on every response, gzipped or not, so a cache never hands a gzipped copy to a
    // client that didn't ask for one; and text is never sniffed as something else.
    if (this.actorId != null) headers = { 'Cache-Control': 'private, no-store', ...headers };
    headers = { Vary: 'Accept-Encoding', ...(COMPRESSIBLE.test(type) ? { 'X-Content-Type-Options': 'nosniff' } : {}), ...headers };
    this.status = status; // for the usage stats
    if (this.requestId) headers['X-Request-ID'] = this.requestId;
    const finish = bytes => {
      this.res.writeHead(status, { 'Content-Type': type, ...(status !== 304 && { 'Content-Length': bytes.length }), ...headers });
      this.res.end(this.head ? undefined : bytes); // HEAD: the same status and headers, no body
    };
    if (buf.length > 1024 && COMPRESSIBLE.test(type) && /\bgzip\b/.test(this.req.headers['accept-encoding'] || '')) {
      headers = { ...headers, 'Content-Encoding': 'gzip' };
      const route = this.route?.handler;
      const navigation = (route === 'graphData' || route === 'gallery'
        || (route === 'render' && this.req.headers['sec-fetch-dest'] === 'document'
          && !this.query.has('raw') && !this.query.has('embed') && !this.query.has('preview')));
      const shared = navigation && status === 200 && !this.req.headers.authorization && !sso();
      buf = encodingCache?.gzip ?? compress(buf, shared && this.store, route === 'graphData');
      if (encodingCache) encodingCache.gzip = buf;
      if (buf instanceof Promise) {
        this.pending = buf.then(bytes => {
          if (encodingCache) encodingCache.gzip = bytes;
          finish(bytes);
        }, error => {
          if (encodingCache) delete encodingCache.gzip;
          console.error(error);
          this.json(500, { error: 'internal error' });
        });
        return;
      }
    }
    finish(buf);
  }

  json(status, obj, headers) {
    const compact = this.query.has('projection') || this.route?.handler === 'source'
      || (this.route?.handler === 'graphData' && obj.nodes?.length > 256);
    this.send(status, 'application/json', JSON.stringify(obj, null, compact ? undefined : 2) + '\n', headers);
  }

  projectListing(items) {
    const mode = this.query.get('projection');
    return ['brief', 'compact'].includes(mode) ? items.map(a => projectPage(a, mode === 'compact')) : items;
  }
  /** A page of the site's own. Signed in through SSO, its <body> says as whom, for its scripts (the top bar, Upload, comments). */
  html(body, headers = {}) {
    const u = this.sessionUser();
    if (sso()) body = body.replace('<body ', '<body data-sso="1" '); // the menu's Sign in goes through it
    if (u) body = body.replace('<body ', `<body data-sso-user="${u.name.replace(/[&"<>]/g, (ch) => `&#${ch.charCodeAt(0)};`)}" `);
    this.send(200, 'text/html; charset=utf-8', body, headers);
  }
  text(body) { this.send(200, 'text/plain; charset=utf-8', body); }

  /** Adapt a complete delivery result to HTTP; only trusted site pages get SSO identity. */
  deliver(kind, key, extra = {}) {
    const cookie = this.req.headers.cookie || '';
    const delivery = new PageDelivery(this.store, {
      origin: this.origin(), query: this.url.search, document: this.req.headers['sec-fetch-dest'] === 'document',
      fromSite: this.req.headers['sec-fetch-site'] === 'same-origin',
      viewer: () => this.viewerId(), visit: this.visit(), sso: !!sso(),
      theme: cookie.match(/(?:^|;\s*)theme=(dark|light)/)?.[1],
      sidebar: cookie.match(/(?:^|;\s*)sidebar=(hidden)(?:;|$)/)?.[1], ...extra,
    });
    let result;
    try { result = delivery[kind](key); }
    catch (e) {
      // A bookmarked URL arrives before a browser can send its saved token.
      // Keep the same 404 and empty shell for hidden and nonexistent pages.
      // The trusted review script can then retry using the account in this tab.
      if (e.status === 404 && !sso() && !this.req.headers.authorization &&
          this.req.headers['sec-fetch-dest'] === 'document' && (kind === 'named' || kind === 'history') &&
          !['raw', 'embed', 'preview', 'format'].some((flag) => this.query.has(flag))) {
        return this.send(404, 'text/html; charset=utf-8', reviewPage(key, kind), { 'Cache-Control': 'private, no-store' });
      }
      throw e;
    }
    // A page opened in a tab goes first in this browser's recently viewed (see recentViews).
    const seen = result.viewed == null ? {} : { 'Set-Cookie': this.recentCookie([{ id: result.viewed, at: Math.floor(Date.now() / 1000) }, ...this.recentViews().filter((v) => v.id !== result.viewed)]) };
    if (result.kind === 'site') return this.html(result.body, seen);
    if (result.kind === 'redirect') return this.send(302, 'text/plain', '', {
      Location: asciiLocation(result.location), ...(result.noStore ? { 'Cache-Control': 'no-store' } : {}),
    });
    const headers = { 'Content-Security-Policy': result.preview ? PREVIEW_CSP : this.csp, 'X-Content-Type-Options': 'nosniff', ...seen };
    if (result.bridge) headers['X-HTML-Server-Bridge'] = result.bridge;
    if (kind === 'changes' && this.query.has('proposal')) Object.assign(headers, PRIVATE_JSON);
    if (kind === 'named' || kind === 'shared') {
      // The same address answers with Markdown when that is asked for (pageAsMarkdown): say so, and where.
      headers.Vary = 'Accept-Encoding, Accept';
      const md = new URL(this.url);
      md.searchParams.set('format', 'md');
      for (const k of ['bar', 'frame', 'embed', 'raw', 'preview']) md.searchParams.delete(k);
      headers.Link = `<${asciiLocation(md.pathname + md.search)}>; rel="alternate"; type="text/markdown"`;
    }
    if (kind === 'changes' || (result.preview && this.query.get('compare') === '1')) {
      headers['Cache-Control'] = 'private, no-store';
      headers['Referrer-Policy'] = 'no-referrer';
    } else if (result.preview) {
      // A page of cards asks for every preview again on each visit. The browser may keep
      // one, but asks each time whether it still stands (no-cache), so who may read the
      // page is checked as ever; when the preview is the same, nothing is sent again.
      headers.ETag = `W/"${createHash('sha256').update(result.body).digest('base64url').slice(0, 27)}"`;
      headers['Cache-Control'] = 'private, no-cache';
      const asked = (this.req.headers['if-none-match'] || '').split(',').map((t) => t.trim());
      if (asked.includes(headers.ETag)) return this.send(304, 'text/html; charset=utf-8', '', headers);
    }
    this.send(200, 'text/html; charset=utf-8', result.body, headers);
  }

  /**
   * The pages this browser opened last, newest first: its `recent` cookie, which only the
   * server reads. Each is `<id>-<when, seconds in base 36>`; one from 0.27.0 is the id alone.
   */
  recentViews() {
    const value = (this.req.headers.cookie || '').match(new RegExp(`(?:^|;\\s*)${RECENT_COOKIE}=([\\w.-]+)`))?.[1] || '';
    return value.split('.').filter(Boolean).slice(0, RECENT_PAGES).map((part) => {
      const [id, at] = part.split('-');
      return { id: /^\d+$/.test(id) ? Number(id) : NaN, at: at && /^[0-9a-z]+$/.test(at) ? parseInt(at, 36) : null };
    }).filter((v) => Number.isSafeInteger(v.id));
  }

  /** The Set-Cookie that keeps `views` (recentViews' shape) as this browser's list; none of them, and it's forgotten. */
  recentCookie(views) {
    const value = views.slice(0, RECENT_PAGES).map((v) => (v.at == null ? `${v.id}` : `${v.id}-${v.at.toString(36)}`)).join('.');
    return `${RECENT_COOKIE}=${value}; Path=/; Max-Age=${value ? 365 * 86400 : 0}; HttpOnly; SameSite=Lax${this.origin().startsWith('https:') ? '; Secure' : ''}`;
  }

  /** ?page=<name>[&depth=n]: a local graph around one page (depth 1-3, default 1). */
  graphScope() {
    const depth = this.int('depth');
    if (depth != null && (depth < 1 || depth > 3)) throw new ApiError(400, 'depth must be 1, 2 or 3');
    return { focus: this.query.get('page') || undefined, depth: depth ?? 1 };
  }

  /**
   * A gallery listing, or with ?fragment just its cards (what live search swaps in).
   * `page()` gives what only the whole page shows (its categories and total), so a
   * fragment, asked for at every key pressed, doesn't work them out.
   */
  listing(items, opts, page = () => ({})) {
    const base = opts.base || (opts.section === 'gallery' ? '/gallery' : '/');
    // Previous and Next keep everything else in the address (search, tag, order, layout).
    if (opts.pages > 1) {
      const keep = new URLSearchParams(this.query);
      keep.delete('fragment');
      keep.delete('filters');
      opts.pager = pagerNav(opts.page, opts.pages, (n) => {
        const p = new URLSearchParams(keep);
        if (n > 1) p.set('page', String(n)); else p.delete('page');
        return `${base}${p.size ? `?${p}` : ''}`;
      });
    }
    const view = VIEWS.includes(this.query.get('view')) ? this.query.get('view') : 'grid';
    opts.tokenFrames = !!this.req.headers.authorization;
    if (this.query.get('fragment')) {
      const cards = resultsBody(items, opts.q, { ...opts, base, view, count: countLabel(items, opts) });
      const filters = (opts.scope || opts.kind) && this.query.has('filters')
        ? `<template data-filters>${galleryMenus({ ...opts, ...page(), base, view })}</template>` : '';
      return this.html(cards + filters);
    }
    this.html(galleryPage(items, { ...opts, ...page(), view, explorer: this.explorer() }));
  }

  /** ?page= for the home page and folders: which PAGE_SIZE cards to show (1, the first, unless given). */
  pageNumber() {
    const n = this.int('page') ?? 1;
    if (!Number.isInteger(n) || n < 1 || n > 1e6) throw new ApiError(400, 'page must be a page number, from 1');
    return n;
  }

  /** The page that shows a claimed token, once, with how to use it here. */
  claimed(shown) { return claimedPage({ ...shown, server: this.origin(), cli: !!cliPackage() }); }

  /** The docs' Markdown (pages.js): all of them, or with `summary` as /docs shows them; and the MCP and API pages. */
  docsOptions() { return { tools: MCP_TOOLS, cliHere: !!cliPackage() }; }
  docs(options) { return docsMarkdown(this.origin(), ROUTES, { ...this.docsOptions(), ...options }); }
  mcpDocs() { return mcpMarkdown(this.origin(), this.docsOptions()); }
  apiDocs() { return apiMarkdown(this.origin(), ROUTES); }
  /** The viewer's pages, for the explorer in every page's sidebar. */
  explorer() { return this.store.explorer(this.viewerId()); }

  /** ?days= for the usage stats: a number of days, or `all`. The API defaults to 30, /stats to USAGE_DAYS. */
  usageDays(fallback = 30) {
    if (this.query.get('days') === 'all') return null;
    const d = this.int('days') ?? fallback;
    if (!Number.isInteger(d) || d < 1 || d > 36500) throw new ApiError(400, 'days must be a number of days, or all');
    return d;
  }

  /** ?weeks= for /stats's Popular list: a number of weeks (default POPULAR_WEEKS), or `all`. */
  popularWeeks() {
    if (this.query.get('weeks') === 'all') return null;
    const w = this.int('weeks') ?? POPULAR_WEEKS;
    if (w < 1 || w > POPULAR_MAX_WEEKS) throw new ApiError(400, `weeks must be a number of weeks (1-${POPULAR_MAX_WEEKS}), or all`);
    return w;
  }

  /**
   * This server's address as people reach it: HTML_SERVER_PUBLIC_URL (or OIDC_REDIRECT_URI's)
   * when set; else as this request reached it, behind a proxy that terminates TLS with the
   * scheme it says it used.
   */
  origin() { return publicOrigin() ?? this.requestOrigin(); }

  /** This server as this request reached it: behind a proxy that terminates TLS, the scheme it says it used. */
  requestOrigin() {
    const proto = String(this.req.headers['x-forwarded-proto'] || '').split(',')[0].trim();
    return `${proto === 'https' ? 'https' : 'http'}://${this.req.headers.host || 'localhost'}`;
  }

  // Reads and completed writes offer the same summary. Keep full history
  // by default for existing HTTP clients that use versions, moves or made.
  pageDetails(slug, viewerId) {
    return this.store.describe(slug, viewerId, { summary: this.query.get('summary') === '1' });
  }

  uploadAccess() {
    const newVisibility = this.query.get('new_visibility');
    return {
      newVisibility,
      visibility: newVisibility == null ? this.query.get('visibility') || this.req.headers['x-visibility'] : undefined,
      team: this.query.get('team') ?? this.req.headers['x-team'],
    };
  }

  uploadBase() {
    const header = this.req.headers['x-base'];
    return this.int('base') ?? (header && /^\d+$/.test(header) ? Number(header) : null);
  }

  /** Markdown asked for, not the page: `?format=md` or an Accept header preferring text/markdown (src/markdown-form.js). */
  wantsMarkdown() { return wantsMarkdown(this.query, this.req.headers.accept); }

  int(name) {
    const v = this.query.get(name);
    if (v == null || v === '') return null;
    if (!/^\d+$/.test(v) || !Number.isSafeInteger(Number(v))) throw new ApiError(400, `${name} must be a number within the safe integer range`);
    return Number(v);
  }

  since() {
    const raw = this.query.get('since');
    return raw == null || raw === '' ? undefined : /^\d+(\.\d+)?$/.test(raw) ? Number(raw) : Date.parse(raw) / 1000;
  }

  async body(extra = 0) {
    const chunks = [];
    let size = 0;
    for await (const c of this.req) {
      size += c.length;
      if (size > MAX_BODY_BYTES + extra) throw new ApiError(413, `too big: this server takes up to ${+(MAX_BODY_BYTES / 1024 / 1024).toFixed(1)} MB per upload`);
      chunks.push(c);
    }
    return Buffer.concat(chunks);
  }

  async jsonBody(bytes) {
    bytes ??= await this.body();
    let data;
    try { data = JSON.parse(bytes.toString('utf8') || '{}'); } catch { throw new ApiError(400, 'body must be JSON'); }
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new ApiError(400, 'body must be a JSON object');
    return data;
  }

  /**
   * Who's asking: the bearer token's user, or a browser signed in through SSO. A claims-only
   * token works only where `claims` says it may (making claim links, /api/me). With SSO, the
   * token of someone who signs in through it stops working after OIDC_TOKEN_IDLE_DAYS
   * without signing in, so people the provider has removed lose API access too.
   */
  user({ admin = false, claims = false } = {}) {
    const auth = this.req.headers.authorization || '';
    let u;
    if (auth.startsWith('Bearer ')) {
      const token = auth.slice(7).trim();
      u = this.store.userForToken(token);
      if (!u && MAINTENANCE_OK.has(this.route?.handler)) u = this.store.userForMaintenanceToken(token);
      if (!u) throw new ApiError(401, 'bad token');
      const s = sso();
      if (s?.tokenIdleDays && u.oidc_sub != null && (u.last_sso_at ?? 0) < Date.now() / 1000 - s.tokenIdleDays * 86400) {
        throw new ApiError(401, `this token stopped working: its owner hasn't signed in for ${s.tokenIdleDays} days. Sign in at ${this.origin()}/account and it works again`);
      }
    } else {
      u = this.sessionUser();
      if (!u) throw new ApiError(401, sso() ? 'sign in, or send a bearer token' : 'missing bearer token');
    }
    this.actorId = u.id; // keep the authenticated identity even if a handler rotates its token
    if (u.claims_only && !claims) throw new ApiError(403, 'this token can only make claim links');
    if (admin && !u.is_admin) throw new ApiError(403, 'admin only');
    return u;
  }

  /** Reads are open: no token means anonymous (or, with SSO, the signed-in browser); a bad token is still an error. */
  viewerId() { return this.req.headers.authorization ? this.user().id : this.sessionUser()?.id ?? null; }

  /**
   * The browser's signed-in user (SSO), or null. Its cookie counts for this site's own pages
   * and for opening an address (a link, a bookmark), never for a request an uploaded page
   * makes: pages are sandboxed with an opaque origin, so theirs arrive cross-site, or with
   * Origin: null, and get nothing of the viewer's. A change (anything but GET) also has to
   * come from this site's pages (its Origin), so another site can't make one (CSRF).
   */
  sessionUser() {
    if (this.session !== undefined) return this.session;
    this.session = null;
    if (!sso()) return null;
    const h = this.req.headers;
    const id = (h.cookie || '').match(new RegExp(`(?:^|;\\s*)${SESSION_COOKIE}=([\\w-]+)`))?.[1];
    if (!id || h.origin === 'null') return null;
    const read = this.req.method === 'GET' || this.req.method === 'HEAD';
    const site = h['sec-fetch-site'];
    const opening = read && h['sec-fetch-mode'] === 'navigate' && h['sec-fetch-dest'] === 'document';
    if (site && site !== 'same-origin' && site !== 'none' && !opening) return null;
    // Its public address, or the one this request came to (an admin on the machine itself).
    if (!read && h.origin !== this.origin() && h.origin !== this.requestOrigin()) return null;
    this.session = this.store.sessionUser(id);
    if (this.session && !h.authorization) this.actorId = this.session.id;
    return this.session;
  }
  /**
   * Who's viewing, for the view count; null for HEAD (link checkers and uptime monitors aren't
   * views). Behind a reverse proxy every request comes from the proxy, so the client's own
   * address is the first in X-Forwarded-For when there is one. Only ever hashed into a daily
   * visitor id: someone setting it themselves can only count as more visitors, as they could
   * by changing their user agent.
   */
  visit() {
    if (this.head) return null;
    const forwarded = String(this.req.headers['x-forwarded-for'] || '').split(',')[0].trim();
    return [forwarded || this.req.socket.remoteAddress, this.req.headers['user-agent'] || ''];
  }
}

// Each store's webhooks (src/webhooks.js): told of what the store says happened. Exported for the tests.
const webhookSenders = new WeakMap();
export function webhooksFor(store) {
  if (!webhookSenders.has(store)) {
    const hooks = new Webhooks(store, { origin: () => publicOrigin() ?? hooks.seen ?? '' });
    webhookSenders.set(store, hooks);
    store.notify = (events) => hooks.handle(events);
  }
  return webhookSenders.get(store);
}
function adminOnly(c) {
  const u = c.user();
  if (!u.is_admin) throw new ApiError(403, 'only an admin sets the site\'s webhooks');
  return u;
}

// A page as Markdown, for agents (src/markdown-form.js): by its name, or by a share link (`share`).
// Who may read it is asked as for the page itself; it counts as a visit like any other.
const LLMS_TXT_PAGES = 500;
function pageAsMarkdown(c, slug, share) {
  const n = c.int('v'), viewer = (() => { try { return c.viewerId(); } catch (e) { if (share) return null; throw e; } })();
  if (slug) {
    const a = c.store.readable(slug, viewer), old = c.store.oldAddress(slug);
    if (old?.artifact_id === a.id && a.state === ACTIVE) return c.send(302, 'text/plain', '', { Location: asciiLocation(pageUrl(a.slug) + c.url.search), 'Cache-Control': 'no-store' });
  }
  const r = share ? c.store.renderShare(share, n, c.visit(), viewer, { password: c.req.headers['x-share-password'] }) : c.store.render(slug, n, viewer, c.visit());
  const url = c.origin() + (share ? `/v/${encodeURIComponent(share)}` : pageUrl(r.page.slug));
  c.send(200, 'text/markdown; charset=utf-8', r.version.markdown(c.origin()), {
    'X-Content-Type-Options': 'nosniff', Vary: 'Accept-Encoding, Accept', 'Cache-Control': 'private, no-cache',
    'Content-Location': `${url}?format=md${n ? `&v=${n}` : ''}`, 'X-HTML-Server-Version': String(r.version.n),
  });
}

// A limited link (/v/<token>): the page, or in a browser a page saying it ran out or asking its password.
const GATE_HEADERS = { 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'X-Robots-Tag': 'noindex' };
function openShared(c, share, password) {
  try { c.deliver('shared', share, { password }); } catch (e) {
    const browser = /\btext\/html\b/.test(c.req.headers.accept || '');
    if (!(e instanceof ApiError) || !browser || !(e.status === 410 || (e.status === 401 && e.password))) throw e;
    const page = e.status === 410 ? sharedLinkPage({ title: 'This link no longer works', text: `${e.message[0].toUpperCase()}${e.message.slice(1)}. Ask whoever sent it for a new one.` })
      : sharedLinkPage({ title: 'This page needs a password', text: 'Whoever sent you this link has the password.', password: true, error: password != null ? 'That password is not right.' : '' });
    c.send(e.status, 'text/html; charset=utf-8', page, GATE_HEADERS);
  }
}
/** A limited link's address in full, as its owner copies it. */
const withOrigin = (c, link) => ({ ...link, url: c.origin() + link.url });
/** "7d", "12h", "30m", "90s" or a number of seconds, as seconds. */
function seconds(v) {
  if (typeof v === 'number') return v;
  const m = /^(\d+(?:\.\d+)?)\s*([smhdw])$/i.exec(String(v).trim());
  if (!m) throw new ApiError(400, 'expires_in is a number of seconds, or a length of time like "30m", "12h" or "7d"');
  return Number(m[1]) * { s: 1, m: 60, h: 3600, d: 86400, w: 604800 }[m[2].toLowerCase()];
}
// Password tries on limited links, per link and client.
const LINK_PASSWORD_RATE = 10; // a minute
const linkLimiters = new WeakMap();
function linkLimiter(store) {
  if (!linkLimiters.has(store)) linkLimiters.set(store, new RateLimiter());
  return linkLimiters.get(store);
}

// Each store's count of searches per client (src/rate-limit.js): one server, one count.
// Exported for the tests, which stop its clock.
const searchLimiters = new WeakMap();
export function searchLimiter(store) {
  if (!searchLimiters.has(store)) searchLimiters.set(store, new RateLimiter());
  return searchLimiters.get(store);
}

// Each store's searches waiting to be counted (src/search-log.js), while it keeps searches
// (`config track-searches on`). Exported for the tests, which move its clock.
const searchLogs = new WeakMap();
export function searchLog(store) {
  if (!searchLogs.has(store)) searchLogs.set(store, new SearchLog());
  return searchLogs.get(store);
}
/** Count the searches `settled(log)` gives. A failure here never fails the request. */
function countSearches(store, settled) {
  try {
    if (!store.trackSearches) return;
    for (const s of settled(searchLog(store))) store.recordSearch(s);
  } catch (e) {
    console.error('search stats: not recorded:', e.message);
  }
}

/** One person's page outcomes. Only an admin's include what people searched for, as in the usage stats. */
function outcomesFor(c, user) {
  const searches = !!user.is_admin;
  if (searches) countSearches(c.store, (log) => log.settled());
  return pageOutcomes(c.store, user.id, { days: c.usageDays(OUTCOME_DAYS), searches });
}

const handlers = {
  // --- reads, open to everyone subject to visibility ---
  gallery(c) {
    // The logo opens the welcome screen even after the library has pages.
    // The overview is public regardless of who is browsing.
    if (c.query.get('home') === '1' && !c.query.get('fragment')) {
      const recent = c.store.recentlyAdded(null, { limit: 6 });
      return c.html(landingPage(recent, recent.length ? c.store.popularPages(null) : []));
    }
    const q = (c.query.get('q') || '').trim();
    const category = c.query.get('category') || '';
    const conceptType = c.query.get('concept_type') || '';
    const sort = c.query.get('sort') || '';
    const page = c.pageNumber();
    // ?team=: that team's pages as this viewer sees them, its own included for a member (the
    // Account page links here). The unfiltered home page stays public.
    const team = c.query.get('team') || undefined;
    const scope = c.query.get('scope') || undefined;
    const kind = c.query.get('kind') || undefined;
    const viewer = scope || team || kind ? c.viewerId() : null;
    if (viewer == null && SCOPES.includes(scope) && !c.query.get('fragment')) {
      // A bookmarked view can sign in with a saved token after navigation.
      return c.listing([], { q, category, kind, conceptType, scope, team, sort, page, section: 'pages', signIn: true });
    }
    const filters = { kind, category: category || undefined, conceptType: conceptType || undefined, team, scope };
    const items = c.store.list(viewer, { ...filters, q: q || undefined, sort: sort || undefined,
      limit: PAGE_SIZE, offset: (page - 1) * PAGE_SIZE, snippets: CARD_SNIPPETS });
    // Counted, not the cards: a listing shows one page of them.
    const total = c.store.count(viewer, filters);
    const found = q ? c.store.count(viewer, { ...filters, q }) : total;
    c.listing(items, { q, category, kind, conceptType, sort, scope, team: team || '', section: 'pages', total, found, page, pages: Math.ceil(found / PAGE_SIZE) },
      () => ({ categories: c.store.categories(scope || kind ? viewer : null, scope, kind), conceptTypes: c.store.conceptTypes(viewer, { team, scope, kind }) }));
  },
  folders(c) {
    const paths = new Set();
    const viewer = c.viewerId();
    const folders = [...c.store.explorer(viewer).map((a) => parentPath(a.slug)), ...c.store.teamFolderPaths(viewer)];
    for (const path of folders) {
      for (let folder = path; folder && !paths.has(folder); folder = parentPath(folder)) paths.add(folder);
    }
    c.json(200, [...paths].sort());
  },
  folderTeam(c) {
    const u = c.user();
    if (!c.query.has('folder') || !c.query.has('to')) throw new ApiError(400, 'say which folder and team: ?folder=PATH&to=TEAM, or &to= for none');
    c.json(200, c.store.setFolderTeam(u, c.query.get('folder').replace(/^\/+|\/+$/g, ''), c.query.get('to'), { teamOnly: c.query.get('team_only') === '1' }));
  },
  adoptFolder(c) {
    const u = c.user();
    c.json(200, c.store.adoptFolder(u.id, (c.query.get('folder') || '').replace(/^\/+|\/+$/g, '')));
  },
  folder(c, { folder }) {
    try { validatePath(folder, { folder: true }); } catch { throw new ApiError(404, 'no such folder'); }
    const viewer = c.viewerId();
    const { folders } = c.store.folder(folder, viewer);
    const q = (c.query.get('q') || '').trim(), sort = c.query.get('sort') || '';
    const recursive = c.query.get('recursive') === '1';
    const category = c.query.get('category') || '';
    const conceptType = c.query.get('concept_type') || '';
    const page = c.pageNumber();
    // A bundle's index.md is shown above the cards and its log.md linked beside it, so neither is a card.
    const kind = c.query.get('kind') || undefined;
    const filters = { folder, kind, recursive: !!q || recursive, category, conceptType: conceptType || undefined, listed: true };
    const items = c.store.list(viewer, { ...filters, q, sort: sort || undefined, limit: PAGE_SIZE, offset: (page - 1) * PAGE_SIZE });
    const total = c.store.count(viewer, filters);
    const found = q ? c.store.count(viewer, { ...filters, q }) : total;
    c.listing(items, { q, sort, category, kind, conceptType, section: 'pages', base: `/${encodePath(folder)}/`, folder, folders, folderTeam: c.store.folderInfo(folder),
      recursive, total, found, page, pages: Math.ceil(found / PAGE_SIZE) },
    () => ({ conceptTypes: c.store.conceptTypes(viewer, { folder, kind, recursive: filters.recursive, listed: true }), folderFiles: c.store.folderFiles(folder, viewer) }));
  },
  async movePages(c) {
    const user = c.user();
    const body = await c.jsonBody();
    c.json(200, { results: c.store.movePages(user.id, body.moves) });
  },
  async syncLookup(c) {
    const user = c.user();
    const { names } = await c.jsonBody();
    c.json(200, c.store.syncLookup(user.id, names), PRIVATE_JSON);
  },
  async syncMoves(c) {
    const user = c.user();
    const { source, moves, dry_run = false } = await c.jsonBody();
    if (!source || typeof source !== 'string' || typeof dry_run !== 'boolean') throw new ApiError(400, 'give a source folder and a boolean dry_run');
    c.json(200, c.store.movePages(user.id, moves, { source, dryRun: dry_run }), PRIVATE_JSON);
  },
  stats(c) {
    const viewer = c.viewerId(), popular = c.popularWeeks();
    if (c.query.get('fragment') === 'popular') {
      const pages = c.store.popularPages(viewer, { weeks: popular, limit: 10 });
      return c.html(popularList({ weeks: popular, pages }));
    }
    c.html(statsPage(c.store.stats(viewer, { popular }), { explorer: c.explorer() }));
  },
  statsData(c) { c.json(200, c.store.stats(c.viewerId(), { popular: c.popularWeeks() })); },
  outcomesData(c) { c.json(200, outcomesFor(c, c.user()), PRIVATE_JSON); },
  outcomes(c) {
    const u = c.user();
    c.html(outcomesSection(outcomesFor(c, u), { admin: !!u.is_admin, sso: !!sso() }), { 'Cache-Control': 'private, no-store' });
  },
  teamOutcomesData(c, { team }) { c.json(200, teamOutcomes(c.store, c.user(), team, { days: c.usageDays(OUTCOME_DAYS) }), PRIVATE_JSON); },
  teamOutcomes(c) {
    const u = c.user(), days = c.usageDays(OUTCOME_DAYS), teams = reportTeams(c.store, u);
    const name = c.query.get('team') || teams[0]?.name;
    const report = name ? teamOutcomes(c.store, u, name, { days, teams }) : null;
    c.html(teamSection(report, teams, { admin: !!u.is_admin, sso: !!sso() }), { 'Cache-Control': 'private, no-store' });
  },
  random(c) {
    const filter = (k) => c.query.get(k) || undefined;
    const folder = filter('folder');
    const slug = c.store.random(c.viewerId(), { not: filter('not'), folder, category: filter('category') });
    // Nothing to pick from: the folder or the home page, which say so.
    const to = slug ? pageLocation(slug) : folder ? `/${encodePath(folder)}/` : '/';
    c.send(302, 'text/plain', '', { Location: to, 'Cache-Control': 'no-store' });
  },
  // Searches that have settled since the last one came in are counted first, so the numbers are up to date.
  usageData(c) { c.user({ admin: true }); countSearches(c.store, (log) => log.settled()); c.json(200, c.store.usage({ days: c.usageDays() })); },
  usage(c) { c.user({ admin: true }); countSearches(c.store, (log) => log.settled()); c.html(usageSection(c.store.usage({ days: c.usageDays(USAGE_DAYS) }))); },
  personData(c, { name }) { const u = c.user({ admin: true }); c.json(200, c.store.personActivity(name, { days: c.usageDays() }, u.id)); },
  person(c, { name }) { const u = c.user({ admin: true }); c.html(personSection(c.store.personActivity(name, { days: c.usageDays(USAGE_DAYS) }, u.id))); },
  graphData(c) {
    const viewer = c.viewerId(), graph = c.store.graph(viewer, c.graphScope());
    if (viewer == null && graph.focus == null && graph.nodes.length > 256 && !sso() && !c.req.headers.authorization) {
      const body = encodePublicGraph(graph);
      if (!graphEncodings.has(body)) graphEncodings.set(body, {});
      return c.send(200, 'application/json', body, {}, graphEncodings.get(body));
    }
    c.json(200, graph);
  },
  examples(c) {
    const q = (c.query.get('q') || '').trim();
    const category = c.query.get('category') || '';
    const found = findExamples({ q, category });
    c.listing(found, { q, category, section: 'gallery', total: q ? findExamples({ category }).length : found.length, found: found.length },
      () => ({ categories: exampleCategories() }));
  },
  example(c, { file }) {
    if (!c.query.has('source')) return c.deliver('example', file);
    const bytes = exampleHtml(file);
    if (!bytes) throw new ApiError(404, 'no such example');
    c.send(200, 'text/plain; charset=utf-8', bytes, {
      'X-Content-Type-Options': 'nosniff', 'X-Source-SHA256': createHash('sha256').update(bytes).digest('hex'),
    });
  },
  docs(c) {
    c.html(markdownPage({ title: 'Docs', md: c.docs({ summary: true }), source: c.docs(), active: 'docs', sourceUrl: '/docs.md',
      explorer: c.explorer(), moved: movedDocs(c.origin(), ROUTES, c.docsOptions()) }));
  },
  mcpDocs(c) { c.html(markdownPage({ title: 'Connect your agent', md: c.mcpDocs(), active: 'docs/mcp', sourceUrl: '/docs/mcp.md', explorer: c.explorer() })); },
  mcpSource(c) { c.send(200, 'text/markdown; charset=utf-8', c.mcpDocs()); },
  apiDocs(c) { c.html(markdownPage({ title: 'Use the API', md: c.apiDocs(), active: 'docs/api', sourceUrl: '/docs/api.md', explorer: c.explorer() })); },
  apiSource(c) { c.send(200, 'text/markdown; charset=utf-8', c.apiDocs()); },
  guideDocs(c, { name }) {
    const page = guidePage(name);
    if (!page) throw new ApiError(404, 'no such guide page');
    c.html(markdownPage({ title: page.title, md: page.md, active: `docs/guide/${name}`, sourceUrl: `${page.url}.md`, render: renderGuide }));
  },
  guideSource(c, { name }) {
    const page = guidePage(name);
    if (!page) throw new ApiError(404, 'no such guide page');
    c.send(200, 'text/markdown; charset=utf-8', page.md);
  },
  searchDocs(c) {
    if (limitSearches(c).wait) return;
    const q = (c.query.get('q') || '').trim();
    if (!q) throw new ApiError(400, 'search needs ?q=');
    const limit = c.int('limit') ?? 5;
    if (!Number.isInteger(limit) || limit < 1) throw new ApiError(400, 'limit must be a number, from 1');
    const { match, results } = docsSearch().search(q, { limit: Math.min(limit, 20), any: true });
    c.json(200, { query: q, count: results.length, match, results: results.map(({ md, ...r }) => ({ ...r, markdown: md })) });
  },
  docsSource(c) { c.send(200, 'text/markdown; charset=utf-8', c.docs()); },
  about(c) { c.html(markdownPage({ title: 'About', md: aboutMarkdown(), active: 'about', sourceUrl: '/about.md', explorer: c.explorer() })); },
  aboutSource(c) { c.send(200, 'text/markdown; charset=utf-8', aboutMarkdown()); },
  // Fonts are cached for a year: browsers do not ask again, so a changed font must ship
  // under a new file name (and new links in style.css and FONT_PRELOAD) to reach them.
  font(c, { font }) {
    sendStatic(c, `public/fonts/${font}`, 'font/woff2', 'public, max-age=31536000');
  },
  /** Browser libraries from node_modules (src/vendor.js): Yjs for the note editor, Excalidraw for whiteboards. */
  vendor(c, { file }) {
    const { body, type } = vendorFile(file);
    c.send(200, type, body, { 'Cache-Control': 'public, max-age=3600', 'Access-Control-Allow-Origin': '*', 'X-Content-Type-Options': 'nosniff' });
  },
  static(c, { file }) {
    const type = STATIC_TYPES[file.split('.').pop()];
    if (!type) throw new ApiError(404, 'not found');
    sendStatic(c, `public/${file}`, type, 'no-cache');
  },
  bundleFile(c, { id, n, key, file }) {
    if (c.req.headers['service-worker'] === 'script') throw new ApiError(403, 'service workers are unavailable for published files');
    const path = !file || file.endsWith('/') ? file + 'index.html' : file;
    const body = c.store.bundleFile(Number(id), Number(n), key, path, !!sso());
    c.send(200, bundleMime(path), body, {
      'Content-Security-Policy': c.csp, 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer',
      'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-store',
    });
  },
  render(c, { slug }) {
    if (c.wantsMarkdown()) return pageAsMarkdown(c, slug);
    c.deliver('named', slug);
  },
  renderShare(c, { share }) {
    if (c.wantsMarkdown()) return pageAsMarkdown(c, null, share);
    openShared(c, share);
  },
  /** The site's index for agents (llmstxt.org): the pages this reader may read, as Markdown links. */
  llmsTxt(c) {
    const pages = c.store.list(c.viewerId(), { limit: LLMS_TXT_PAGES + 1, sort: 'updated', listed: true, snippets: 0 });
    c.send(200, 'text/markdown; charset=utf-8', llmsTxt({ origin: c.origin(), pages: pages.slice(0, LLMS_TXT_PAGES).map((p) => ({ ...p, url: pageUrl(p.slug) })), more: pages.length > LLMS_TXT_PAGES }),
      { 'Cache-Control': 'private, no-cache', Vary: 'Authorization, Cookie' });
  },
  /** A limited link's password, from the form its page shows (pages.js sharedLinkPage). */
  async openShare(c, { share }) {
    const wait = linkLimiter(c.store).take(`${share} ${clientAddress(c.req)}`, LINK_PASSWORD_RATE);
    if (wait) {
      return c.send(429, 'text/html; charset=utf-8', sharedLinkPage({ title: 'Too many tries', text: `Wait ${wait} seconds, then try the password again.` }), { ...GATE_HEADERS, 'Retry-After': String(wait) });
    }
    const form = new URLSearchParams((await c.body()).toString('utf8').slice(0, 4096));
    openShared(c, share, form.get('password') ?? '');
  },
  collaborators(c, { slug }) { c.json(200, c.store.collaborators(c.user().id, slug)); },
  invitees(c, { slug }) { c.json(200, c.store.invitees(c.user(), slug, c.query.get('q'))); },
  async setCollaborator(c, { slug }) {
    const user = c.user();
    const { name, role } = await c.jsonBody();
    c.json(200, c.store.setCollaborator(user.id, slug, name, role));
  },
  revokeCollaborator(c, { slug }) { c.json(200, c.store.revokeCollaborator(c.user().id, slug, c.query.get('name'))); },
  async markReviewed(c, { slug }) {
    const user = c.user();
    const { version } = await c.jsonBody();
    c.json(200, c.store.markReviewed(user.id, slug, version));
  },
  shareLinks(c, { slug }) { c.json(200, c.store.shareLinks(c.user().id, slug).map((l) => withOrigin(c, l))); },
  async createShareLink(c, { slug }) {
    const d = await c.jsonBody();
    const expiresIn = d.expires_in ?? d.expires;
    c.json(201, withOrigin(c, c.store.createShareLink(c.user().id, slug, {
      expiresIn: expiresIn == null ? undefined : seconds(expiresIn), maxViews: d.max_views ?? undefined, password: d.password ?? undefined, version: d.version ?? undefined, note: d.note ?? '',
    })));
  },
  webhooks(c) {
    adminOnly(c);
    const hooks = webhooksFor(c.store);
    c.json(200, c.store.webhooks().map((h) => webhookInfo(h, hooks.last.get(h.id))));
  },
  async addWebhook(c) {
    const u = adminOnly(c), list = c.store.webhooks();
    const hook = webhook(await c.jsonBody(), list);
    c.store.setWebhooks(u, [...list, hook]);
    c.json(201, webhookInfo(hook));
  },
  deleteWebhook(c, { id }) {
    const u = adminOnly(c), list = c.store.webhooks();
    if (!list.some((h) => h.id === id)) throw new ApiError(404, 'no such webhook');
    c.store.setWebhooks(u, list.filter((h) => h.id !== id));
    c.json(200, { deleted: id });
  },
  async testWebhook(c, { id }) {
    adminOnly(c);
    const hook = c.store.webhooks().find((h) => h.id === id);
    if (!hook) throw new ApiError(404, 'no such webhook');
    const origin = c.origin();
    c.json(200, await webhooksFor(c.store).deliver(hook, { event: 'test', at: new Date().toISOString(), url: origin, text: `A test from HTML Server at ${origin}: this webhook works` }));
  },
  revokeShareLink(c, { id }) { c.json(200, c.store.revokeShareLink(c.user().id, Number(id))); },
  // Always the shell: the script loads the page with the viewer's saved token, so
  // private pages work and missing ones show "not found" in place.
  runPage(c, { slug }) { c.html(runPage(validatePath(slug), { explorer: c.explorer() })); },
  review(c, { slug }) {
    const editors = { document: documentPage, sheet: sheetPage, slides: deckEditPage, note: editPage };
    c.html((editors[editorAsked(c.query)] ?? reviewPage)(slug));
  },
  async preview(c, { slug }) {
    c.user();
    const source = (await c.body()).toString('utf8');
    const delivery = new PageDelivery(c.store, { viewer: () => c.viewerId(), sso: !!sso() });
    // Sandboxed with no scripts at all, whatever --sandbox-allow adds: a draft is only looked at.
    c.send(200, 'text/html; charset=utf-8', delivery.preview(slug, source).body, { 'Content-Security-Policy': 'sandbox', 'Cache-Control': 'no-store' });
  },
  history(c, { slug }) { c.deliver('history', slug); },
  reviewChanges(c, { slug }) { c.deliver('changes', slug); },
  stalePages(c) {
    c.json(200, c.store.maintenance.stale(c.user().id, c.int('limit') ?? 50, c.int('offset') ?? 0), PRIVATE_JSON);
  },
  getMaintenance(c, { slug }) {
    const user = c.user();
    const plan = c.store.maintenance.read(user.id, slug, c.query.get('source') === '1', c.int('source_offset'));
    c.json(200, { ...plan, has_agent_key: !!user.maintenance_hash }, PRIVATE_JSON);
  },
  async setMaintenance(c, { slug }) {
    const user = c.user();
    const { spec, spec_revision } = await c.jsonBody();
    if (!spec) throw new ApiError(400, 'give a maintenance spec');
    c.json(200, c.store.maintenance.configure(user.id, slug, spec, spec_revision), PRIVATE_JSON);
  },
  removeMaintenance(c, { slug }) {
    c.json(200, c.store.maintenance.configure(c.user().id, slug, null, c.query.get('revision')), PRIVATE_JSON);
  },
  async proposeUpdate(c, { slug }) {
    const body = await c.jsonBody();
    c.json(201, c.store.maintenance.propose(c.user().id, slug, body), PRIVATE_JSON);
  },
  proposalPreview(c, { slug }) {
    const delivery = new PageDelivery(c.store, { viewer: c.user().id });
    c.json(200, { html: delivery.proposalPreview(slug, c.query.get('proposal')) }, PRIVATE_JSON);
  },
  async decideUpdate(c, { slug }) {
    const body = await c.jsonBody();
    const user = c.user();
    const result = c.store.maintenance.decide(user.id, slug, body);
    c.json(200, body.decision === 'approve' ? c.pageDetails(result.slug, user.id) : result, PRIVATE_JSON);
  },
  makeMaintenanceToken(c) { c.json(201, c.store.maintenanceToken(c.user().id), PRIVATE_JSON); },
  revokeMaintenanceToken(c) { c.json(200, c.store.maintenanceToken(c.user().id, true), PRIVATE_JSON); },
  list(c) {
    const viewer = c.viewerId();
    const state = c.query.get('state') || ACTIVE;
    if (![ACTIVE, TRASHED].includes(state)) throw new ApiError(400, 'state must be active or trashed');
    if (state === TRASHED && viewer == null) throw new ApiError(401, 'trash is visible to its owner only');
    const source = c.query.get('source') || undefined;
    const limit = Math.min(c.int('limit') ?? 50, LIST_LIMIT), offset = c.int('offset') ?? 0;
    if (c.query.get('inventory') === '1') {
      if (viewer == null) throw new ApiError(401, 'sign in to list synced files');
      if (!source) throw new ApiError(400, 'a sync inventory needs a source folder');
      return c.json(200, c.store.syncInventory(viewer, source, state, limit, offset), PRIVATE_JSON);
    }
    c.json(200, c.projectListing(c.store.list(viewer, {
      q: c.query.get('q') || undefined,
      kind: c.query.get('kind') || undefined,
      state, scope: c.query.get('scope'), pinnedFirst: state !== TRASHED,
      limit, offset, source,
      owner: c.query.get('owner') || undefined,
      team: c.query.get('team') || undefined,
      category: c.query.get('category') || undefined,
      conceptType: c.query.get('concept_type') || undefined,
      folder: c.query.get('folder') ?? undefined,
      recursive: c.query.get('recursive') !== '0',
      sort: c.query.get('sort') || undefined,
    })));
  },
  recent(c) {
    const viewer = c.viewerId(), limit = Math.min(Math.max(c.int('limit') ?? RECENT_SHOWN, 1), RECENT_KEPT);
    // Signed in, what this browser opened joins the person's own history, the same on every device.
    if (viewer != null) c.store.noteViewed(viewer, c.recentViews());
    c.json(200, {
      viewed: viewer != null ? c.store.recentlyViewed(viewer, limit) : c.store.pagesViewed(null, c.recentViews()).slice(0, limit),
      added: c.store.recentlyAdded(viewer, { limit }),
      added_by_you: c.store.recentlyAdded(viewer, { mine: true, limit }),
      pinned: c.store.pinsOf(viewer, limit),
    });
  },
  notifications(c) {
    c.json(200, c.store.notifications.list(c.user().id, { limit: c.int('limit') ?? undefined, before: c.int('before'), unread: c.query.get('unread') === '1' }));
  },
  async markNotifications(c) {
    const user = c.user();
    c.json(200, c.store.notifications.mark(user.id, await c.jsonBody()));
  },
  /** Forget what was viewed: the browser's list, and signed in, the account's. */
  clearRecent(c) {
    const viewer = c.viewerId();
    if (viewer != null) c.store.clearViewed(viewer);
    c.send(200, 'application/json', '{"ok":true}\n', { 'Set-Cookie': c.recentCookie([]) });
  },
  async setMade(c, { slug }) {
    const u = c.user();
    const v = c.query.get('v');
    if (v != null && !/^[1-9]\d*$/.test(v)) throw new ApiError(400, 'v must be a version number');
    c.json(200, c.store.setMade(u.id, slug, await c.jsonBody(), v == null ? undefined : Number(v)));
  },
  heart(c, { slug }) { c.json(200, c.store.heart(c.user().id, slug, true)); },
  unheart(c, { slug }) { c.json(200, c.store.heart(c.user().id, slug, false)); },
  hearts(c) { c.json(200, { pages: c.store.heartsOf(c.user().id) }); },
  pinMine(c, { slug }) { c.json(200, c.store.pinFor(c.user().id, slug, true)); },
  unpinMine(c, { slug }) { c.json(200, c.store.pinFor(c.user().id, slug, false)); },
  categories(c) { c.json(200, c.store.categories(c.viewerId(), c.query.get('scope'))); },
  async setCategories(c) {
    const u = c.user({ admin: true });
    c.json(200, { categories: c.store.setSiteCategories(u, (await c.jsonBody()).categories) });
  },
  async setCategory(c, { slug }) {
    const u = c.user();
    const { category } = await c.jsonBody();
    if (typeof category !== 'string') throw new ApiError(400, 'send {"category": "name"}, or "" for none');
    c.json(200, c.store.setCategory(u.id, slug, category));
  },
  assetFile(c, { slug }) {
    const a = c.store.asset(slug);
    // A sandboxed request can present a grant-scoped file URL or an existing
    // share ID. Without an SSO session, only this specific page authorizes it.
    const signedIn = !sso() || !!c.req.headers.authorization || !!c.sessionUser();
    const via = c.query.get('from'), viewer = c.viewerId();
    if (!a || !c.store.canReadAsset(a, viewer, { via, publicPages: signedIn, sso: !!sso() })) throw new ApiError(404, 'no such asset');
    // SVG can carry script: serve it (and everything) sandboxed and unsniffed. Private: who may have it depends on who asks.
    c.send(200, a.mime, Buffer.from(a.data), {
      'Content-Security-Policy': c.csp, 'X-Content-Type-Options': 'nosniff',
      'Cache-Control': via || viewer != null ? 'private, no-store' : 'private, no-cache',
    });
  },
  assets(c) { c.json(200, c.store.listAssets(c.user())); },
  /** Up, and the database answers. Says nothing else, whatever went wrong: anyone may ask. */
  health(c) {
    try {
      c.store.one('SELECT 1 AS ok');
    } catch (e) {
      console.error('health check: the database did not answer:', e.message);
      return c.send(503, 'application/json', `${JSON.stringify({ status: 'unavailable' })}\n`, { 'Cache-Control': 'no-store' });
    }
    c.send(200, 'application/json', `${JSON.stringify({ status: 'ok' })}\n`, { 'Cache-Control': 'no-store' });
  },
  /** Where to install the command line from: this server, if it can offer its package. */
  cliInfo(c) {
    const pkg = cliPackage();
    if (!pkg) return c.json(200, { version: null, tarball: null, install: CLI_FROM_GITHUB });
    const tarball = `${c.origin()}/api/cli/html-server.tgz`;
    c.json(200, { version: pkg.version, tarball, install: `npm install -g ${tarball}` });
  },
  /** The package, by a name that always means this server's version. */
  cliLatest(c) {
    const pkg = cliPackage();
    if (!pkg) throw new ApiError(404, `this server can't offer its command line; install it with: ${CLI_FROM_GITHUB}`);
    c.send(302, 'text/plain; charset=utf-8', '', { Location: `/api/cli/html-server-${pkg.version}.tgz`, 'Cache-Control': 'no-store' });
  },
  cliTarball(c, { version }) {
    const pkg = cliPackage();
    if (!pkg) throw new ApiError(404, `this server can't offer its command line; install it with: ${CLI_FROM_GITHUB}`);
    if (version !== pkg.version) throw new ApiError(404, `this server has version ${pkg.version} only: /api/cli/html-server-${pkg.version}.tgz`);
    const etag = `"${pkg.sha256}"`;
    const headers = { ETag: etag, 'Cache-Control': 'public, max-age=3600', 'Content-Disposition': `attachment; filename="html-server-${pkg.version}.tgz"` };
    if (c.req.headers['if-none-match'] === etag) return c.send(304, 'application/gzip', '', headers);
    c.send(200, 'application/gzip', pkg.data, headers);
  },
  /** The site's icon (public/favicon.svg), at the path every browser asks for, so pages need no <link> for it. */
  favicon(c) { c.send(200, 'image/svg+xml', fileBytes('public/favicon.svg'), { 'Cache-Control': 'public, max-age=86400', 'X-Content-Type-Options': 'nosniff' }); },
  notFound(c) { c.send(404, 'application/json', `${JSON.stringify({ error: 'not found' })}\n`, { 'Cache-Control': 'public, max-age=86400' }); },
  async putAsset(c, { slug }) { const u = c.user(); c.json(200, c.store.putAsset(u.id, slug, await c.body(), c.req.headers['x-upload-plan'])); },
  deleteAsset(c, { slug }) { c.store.deleteAsset(c.user().id, slug); c.json(200, { deleted: slug }); },
  search(c) {
    const { viewer, client, wait } = limitSearches(c);
    if (wait) return;
    const q = (c.query.get('q') || '').trim();
    if (!q) throw new ApiError(400, 'search needs ?q=');
    const filter = (k) => c.query.get(k) || undefined;
    const tag = filter('tag'), offset = c.int('offset') ?? 0;
    const found = c.store.searchPages(viewer, {
      q, kind: filter('kind'), scope: filter('scope'), match: filter('match'), category: tag, conceptType: filter('concept_type'), folder: c.query.get('folder') ?? undefined, owner: filter('owner'), team: filter('team'), sort: filter('sort'),
      snippets: c.query.get('projection') === 'compact' && !c.int('excerpts') ? 0 : undefined,
      limit: Math.min(c.int('limit') ?? 20, SEARCH_LIMIT), offset, excerpts: Math.min(c.int('excerpts') ?? 0, MAX_EXCERPTS),
    });
    const { results, ...rest } = found;
    // The first page of an answer is the search; the next ones are the same search read on.
    if (!offset) countSearches(c.store, (log) => log.note(client, q, !found.total));
    // The ⌘K box asks for the docs' sections too, in the same answer. Once pages have the words
    // as typed, a guess at a typo ("cartography" as "typography") would only be noise beside them.
    const docs = Math.min(c.int('docs') ?? 0, 20);
    if (docs > 0) rest.docs = docsSearch().search(q, { limit: docs, typos: !found.total }).results.map(({ md, partial, ...r }) => r);
    // Readable from sandboxed notes (their origin is opaque), whose ⌘K search calls this.
    // Anonymous there, so only public pages; a token can't ride along cross-origin.
    c.json(200, { query: q, tag: tag ?? null, count: results.length, offset, ...rest, results: c.projectListing(results) },
      viewer == null ? { 'Access-Control-Allow-Origin': '*' } : {});
  },
  tags(c) { c.json(200, c.store.tags(c.viewerId(), [], c.query.get('scope'))); },
  async tagPages(c) {
    const u = c.user();
    const { pages, add = [], remove = [] } = await c.jsonBody();
    const list = (v, name) => {
      if (!Array.isArray(v) || v.some((x) => typeof x !== 'string')) throw new ApiError(400, `${name} must be a list of strings`);
      return v;
    };
    c.json(200, { results: c.store.tagPages(u.id, list(pages ?? [], 'pages'), { add: list(add, 'add'), remove: list(remove, 'remove') }) });
  },
  async pinPages(c) {
    const user = c.user({ admin: true });
    const { pages, pinned } = await c.jsonBody();
    if (!Array.isArray(pages) || !pages.length || pages.length > 100 || pages.some(p => typeof p !== 'string')
      || typeof pinned !== 'boolean') throw new ApiError(400, 'give 1 to 100 page names and a boolean pinned');
    c.json(200, { results: c.store.pinPages(user, pages, pinned) });
  },
  pin(c, { slug }) { c.json(200, c.store.pin(c.user({ admin: true }), slug, true)); },
  unpin(c, { slug }) { c.json(200, c.store.pin(c.user({ admin: true }), slug, false)); },
  async source(c, { slug }) {
    const viewer = c.viewerId();
    const opts = readOptions(await c.jsonBody());
    c.json(200, c.store.readSource(slug, viewer, opts), PRIVATE_JSON);
  },
  async patchPage(c, { slug }) {
    const user = c.user();
    const body = await c.jsonBody();
    const { note = '', dry_run = false } = body;
    if (Object.keys(body).some(k => !['base_version', 'base_check', 'edits', 'note', 'dry_run'].includes(k))) throw new ApiError(400, 'unknown patch fields');
    if (typeof note !== 'string' || note.includes('\0') || typeof dry_run !== 'boolean') throw new ApiError(400, 'invalid note or dry_run');
    const result = c.store.patchPage(user.id, slug, body);
    if (!result.dry_run && c.query.get('digest') === '1') {
      result.sha256 = c.store.readVersion(c.store.exact(slug, user.id), result.latest_version).sourceInfo().sha256;
    }
    c.json(200, result, PRIVATE_JSON);
  },
  describe(c, { slug }) {
    const mode = c.query.get('summary');
    const options = mode === 'version' ? { summary: mode, version: c.int('v') }
      : mode === 'history' ? { summary: mode, limit: c.int('limit'), before: c.int('before') } : { summary: mode === '1' };
    c.json(200, c.store.describe(slug, c.viewerId(), options));
  },
  raw(c, { slug, n }) {
    const version = c.store.versionFor(slug, Number(n), c.viewerId());
    if (!['1', 'true'].includes(c.query.get('download'))) {
      if (c.query.get('format') === 'md') {
        const text = version.markdown(c.origin());
        if (c.query.get('preview') !== '1') return c.send(200, 'text/markdown; charset=utf-8', text);
        const { html, truncated } = textSlice(text);
        return c.send(200, 'text/markdown; charset=utf-8', html, { 'X-Source-Truncated': truncated ? '1' : '0' });
      }
      const etag = '"' + (c.req.headers['if-none-match'] ? version.sourceInfo().sha256 : version.sha256) + '"';
      const tags = c.req.headers['if-none-match']?.split(',') ?? [];
      const unchanged = tags.some(t => t.trim() === '*' || t.trim().replace(/^W\//, '') === etag);
      return c.send(unchanged ? 304 : 200, 'text/plain; charset=utf-8', unchanged ? '' : version.source, { ...PRIVATE_JSON, ETag: etag });
    }
    // Saved under the page's own file name; the plain name for clients that read only that.
    const name = slug.split('/').at(-1);
    c.send(200, 'text/plain; charset=utf-8', version.source, {
      'Content-Disposition': `attachment; filename="${name.replace(/[^\x20-\x7e]|["\\]/g, '_')}"; filename*=UTF-8''${encodeURIComponent(name)}`,
    });
  },
  diff(c, { slug }) {
    const of = c.query.get('of') || 'text';
    const result = c.store.diff(slug, c.viewerId(), c.int('from'), c.int('to'), of, { file: c.query.get('file') });
    const headers = { 'Cache-Control': 'private, no-store' };
    if (of === 'files' || of === 'claims') return c.json(200, result, headers);
    c.send(200, 'text/plain; charset=utf-8', unifiedComparison(result), headers);
  },
  async enableSkill(c, { slug }) {
    c.json(200, c.store.skills.select(c.user().id, slug, await c.jsonBody()), PRIVATE_JSON);
  },
  disableSkill(c, { slug }) {
    c.json(200, c.store.skills.select(c.user().id, slug, { base_version: c.int('base') }, true), PRIVATE_JSON);
  },
  async promoteSkill(c, { slug }) {
    c.json(200, c.store.skills.promote(c.user().id, slug, await c.jsonBody()), PRIVATE_JSON);
  },
  unpromoteSkill(c, { slug }) {
    c.json(200, c.store.skills.promote(c.user().id, slug, { base_version: c.int('base') }, true), PRIVATE_JSON);
  },
  skills(c) { c.json(200, c.store.skills.list(c.user().id), PRIVATE_JSON); },
  async recordSkillRun(c) {
    const run = c.store.skills.record(c.user().id, await c.jsonBody());
    c.json(run.reused ? 200 : 201, run, PRIVATE_JSON);
  },
  skill(c, { handle }) { c.json(200, c.store.skills.get(c.user().id, handle), PRIVATE_JSON); },
  skillSource(c, { handle }) { c.json(200, c.store.skills.get(c.user().id, handle, true), PRIVATE_JSON); },
  runs(c, { slug }) {
    c.json(200, c.store.runs.list(slug, c.viewerId(), c.int('version'), c.int('limit') ?? undefined, c.int('offset') ?? undefined), PRIVATE_JSON);
  },
  async addRun(c, { slug }) { c.json(201, c.store.runs.add(c.user().id, slug, await c.jsonBody()), PRIVATE_JSON); },
  run(c, { rid }) { c.json(200, c.store.runs.get(rid, c.viewerId()), PRIVATE_JSON); },
  runFile(c, { rid, slot }) {
    const { data, name } = c.store.runs.file(rid, Number(slot ?? 0), c.viewerId());
    const filename = encodeURIComponent(name).replace(/['()*]/g, (x) => '%' + x.charCodeAt(0).toString(16));
    c.send(200, 'application/octet-stream', Buffer.from(data), {
      ...PRIVATE_JSON, 'Content-Disposition': `attachment; filename*=UTF-8''${filename}`,
      'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'Content-Security-Policy': "sandbox; default-src 'none'",
    });
  },
  async shareRun(c, { rid }) { c.json(200, c.store.runs.setVisibility(rid, c.user().id, await c.jsonBody()), PRIVATE_JSON); },
  deleteRun(c, { rid }) {
    c.store.runs.remove(rid, c.user().id);
    c.json(200, { deleted: rid }, PRIVATE_JSON);
  },
  comments(c, { slug }) { c.json(200, c.store.comments(slug, c.viewerId(), c.int('version'), c.int('thread_id'))); },

  // --- users ---
  me(c) {
    const u = c.user({ claims: true });
    c.json(200, { name: u.name, is_admin: !!u.is_admin, ...(u.claims_only ? { claims_only: true } : {}) });
  },
  listUsers(c) { c.user({ admin: true }); c.json(200, c.store.listUsers()); },
  async createUser(c) {
    c.user({ admin: true });
    const data = await c.jsonBody();
    const name = c.store.normalizeUsername(data.name);
    const token = c.store.createUser(name, !!data.admin, { claimsOnly: !!data.claims_only });
    c.json(201, { name, token, note: 'shown once; store it' });
  },
  // --- teams ---
  listTeams(c) { c.json(200, c.store.listTeams(c.user())); },
  team(c, { team }) { c.json(200, c.store.team(c.user(), team)); },
  async createTeam(c) {
    const u = c.user(); // who may is the deployment's setting (Store.createTeam)
    const data = await c.jsonBody();
    const lists = [[data.members, 'member'], [data.maintainers, 'maintainer']];
    for (const [list] of lists) if (list != null && (!Array.isArray(list) || list.some((n) => typeof n !== 'string'))) throw new ApiError(400, 'members and maintainers are lists of user names');
    const t = c.store.tx(() => {
      const made = c.store.createTeam(u, data.name);
      // Whoever made it is its maintainer already: naming themself among the members doesn't change that.
      const self = (name) => made.role === 'maintainer' && name.trim().toLowerCase() === u.name;
      for (const [list, role] of lists) for (const name of list ?? []) if (!self(name)) c.store.addTeamMember(u, made.name, name, role);
      return c.store.team(u, made.name);
    });
    c.json(201, t);
  },
  deleteTeam(c, { team }) { c.json(200, c.store.deleteTeam(c.user(), team)); },
  setTeamMember(c, { team, name }) { c.json(200, c.store.setTeamMember(c.user(), team, name, c.query.get('role') || 'member')); },
  removeTeamMember(c, { team, name }) { c.json(200, c.store.removeTeamMember(c.user(), team, name)); },
  rotateOwnToken(c) {
    const u = c.user({ claims: true }); // a claims-only token can replace itself, e.g. if CI's secret leaked
    c.json(200, { name: u.name, token: c.store.resetToken(u.name), note: 'shown once; the old token no longer works' });
  },
  resetToken(c, { name }) {
    c.user({ admin: true });
    c.json(200, { name, token: c.store.resetToken(name), note: 'shown once; the old token no longer works' });
  },
  claimLink(c, { name }) {
    const u = c.user({ claims: true });
    if (!u.is_admin && !u.claims_only) throw new ApiError(403, 'admin or claims-only token only');
    if (githubSignIn()) { // the link is for a GitHub account; whose account here is settled at sign-in
      const { github_login, code, expires_at } = c.store.claimLink(name, { limited: !u.is_admin, github: true });
      const path = `/api/claim/${code}`;
      return c.json(201, { github_login, sign_in: 'github', claim_path: path, claim_url: c.origin() + path, expires_at });
    }
    const { name: user, code, expires_at, created } = c.store.claimLink(name, { limited: !u.is_admin });
    const path = `/api/claim/${code}`;
    c.json(201, { name: user, created, claim_path: path, claim_url: c.origin() + path, expires_at });
  },
  // The link's pages: never cached, and sent nowhere as a Referer, since the code is in the address.
  claimPage(c, { code }) {
    const claim = c.store.claimFor(code);
    c.send(claim ? 200 : 410, 'text/html; charset=utf-8', claimPage(claim), CLAIM_HEADERS);
  },
  claim(c, { code }) {
    const gh = githubSignIn();
    if (c.store.claimFor(code)?.github_login && gh) { // sign in to GitHub first, from this browser
      const { state, login } = c.store.startGitHubClaim(code);
      const q = new URLSearchParams({ client_id: gh.clientId, redirect_uri: githubCallback(c, gh), scope: 'user:email', state, login, allow_signup: 'false' });
      return c.send(303, 'text/plain; charset=utf-8', '', { ...CLAIM_HEADERS, Location: `${gh.web}/login/oauth/authorize?${q}`,
        'Set-Cookie': `${CLAIM_COOKIE}=${state}; Path=/api/claim; Max-Age=${15 * 60}; HttpOnly; SameSite=Lax${c.origin().startsWith('https:') ? '; Secure' : ''}` });
    }
    let shown;
    try { shown = c.store.claimToken(code); } catch (e) {
      if (e.status !== 410) throw e;
      return c.send(410, 'text/html; charset=utf-8', claimPage(null), CLAIM_HEADERS);
    }
    c.send(200, 'text/html; charset=utf-8', c.claimed(shown), CLAIM_HEADERS);
  },
  // --- single sign-on ---
  async oidcLogin(c) {
    if (!sso()) throw new ApiError(404, "single sign-on isn't set up on this server");
    c.signInStage = 'authorization_request';
    const { url, cookie } = await startLogin(c.origin(), c.query.get('next'), c.req.headers.cookie);
    c.send(302, 'text/plain; charset=utf-8', '', { Location: url, 'Set-Cookie': cookie, 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' });
  },
  async oidcCallback(c) {
    const s = sso();
    if (!s) throw new ApiError(404, "single sign-on isn't set up on this server");
    const secure = c.origin().startsWith('https:');
    const clear = clearLoginCookie(secure, c.query.get('state'));
    const headers = { 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'Set-Cookie': clear };
    const problem = (status, title, text, error) => {
      c.requestId = logSignInFailure(c.signInStage, status, error);
      c.send(status, 'text/html; charset=utf-8', claimProblemPage(title, text), headers);
    };
    c.signInStage = 'authorization_response';
    const refusal = c.query.get('error');
    if (refusal) return problem(403, "Signing in didn't finish", `The sign-in service said: ${c.query.get('error_description') || refusal}.`, refusal);
    c.signInStage = 'grant';
    let who;
    try { who = await finishLogin(c.origin(), c.url, c.req.headers.cookie); } catch (e) {
      if (e.status === 400) return problem(400, "This sign-in didn't start in this browser", 'Open the page you wanted again, and sign in from there.', e);
      return problem(502, "Couldn't finish signing in", 'Try again. If it keeps happening, tell an admin.', e);
    }
    c.signInStage = 'account';
    let u;
    try { u = c.store.ssoSignIn(who); } catch (e) {
      if ([400, 403, 409].includes(e.status)) return problem(e.status, "You can't sign in yet", `${e.message}.`, e);
      throw e;
    }
    c.signInStage = 'session';
    const id = c.store.createSession(u.id, s.sessionHours);
    c.send(302, 'text/plain; charset=utf-8', '', { ...headers, Location: asciiLocation(who.next), 'Set-Cookie': [sessionCookie(id, s.sessionHours, secure), clear] });
  },
  async oidcLogout(c) {
    const secure = c.origin().startsWith('https:');
    c.store.endSession((c.req.headers.cookie || '').match(new RegExp(`(?:^|;\\s*)${SESSION_COOKIE}=([\\w-]+)`))?.[1]);
    c.send(303, 'text/plain; charset=utf-8', '', { Location: sso() ? await logoutUrl(c.origin()) : '/', 'Set-Cookie': clearSessionCookie(secure), 'Cache-Control': 'no-store' });
  },
  recentPage(c) { c.html(recentPage()); },
  trashPage(c) { c.html(trashPage()); },
  account(c) {
    const s = sso();
    if (!s) return c.html(accountPage({ sso: null }));
    const u = c.user();
    c.html(accountPage({ user: u, sso: s, server: c.origin(), cli: !!cliPackage(), users: u.is_admin ? c.store.listUsers() : null,
      teams: c.store.listTeams(u), teamCreation: c.store.teamCreation, trackPeople: c.store.trackPeople, trackSearches: c.store.trackSearches }));
  },

  /** Back from GitHub: who signed in, checked against the link, then the token, once. */
  async claimCallback(c) {
    const headers = { ...CLAIM_HEADERS, 'Set-Cookie': `${CLAIM_COOKIE}=; Path=/api/claim; Max-Age=0; HttpOnly; SameSite=Lax` };
    const problem = (status, title, text) => c.send(status, 'text/html; charset=utf-8', claimProblemPage(title, text), headers);
    const gh = githubSignIn();
    if (!gh) return problem(404, "GitHub sign-in isn't set up here", 'Ask an admin for a new claim link.');
    if (c.query.get('error')) return problem(403, 'GitHub sign-in was cancelled', 'Open your claim link again to try again.');
    const state = c.query.get('state') || '', code = c.query.get('code') || '';
    const started = (c.req.headers.cookie || '').match(new RegExp(`(?:^|;\\s*)${CLAIM_COOKIE}=([\\w-]+)`))?.[1];
    if (!state || !code || started !== state) {
      return problem(400, "This sign-in didn't start in this browser", 'Open your claim link again in the browser you want to use, and press Continue with GitHub.');
    }
    let who;
    try { who = await githubUser(gh, code, githubCallback(c, gh)); } catch (e) {
      console.error('GitHub sign-in:', e.message);
      return problem(502, "Couldn't check who you are with GitHub", 'Open your claim link again to try again. If it keeps happening, tell an admin.');
    }
    let shown;
    try { shown = c.store.finishGitHubClaim(state, who); } catch (e) {
      if (e.status === 410) return c.send(410, 'text/html; charset=utf-8', claimPage(null), headers);
      if ([400, 403, 409, 502].includes(e.status)) {
        return problem(e.status, e.message.startsWith('this link is for') ? "This link isn't for you" : "Your token can't be made", `${e.message}.`);
      }
      throw e;
    }
    c.send(200, 'text/html; charset=utf-8', c.claimed(shown), headers);
  },
  deleteUser(c, { name }) {
    if (name.toLowerCase() === c.user({ admin: true }).name) throw new ApiError(400, 'refusing to delete yourself');
    c.store.deleteUser(name);
    c.json(200, { deleted: name });
  },

  // --- writes, owner only ---
  async uploadPlan(c) {
    const user = c.user(), { files } = await c.jsonBody();
    if (!Array.isArray(files) || !files.length || files.length > 100) throw new ApiError(400, 'supply 1 to 100 files');
    const options = { ...c.uploadAccess(), base: c.uploadBase() };
    c.json(200, { results: files.map((file) => {
      try { return c.store.planUpload(user.id, file ?? {}, options); }
      catch (e) {
        if (!e.status) throw e;
        return { status: e.status, error: e.message };
      }
    }) });
  },
  // A separate route ensures an older server cannot mistake metadata for a page
  // or ignore it. Only the short first line is JSON, so raw uploads stay byte-exact.
  async publish(c, params) {
    c.user();
    const input = await c.body(MAX_PUBLISH_LINE_BYTES + 1);
    const at = input.indexOf(10);
    if (at < 0 || at > MAX_PUBLISH_LINE_BYTES) throw new ApiError(400, 'start with a JSON metadata line of up to 64 KB');
    const { kind, made, category } = await c.jsonBody(input.subarray(0, at));
    const bytes = input.subarray(at + 1);
    if (bytes.length > MAX_BODY_BYTES) throw new ApiError(413, 'upload exceeds the server size limit');
    const meta = { made, category, create: c.req.method === 'POST' };
    if (kind === 'content') return handlers.putContent(c, params, bytes, meta);
    if (kind !== 'page' && kind !== 'bundle') throw new ApiError(400, 'kind must be page, bundle or content');
    return handlers.put(c, params, kind === 'bundle', bytes, meta);
  },
  putBundle(c, params) { return handlers.put(c, params, true); },
  readBundle(c, { slug }) {
    const viewer = c.viewerId(), options = { version: c.int('v'), offset: c.int('offset') ?? 0, limit: c.int('limit') ?? undefined };
    if (c.query.has('path')) {
      return c.json(200, c.store.readBundleFile(slug, viewer, { ...options, path: c.query.get('path'), encoding: c.query.get('encoding') ?? undefined }));
    }
    c.json(200, c.store.listBundleFiles(slug, viewer, { ...options, prefix: c.query.get('prefix') ?? '' }));
  },
  async patchBundle(c, { slug }) {
    const u = c.user();
    const body = await c.jsonBody();
    const { base_version: base, base_check: check, changes, note = '', dry_run: dryRun = false, made, category } = body;
    const unknown = Object.keys(body).filter((k) => !['base_version', 'base_check', 'changes', 'note', 'dry_run', 'made', 'category'].includes(k));
    if (unknown.length) throw new ApiError(400, `unknown bundle fields: ${unknown.join(', ')}`);
    if (!Number.isSafeInteger(base) || base < 1) throw new ApiError(400, 'give the positive base_version from list_bundle_files');
    if (check !== undefined && (typeof check !== 'string' || !check)) throw new ApiError(400, 'base_check must be the value returned by the bundle manifest');
    if (typeof note !== 'string' || note.includes('\0') || Buffer.byteLength(note) > MAX_BUNDLE_NOTE_BYTES) {
      throw new ApiError(400, `note must be text up to ${MAX_BUNDLE_NOTE_BYTES} UTF-8 bytes`);
    }
    if (typeof dryRun !== 'boolean') throw new ApiError(400, 'dry_run must be a boolean');
    c.json(200, c.store.patchBundle(u.id, slug, { base, check, changes, dryRun, note, made, category }));
  },
  async put(c, { slug }, folder = false, bytes, metadata) {
    const u = c.user();
    bytes ??= await c.body();
    if (folder && !/\.html?$/i.test(slug)) throw new ApiError(400, 'give the folder an HTML page name ending in .html');
    const bundle = folder ? decodeBundle(bytes) : null;
    const doc = bundle ? bundle.get('index.html') : bytes;
    if (!doc.length) throw new ApiError(400, 'empty body; send HTML with -T file.html or --data-binary @file.html');
    const h = c.req.headers;
    const options = {
      bundle,
      kind: c.query.get('kind') ?? h['x-kind'],
      uploadCheck: h['x-upload-plan'],
      sourceCheck: c.query.get('base_check'),
      ...metadata,
      title: c.query.get('title') || h['x-title'],
      note: c.query.get('note') || h['x-note'] || '',
      ...c.uploadAccess(),
      base: c.uploadBase(),
    };
    const sync = {
      source: c.query.get('source') ?? undefined, // the folder --prune may touch
      currentBase: c.query.has('source') ? c.query.get('sync_base') === 'current' : undefined,
      nameKey: c.query.get('name') ?? undefined, // bare filename for [[wikilinks]]
      path: c.query.get('path') ?? undefined,
      renameFrom: c.query.get('rename_from') ?? undefined,
      okf: c.query.has('okf') ? c.query.get('okf') === '1' : undefined,
    };
    const res = Object.values(sync).some((value) => value !== undefined)
      ? c.store.syncVersion(u.id, slug, doc, sync, options)
      : c.store.putVersion(u.id, slug, doc, options);
    const result = c.query.get('projection') === 'publish'
      ? c.store.publishReceipt(res.slug, u.id, c.query.get('digest') === '1') : c.pageDetails(res.slug, u.id);
    c.json(res.latest_version === 1 ? 201 : 200, result);
  },
  putNoName() {
    // curl -T only appends the file name when the URL ends in "/", so a query
    // string there (?note=...) silently drops it. Say so.
    throw new ApiError(400, "no file name in the URL; with curl -T end the URL in '/' and pass"
      + ' options as headers (X-Note, X-Title, X-Visibility)');
  },
  // A browser that isn't signed in keeps an id of its own, for its 'mine' values (public/data-bridge.js).
  data(c, { slug }) {
    const scope = c.query.get('scope') || 'shared';
    const snapshot = scope === 'shared' && c.query.get('snapshot') === '1';
    const rows = c.store.pageData(slug, c.viewerId(), scope, { key: c.query.get('key') ?? undefined, anon: c.req.headers['x-reader'], snapshot });
    c.json(200, snapshot ? { scope, ...rows } : { scope, items: rows });
  },
  async setData(c, { slug }) {
    const viewer = c.viewerId();
    const { scope = 'shared', key, value, if_rev: ifRev, items, initialize } = await c.jsonBody();
    if (items !== undefined || initialize !== undefined) return c.json(200, { scope, items: c.store.setPageDataBatch(slug, viewer, scope, items, { anon: c.req.headers['x-reader'], initialize }) });
    c.json(200, c.store.setPageData(slug, viewer, scope, key, value, { anon: c.req.headers['x-reader'], ifRev }));
  },
  roomTicket(c, { slug }) {
    c.json(200, roomHub(c.store).ticket(slug, c.viewerId(), c.req.headers['x-reader'] ?? undefined));
  },
  deleteData(c, { slug }) {
    const scope = c.query.get('scope') || 'shared';
    c.json(200, { scope, deleted: c.store.deletePageData(slug, c.viewerId(), scope, c.query.get('key') ?? undefined, { anon: c.req.headers['x-reader'] }) });
  },
  types(c) {
    const viewer = c.viewerId();
    const own = c.store.typePages(viewer).flatMap((a) => {
      const d = typeDefinition(c.store.readVersion(a).source);
      return d ? [typeSummary(a, a.latest_version, d)] : [];
    });
    c.json(200, [...types().map((t) => ({ ...typeInfo(t), builtin: true })), ...own]);
  },
  type(c, { slug }) {
    const { template, category, pin, ...info } = resolveType(c, slug, c.viewerId(), { version: c.int('v') ?? undefined });
    c.json(200, c.query.get('template') ? { ...info, template } : info);
  },
  async putType(c, { slug }) {
    const u = c.user();
    const body = await c.jsonBody();
    if (!/\.html?$/i.test(slug)) throw new ApiError(400, 'a page type is an HTML page: give it a name ending in .html');
    let a = null;
    try { a = c.store.exact(slug, u.id); } catch (e) { if (e.status !== 404) throw e; }
    // A page that isn't a type page is someone's work: a type isn't published over it.
    if (a && !typeDefinition(c.store.readVersion(a).source)) throw new ApiError(409, `'${slug}' is a page already, not a page type; pick another name`);
    const res = c.store.putVersion(u.id, slug, buildTypePage(body), {
      note: c.query.get('note') || c.req.headers['x-note'] || '',
      ...c.uploadAccess(),
      base: c.int('base'),
    });
    c.json(res.latest_version === 1 ? 201 : 200, { ...c.pageDetails(res.slug, u.id), type: res.slug, type_version: res.latest_version });
  },
  async content(c, { slug }) {
    const a = c.store.readable(slug, c.viewerId());
    const version = c.store.readVersion(a, c.int('v'));
    const { n, source } = version;
    const typed = typedContent(source);
    if (!typed) throw new ApiError(404, `'${a.slug}' was not made from a page type; its source is at /api/artifacts/<name>/versions/${n}`);
    const info = { name: a.slug, version: n, latest_version: a.latest_version, type: typed.type, type_version: typed.type_version };
    if (c.query.get('summary') === '1') return c.json(200, info);
    const format = c.query.get('format') || 'json';
    const download = (ext, mime, data) => {
      const name = `${a.slug.split('/').at(-1).replace(/\.html?$/i, '')}.${ext}`;
      return c.send(200, mime, data, {
        'Content-Disposition': `attachment; filename="${name.replace(/[^\x20-\x7e]|["\\]/g, '_')}"; filename*=UTF-8''${encodeURIComponent(name)}`,
        'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'private, no-store',
      });
    };
    const file = typeFiles.find((f) => f.format === format);
    if (file) {
      if (builtIn(typed.type).file !== file) throw new ApiError(400, `${file.only}; '${a.slug}' is a ${typed.type} page`);
      const viewer = c.viewerId(), signedIn = !sso() || !!c.req.headers.authorization || !!c.sessionUser();
      // Only the images this reader could open themselves.
      const asset = (name) => {
        const image = c.store.asset(name);
        return image && c.store.canReadAsset(image, viewer, { publicPages: signedIn, sso: !!sso() }) ? Buffer.from(image.data) : null;
      };
      return download(format, file.mime, Buffer.from(await file.make(typed.content, { asset })));
    }
    if (format !== 'json') throw new ApiError(400, `format must be json, ${typeFiles.map((f) => f.format).sort().join(' or ')}`);
    const files = version.supportingPaths();
    c.json(200, { ...info, content: typed.content, ...(files.length ? { files } : {}) });
  },
  async putContent(c, { slug }, bytes, metadata) {
    const u = c.user();
    const body = await c.jsonBody(bytes);
    if (!/\.html?$/i.test(slug)) throw new ApiError(400, 'a page made from a type is an HTML page: give it a name ending in .html');
    if (body.type_version != null && body.type_version !== 'latest') throw new ApiError(400, 'type_version can only be "latest": move the page to the newest version of its type');
    let a = null;
    try { a = c.store.exact(slug, u.id); } catch (e) { if (e.status !== 404) throw e; }
    let type;
    if (a) {
      // New content for a page keeps its type: the old versions were written for it.
      const { source, typePin } = c.store.readVersion(a);
      const now = typedContent(source);
      if (!now) throw new ApiError(409, `'${slug}' was not made from a page type; upload its HTML instead`);
      if (body.type != null && body.type !== now.type) throw new ApiError(409, `'${slug}' is a ${now.type} page; make a new page for another type`);
      // And the version of a type page it was made with, until asked to move: someone else's
      // change to a template shouldn't redraw this page, or refuse its content, unasked.
      const upgrade = body.type_version === 'latest';
      type = resolveType(c, now.type, u.id, { pin: typePin, upgrade, version: upgrade ? undefined : now.type_version });
    } else if (typeof body.type !== 'string') throw new ApiError(400, `say which type the new page is: {"type": "${types()[0]?.name}", "content": {...}} (GET /api/types lists them)`);
    else type = resolveType(c, body.type, u.id);
    const doc = renderTemplate(type, body.content);
    const res = c.store.putTypedVersion(u.id, slug, { doc, typePin: type.pin }, {
      ...metadata,
      bundle: typedFiles(body.files, doc),
      create: c.req.method === 'POST',
      note: c.query.get('note') || c.req.headers['x-note'] || '',
      ...c.uploadAccess(),
      base: c.int('base'),
    });
    c.json(res.latest_version === 1 ? 201 : 200, { ...c.pageDetails(res.slug, u.id), type: type.name, type_version: type.version });
  },
  async duplicate(c, { slug }) {
    const u = c.user();
    const { to } = await c.jsonBody();
    if (typeof to !== 'string' || !to.trim()) throw new ApiError(400, 'say what to call the copy: {"to": "my-copy.html"}');
    const copy = c.store.duplicate(u.id, slug, to.trim());
    c.json(201, c.pageDetails(copy.slug, u.id));
  },
  restoreVersion(c, { slug, n }) {
    const u = c.user();
    const restored = c.store.restoreVersion(u.id, slug, Number(n));
    c.json(200, c.pageDetails(restored.slug, u.id));
  },
  visibility(c, { slug }) { c.json(200, c.store.setVisibility(c.user().id, slug, c.query.get('to') || '', c.query.get('team') ?? undefined)); },
  pageTeam(c, { slug }) {
    if (!c.query.has('to')) throw new ApiError(400, 'say which team: ?to=NAME, or ?to= for none');
    c.json(200, c.store.setTeam(c.user().id, slug, c.query.get('to')));
  },
  rotateShare(c, { slug }) { c.json(200, c.store.rotateShare(c.user().id, slug)); },
  restore(c, { slug }) { c.json(200, c.store.apply(c.user().id, slug, 'restore', c.query.get('trashed_at'))); },
  delete(c, { slug }) {
    const purge = ['1', 'true'].includes(c.query.get('purge'));
    c.json(200, c.store.apply(c.user().id, slug, purge ? 'purge' : 'trash'));
  },
  cells(c, { slug }) { c.json(200, sheets(c).read(slug, c.viewerId(), { sheet: c.query.get('sheet') ?? undefined, range: c.query.get('range') ?? undefined }), PRIVATE_JSON); },
  async changeCells(c, { slug }) { const u = c.user(); c.json(200, sheets(c).write(slug, u.id, await c.jsonBody())); },
  suggestions(c, { slug }) { c.json(200, documents(c).list(slug, c.user().id), PRIVATE_JSON); },
  async suggest(c, { slug }) { const u = c.user(); c.json(201, documents(c).suggest(slug, u.id, (await c.jsonBody()).edits)); },
  async decideSuggestions(c, { slug }) {
    const u = c.user(), { ids, decision } = await c.jsonBody();
    c.json(200, documents(c).decide(slug, u.id, ids, decision));
  },
  async addComment(c, { slug }) {
    const u = c.user();
    const data = await c.jsonBody();
    for (const k of ['version', 'parent']) {
      if (data[k] != null && !Number.isInteger(data[k])) throw new ApiError(400, 'version and parent must be numbers');
    }
    const comment = c.store.addComment(u.id, slug, data.body, data.version, data.parent, data.anchor ?? data.quote, data.claim);
    c.json(201, c.query.get('projection') === 'receipt' ? { id: comment.id, version: comment.version } : comment);
  },
  openComments(c) {
    const u = c.user();
    const state = c.query.get('state') || 'open';
    if (state !== 'open') throw new ApiError(400, 'state must be open: resolved comments are listed with their page (/api/artifacts/<name>/comments)');
    const comments = c.store.openComments(u.id, { slug: c.query.get('page') || undefined, since: c.since() });
    c.json(200, { count: comments.length, comments });
  },
  openFeedback(c, { slug }) {
    c.json(200, c.store.openFeedback(slug, c.viewerId(), {
      threadId: c.int('thread_id'), compact: c.query.get('compact') === 'true',
      version: c.int('version'), since: c.since(), cursor: c.query.get('cursor'), limit: c.int('limit') ?? undefined,
    }));
  },
  resolveComment(c, { cid }) {
    const undo = ['1', 'true'].includes(c.query.get('undo'));
    c.json(200, c.store.resolveComment(c.user().id, Number(cid), !undo));
  },
  deleteComment(c, { cid }) { c.json(200, c.store.deleteComment(c.user().id, Number(cid))); },
  views(c, { slug }) { c.json(200, c.store.views(c.user().id, slug)); },
  activity(c, { slug }) { c.json(200, c.store.activity(c.viewerId(), slug), PRIVATE_JSON); },
};

/**
 * `sandboxAllow`: extra sandbox permissions for this server's rendered pages, on top of
 * the default (see renderCsp in config.js). Checked here, so a typo fails at startup.
 */
export function makeServer(store, { sandboxAllow = [], accessLog } = {}) {
  const csp = renderCsp(sandboxAllow);
  const server = createServer((req, res) => {
    handleRequest(store, req, res, { csp, accessLog }).catch((e) => {
      console.error(e);
      if (!res.headersSent) res.writeHead(500, { 'Content-Type': 'application/json', 'X-Content-Type-Options': 'nosniff' }).end('{"error":"internal error"}');
      else res.destroy();
    });
  });
  attachRooms(server, store, { allowedOrigins: () => [publicOrigin()] }); // live rooms: WebSocket upgrades (src/rooms.js)
  return server;
}

/**
 * One request, Node-style (`req`: method, url, headers, socket.remoteAddress, and the
 * body as an async iterable; `res`: writeHead, end, headersSent). makeServer wires it to
 * node:http; other runtimes adapt their own requests to it (cloudflare/worker.js).
 * `csp`: the policy rendered pages are sent with (default: RENDER_CSP).
 */
export async function handleRequest(store, req, res, { csp = RENDER_CSP, accessLog = (line) => console.info(line) } = {}) {
  const started = Date.now();
  {
    let url;
    try { url = new URL(req.url, 'http://localhost'); } catch {
      res.writeHead(400, { 'Content-Type': 'application/json', 'X-Content-Type-Options': 'nosniff' });
      res.end(req.method === 'HEAD' ? undefined : '{"error":"bad URL"}');
      return;
    }
    const c = new Ctx(store, req, res, url, csp);
    c.head = req.method === 'HEAD';
    webhooksFor(store).seen = c.requestOrigin(); // where the site is, for the links webhooks carry (unless a public address is set)
    try {
      let path = url.pathname;
      try { path = decodeURIComponent(path); } catch { throw new ApiError(400, 'bad URL encoding'); }
      for (const r of ROUTES) {
        // HEAD is answered like GET (link checkers, uptime monitors, curl -I), without the body.
        const m = r.method === (c.head ? 'GET' : req.method) && r.re.exec(path);
        if (m) {
          c.route = r;
          // With SSO, a request needs a sign-in: a token that works (checked here, so a made-up
          // header gets nowhere) or the browser's session. A file by a page's link (?from=) is
          // checked by assetFile: only against that page's share link, never as "public".
          if (sso() && !OPEN_WITH_SSO.has(r.handler) && !(r.handler === 'assetFile' && c.query.get('from'))) {
            if (c.req.headers.authorization) c.user({ claims: CLAIMS_OK.has(r.handler) });
            else if (!c.sessionUser()) return signInFirst(c, c.url.pathname);
          }
          return await handlers[r.handler](c, m.groups || {});
        }
      }
      throw new ApiError(404, 'no route');
    } catch (e) {
      // The OIDC library and the account store can attach sensitive data to errors.
      if (c.signInStage) c.requestId = logSignInFailure(c.signInStage, e.status || 500, e);
      else if (!e.status) console.error(e);
      if (!res.headersSent) c.json(e.status || 500, { error: e.status ? e.message : 'internal error', ...(e instanceof ApiError && e.details ? { details: e.details } : {}) });
    } finally {
      if (c.pending) await c.pending;
      // Health checks come every few seconds: neither logged nor counted as API use.
      if (c.route?.handler !== 'health') {
        const line = `${req.method} ${logPath(c, url)} ${c.status ?? 500} ${Date.now() - started}ms`;
        accessLog(c.requestId ? `${line} requestId=${c.requestId}` : line);
      }
      // The site asks for notifications on every page: that isn't someone using the API.
      if (url.pathname.startsWith('/api/') && !['docsSource', 'health', 'notifications'].includes(c.route?.handler)) recordApiCall(store, req, c);
    }
  }
}

/**
 * A request's path as the log shows it. Never a token or a query string, nor anything in the
 * path that works like a password: a claim link's code (a token until it's used) or a share
 * link's id (it opens a private page).
 */
function logPath(c, url) {
  const h = c.route?.handler;
  if (h === 'bundleFile' || url.pathname.startsWith('/_bundle/')) return '/_bundle/…';
  if (h === 'renderShare' || url.pathname.startsWith('/v/')) return '/v/…';
  if (h === 'claim' || h === 'claimPage' || (url.pathname.startsWith('/api/claim/') && h !== 'claimCallback')) return '/api/claim/…';
  return url.pathname;
}

/** Counts a search against its caller's limit: a signed-in caller by who they are, anyone else by address. Answers 429 itself, with `wait` set. */
function limitSearches(c) {
  const viewer = c.viewerId();
  const client = viewer == null ? `address ${clientAddress(c.req)}` : `user ${viewer}`;
  const wait = searchLimiter(c.store).take(client, viewer == null ? SEARCH_RATE.anonymous : SEARCH_RATE.signedIn);
  if (wait) {
    c.send(429, 'application/json', `${JSON.stringify({ error: `too many searches: try again in ${wait} second${wait === 1 ? '' : 's'}`, retry_after: wait }, null, 2)}\n`,
      { 'Retry-After': String(wait), 'Access-Control-Allow-Origin': '*', 'Access-Control-Expose-Headers': 'Retry-After', 'Cache-Control': 'no-store' });
  }
  return { viewer, client, wait };
}

// The docs are the same for everyone and for as long as the server runs, but for the address
// in their examples: the search uses the default one. Indexed at the first search.
let docsIndex = null;
const docsSearch = () => docsIndex ??= new DocsSearch([
  { title: 'Docs', url: '/docs', md: docsMarkdown(FALLBACK_URL, ROUTES, { tools: MCP_TOOLS, cliHere: !!cliPackage(), summary: true }) },
  { title: 'Connect your agent', url: '/docs/mcp', md: mcpMarkdown(FALLBACK_URL, { tools: MCP_TOOLS, cliHere: !!cliPackage() }) },
  { title: 'Use the API', url: '/docs/api', md: apiMarkdown(FALLBACK_URL, ROUTES) },
  ...guideSections().flatMap((s) => s.pages),
]);

/** "/api/artifacts/(?<slug>…)" → "/api/artifacts/<slug>": how a route shows in the docs and the usage stats. */
function routeLabel(pattern) {
  return pattern.replace(/\(\?<(\w+)>[^)]*\)/g, '<$1>').replace(/(.)\/\?$/, '$1').replace(/\/\?/g, '/').replace(/\(\?:|\)\?/g, '').replace(/\\/g, '') || '/';
}

/**
 * One API request, for the usage stats: who called (the client's own label, else
 * browser or plain HTTP), the route's pattern rather than the path, the status, the
 * user. Never the query string, the body or the token. A failure here never fails
 * the request.
 */
const CLIENT_LABEL_RE = /^(mcp|cli)\/([a-z0-9_-]{1,40})$/i;
function recordApiCall(store, req, c) {
  try {
    const label = CLIENT_LABEL_RE.exec(req.headers['x-html-server-client'] || '');
    // Browsers send Sec-Fetch-Site on every request; curl, scripts and Node's fetch don't.
    const client = label ? label[1].toLowerCase() : req.headers['sec-fetch-site'] ? 'browser' : 'http';
    store.recordApiCall({ client, name: label ? label[2] : '', method: c.head ? 'HEAD' : req.method,
      route: c.route?.label ?? '(no route)', status: c.status ?? 500, userId: c.actorId ?? null });
  } catch (e) {
    console.error('usage stats: not recorded:', e.message);
  }
}
