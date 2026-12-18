# Performance of large libraries

**Edit and reopen a note with 44 links.** At 10,000 pages, median latency fell from 167.59 to 18.53 ms on SQLite and from 391.11 to 22.57 ms on PostgreSQL. The test includes the write, permission checks, cache invalidation and the next anonymous read through the last response byte.

The comparison ran `f6cb25d` (0.37.1) and `4fda356` locally on December 18, 2026. See the [benchmark guide](../bench/README.md) for fixture construction and [reproduction steps](#reproduce-the-comparison) below. Times are median milliseconds unless marked otherwise. Each arrow runs from baseline to candidate.

## Priorities

The ranking estimates how often readers encounter each path and how much time they save. It has no production traffic weighting. Effort includes tests. Risk reflects the consequences of a regression, including a stale permission decision. All rows use 10,000 pages except the separate local CSV test.

| Interaction | Impact | Effort | Risk | Measurement | Before → after (ms) |
| --- | ---: | ---: | ---: | ---: | ---: |
| 1. Read notes, notebooks and frames | High | Large | High | Browse notes, SQLite | 64.01 → 9.26 |
| 2. Edit and reopen a linked note | High | Large | High | PostgreSQL | 391.11 → 22.57 |
| 3. Open the gallery | High | Medium | Medium | SQLite | 53.39 → 6.10 |
| 4. Explore the full graph | High | Large | Medium | Last transform, Chromium, one run | 176,458 → 7,537 |
| 5. Feature a selection | High | Medium | High | 24 pages, 40 ms per request, Chromium | 1,172.6 → 115 |
| 6. Change the Popular period | High | Small | Low | 4 weeks, Chromium | 276.5 → 32.3 |
| 7. Review a discussion | Medium | Small | Medium | 1,001 comments, Chromium render | 122 → 83 |
| 8. Profile a local CSV | High for wide files | Medium | Medium | 10,000 rows × 128 measures, Chromium | 1,095.70 → 569.60 |
| 9. Read the stats dashboard | Medium | Medium | Medium | SQLite API | 223.41 → 61.90 |
| 10. Browse or sort results | Medium | Medium | High | Signed-in list, SQLite | 10.27 → 1.95 |
| 11. Tag and search | Medium | Medium | High | 40 pages, PostgreSQL | 66.64 → 35.70 |
| 12. Rebuild links at startup | High during upgrades | Medium | High | SQLite, one run | 4,506 → 2,189 |
| 13. Migrate a library | High during imports | Medium | High | SQLite to PostgreSQL, one run | 51,087 → 16,078 |

## Request latency and work

The HTTP suite covers 55 interactions per size and backend, including edits followed by reads, parallel previews, navigation across different pages and repeated visits. Batch times include every request. SQL counts come from a separate checked interaction with the same setup. SQLite and PostgreSQL run on the real database engines.

| SQLite interaction | 100 pages | 1,000 pages | 10,000 pages | 10k p95 | 10k SQL calls |
| --- | ---: | ---: | ---: | ---: | ---: |
| gallery | 2.43 → 1.98 | 5.10 → 2.65 | 53.39 → 6.10 | 55.74 → 7.89 | 7 → 8 |
| cold-gallery | 2.39 → 2.19 | 6.10 → 5.38 | 65.20 → 50.71 | 69.39 → 58.94 | 8 → 10 |
| list | 1.87 → 1.79 | 2.31 → 1.69 | 10.27 → 1.95 | 11.61 → 2.21 | 7 → 7 |
| title | 1.73 → 1.72 | 2.64 → 1.73 | 12.10 → 1.96 | 13.62 → 2.26 | 7 → 7 |
| note | 7.88 → 6.91 | 12.02 → 4.64 | 61.95 → 8.54 | 66.73 → 10.19 | 33 → 20 |
| browse-frame | 2.20 → 2.05 | 7.85 → 4.54 | 55.43 → 5.85 | 59.88 → 6.78 | 83 → 16 |
| browse-notebook | 7.69 → 6.68 | 13.15 → 5.63 | 62.74 → 8.87 | 67.94 → 10.48 | 115 → 21 |
| hub | 12.81 → 8.10 | 16.44 → 5.92 | 66.67 → 9.11 | 71.01 → 12.34 | 362 → 18 |
| cold-hub | 22.72 → 12.12 | 32.86 → 20.68 | 142.45 → 97.54 | 154.98 → 102.47 | 1,079 → 24 |
| previews | 20.97 → 6.97 | 20.78 → 6.97 | 20.77 → 6.70 | 23.38 → 7.71 | 517 → 91 |
| attachments | 7.77 → 3.35 | 8.84 → 3.41 | 9.07 → 3.20 | 12.14 → 3.65 | 79 → 9 |
| edit-open | 42.63 → 17.70 | 55.74 → 15.41 | 167.59 → 18.53 | 181.56 → 22.53 | 1,857 → 65 |
| relink-open | 38.36 → 18.36 | 52.24 → 16.69 | 164.24 → 24.98 | 175.53 → 30.96 | 1,785 → 75 |
| local | 1.04 → 0.84 | 1.88 → 0.96 | 8.22 → 1.11 | 9.70 → 1.65 | 7 → 4 |
| graph | 1.09 → 0.95 | 4.78 → 0.75 | 36.09 → 1.50 | 37.67 → 2.41 | 3 → 3 |
| stats | 2.86 → 2.04 | 17.64 → 7.20 | 223.41 → 61.90 | 230.20 → 63.43 | 19 → 13 |
| popular | 7.96 → 0.84 | 26.71 → 1.97 | 234.08 → 12.39 | 243.47 → 13.12 | 18 → 1 |
| feature-refresh | 53.55 → 3.22 | 59.58 → 4.36 | 74.63 → 6.66 | 80.26 → 7.58 | 711 → 9 |
| metadata | 1 → 0.99 | 1.07 → 0.96 | 3.45 → 0.96 | 4.18 → 1.42 | 17 → 14 |
| tag-repeat | 6.70 → 1.08 | 6.58 → 1.45 | 6.89 → 1.03 | 8.23 → 1.33 | 243 → 4 |
| static | 3.58 → 0.79 | 3.74 → 0.74 | 3.91 → 0.73 | 4.30 → 1.01 | 0 → 0 |
| revalidate | 3.70 → 0.68 | 3.73 → 0.69 | 3.74 → 0.70 | 4.27 → 0.92 | 0 → 0 |

| PostgreSQL interaction | 100 pages | 1,000 pages | 10,000 pages | 10k p95 | 10k SQL calls |
| --- | ---: | ---: | ---: | ---: | ---: |
| gallery | 3.43 → 3.14 | 6.55 → 4.35 | 47.57 → 7.30 | 49.67 → 8.68 | 6 → 5 |
| list | 3.75 → 3.82 | 5.03 → 3.81 | 17.56 → 3.75 | 18.40 → 4.14 | 6 → 6 |
| views | 3.69 → 4 | 5.12 → 4.63 | 18.76 → 15.81 | 19.36 → 16.61 | 3 → 3 |
| title | 3.54 → 3.95 | 5 → 4.50 | 15.36 → 7.11 | 16.60 → 8.06 | 6 → 6 |
| note | 10.28 → 8.66 | 14.13 → 6.49 | 68.65 → 10.08 | 73.53 → 12.82 | 26 → 15 |
| hub | 38.19 → 10.77 | 38.36 → 7.48 | 104.03 → 10.75 | 109.81 → 12.75 | 336 → 13 |
| alias | 53.09 → 20.79 | 67.30 → 15.02 | 290.34 → 35.87 | 318.32 → 40.29 | 4,126 → 122 |
| edit-open | 229.04 → 22.63 | 268.01 → 20.46 | 391.11 → 22.57 | 401.07 → 27.29 | 1,822 → 56 |
| relink-open | 217.01 → 24.14 | 255.35 → 22.16 | 387.87 → 30.62 | 405.37 → 35.30 | 1,751 → 66 |
| attachments | 58.06 → 3.44 | 51.92 → 3.35 | 57.05 → 3.54 | 64.87 → 4.29 | 79 → 9 |
| local | 1.45 → 1 | 2.40 → 1.48 | 12.13 → 1.03 | 14.43 → 1.36 | 6 → 3 |
| stats | 5.85 → 4.14 | 18.18 → 13.77 | 142.32 → 83.35 | 147.85 → 84.56 | 19 → 12 |
| feature-refresh | 110.69 → 4.26 | 102.96 → 4.64 | 108.32 → 6.15 | 112 → 7.68 | 711 → 11 |
| tag-search | 66.80 → 22.44 | 63.84 → 24.82 | 66.64 → 35.70 | 71.09 → 57.76 | 333 → 21 |
| metadata | 3.05 → 2.37 | 2.62 → 3.15 | 5.68 → 2.31 | 6.97 → 2.87 | 16 → 13 |

Changing the Popular period returns 97,611 → 816 compressed bytes. A 40-page Feature followed by a refresh uses 41 → 2 HTTP requests and 711 → 11 PostgreSQL statements. The preview batch still consists of twelve parallel HTTP requests, with 517 → 91 SQLite statements in total. Revalidating nine static files returns 42,356 → 0 body bytes.

### Cloudflare

The first table runs the Durable SQLite adapter on local test storage. The second runs Wrangler 4.147.0 and a local Durable Object under workerd. Authenticated HTTP grows a single Worker library to 10,000 pages with 7,500 public pages and 1,250 invitations. It omits historical traffic, moves, trash and runs. These runs measure local behavior. Edge latency, billing and deployed CPU limits remain unmeasured.

| Durable adapter | 100 pages | 1,000 pages | 10,000 pages | 10k SQL calls |
| --- | ---: | ---: | ---: | ---: |
| edit-open | 59.86 → 16.11 | 72.55 → 12.46 | 202.95 → 16.03 | 2,084 → 61 |
| feature-refresh | 32.44 → 2.20 | 32.32 → 2.34 | 38.80 → 3.88 | 791 → 9 |
| publish | 12.18 → 2.36 | 11.64 → 2.12 | 12.84 → 2.29 | 850 → 37 |
| relink | 11.64 → 2.86 | 11.78 → 2.64 | 12.66 → 2.89 | 850 → 46 |
| gallery | 2.46 → 2.10 | 5.17 → 3.03 | 44.05 → 5.39 | 6 → 5 |
| local | 0.70 → 0.47 | 1.75 → 0.50 | 9.71 → 0.54 | 7 → 3 |
| stats | 2.78 → 2.20 | 14.64 → 6.61 | 176.32 → 56.02 | 20 → 12 |

| Local workerd | 100 pages | 1,000 pages | 10,000 pages | 10k p95 |
| --- | ---: | ---: | ---: | ---: |
| list | 4.11 → 4.16 | 4.70 → 3.83 | 14.12 → 4.17 | 18.86 → 4.61 |
| review | 3.31 → 3.19 | 4.72 → 4.17 | 16.18 → 11.75 | 16.64 → 12.80 |
| gallery | 5.68 → 5.43 | 9.61 → 6.92 | 54.75 → 20.47 | 56.82 → 21.08 |
| graph | 2.83 → 3.01 | 6.61 → 5.43 | 36.55 → 29.62 | 40.61 → 36.54 |
| local | 3.36 → 3.06 | 4.07 → 2.97 | 5.69 → 3.22 | 6.83 → 8.87 |
| edit-open | 94.47 → 21.98 | 115.27 → 24.31 | 239.59 → 53.53 | 276.16 → 58.95 |
| feature-refresh | 167.60 → 7.78 | 146.52 → 8.79 | 208.28 → 10.13 | 261.38 → 20.17 |

## Browser and network

Fresh Chromium contexts at 1280 × 800 use observable DOM markers and two animation frames. The gallery checks every visible preview. The action test times the click or selector change through the next two frames. It runs both locally and with a fixed 40 ms delay before each action request. This isolates round trips and omits bandwidth, packet loss and geography.

| Chromium measurement unless noted | Before → after |
| --- | ---: |
| Gallery ready (ms) | 365 → 195 |
| Gallery preview requests | 24 → 6 |
| Last visible preview response (ms) | 234 → 155 |
| Note ready (ms) | 288 → 166 |
| Note DOM elements | 35,935 → 20,674 |
| Review ready (ms) | 174 → 140 |
| Identity requests per review | 2 → 1 |
| Feature 24, requests including refresh | 25 → 2 |
| Feature 24, loopback (ms) | 81.8 → 31.8 |
| Feature 24, 40 ms delay (ms) | 1,172.6 → 115 |
| Unfeature 24, 40 ms delay (ms) | 1,189.2 → 115.1 |
| Popular, four weeks, 40 ms delay (ms) | 315.8 → 82.4 |
| CSV open in Node (ms) | 1,088.97 → 651.14 |
| CSV filter in Node (ms) | 498.72 → 227.32 |
| CSV filter in Chromium, including debounce (ms) | 688.70 → 356.10 |

A separate **single** normal-motion run opened the graph overlay with 7,400 visible nodes. Opening took 4,017 → 823 ms and the final observed transform occurred at 176,458 → 7,537 ms. Both runs settled. Long tasks during layout occupied 78,990 → 2,303 ms. Median time from a hover through two frames across 12 events was 330.6 → 66.0 ms. Closing the overlay left 7,400 → 0 graph nodes. Large graphs approximate distant forces, so final coordinates may differ. Tests check membership, edges and navigation independently of coordinates.

The CSV case uses one 10.2 MB local file with 10,000 rows and 128 numeric measures. It is independent of library size. The browser test checks that the file stays local.

## Throughput and memory

Eight clients in a separate process request 488 responses from the same 10,000-page server. They rotate note, list, graph, health, frame, fragment, notebook and CSS requests without think time. The loop is sampled every 2 ms. Resident memory (RSS) and buffers are sampled every 8 ms when the server loop can run. Measurements can miss spikes. PostgreSQL server CPU and memory are outside the Node process.

| Server | Requests/s | p95 ms | p99 ms | Loop p99 ms | CPU ms/request | Peak RSS MiB | Peak buffers MiB |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| SQLite | 33.26 → 310.51 | 293.93 → 53.30 | 478.05 → 59.51 | 243.40 → 14.09 | 35.34 → 13.52 | 345.41 → 356.71 | 20.89 → 71.44 |
| PostgreSQL | 26.74 → 187.28 | 348.17 → 85.02 | 591.50 → 95.28 | 304.61 → 24.81 | 34.74 → 13.66 | 283.07 → 394.15 | 15.55 → 76.57 |

**Memory tradeoff.** Concurrent compression puts more live data in buffers. Peak resident memory can increase even as CPU per request and event-loop delays fall. After collection, the change in JS heap from the warm server was 1.09 → -0.19 MiB on SQLite and 1.22 → 1.29 MiB on PostgreSQL. These short runs measure burst behavior. Check high concurrency against the deployment's memory limit.

With the arrival rate fixed at **20 requests/s**, SQLite served 480 requests with an in-flight cap of 24. The p95 including dispatch delay was 70.31 → 18.19 ms, event-loop p99 was 67.96 → 9.03 ms and peak RSS was 257.41 → 239.13 MiB. This run compares the same offered traffic. The eight-client run above measures throughput with another request sent as soon as one finishes.

A separate SQLite test gives each signed-in account a different private invitation, then opens an HTML frame including its authorized explorer and graph. With 20 readers, additional JS heap after collection was **124.35 → 16.20 MiB**. One reader retains more state to avoid repeat computation. Evicting the least recently used catalogs limits retention as more readers arrive. Reopening an evicted reader's catalog costs another build.

| Readers | 1 | 4 | 8 | 12 | 16 | 20 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Additional JS heap (MiB) | 6.08 → 8.36 | 23.90 → 15.85 | 49.41 → 15.83 | 74.41 → 16.04 | 99.38 → 16.26 | 124.35 → 16.20 |

## Maintenance

The rebuilds run once each in sequence on a freshly seeded fixture. The largest read measures source bodies loaded together. It excludes the SQL engine's working space and derived metadata. The import includes the full content comparison and rolls back on mismatch.

| SQLite pass | Elapsed ms | SQL calls | Largest body read (bytes) |
| --- | ---: | ---: | ---: |
| search | 3,018 → 1,934 | 40,502 → 11,502 | 71,233 → 71,233 |
| links | 4,506 → 2,189 | 563,205 → 13,105 | 71,233 → 71,233 |
| grants | 2,013 → 125 | 1,653 → 1,653 | 102,260 → 102,260 |

The 10,000-page PostgreSQL import used 604,376 → 15,715 SQL calls. Verification alone took 1,331 → 548 ms. Rebuilding the derived indexes also contributes to the end-to-end gain. The cursor still checks every row and the largest fetch was 500 → 500 rows.

## What changed on the request paths

Use `N` for pages, `E` for graph edges, `L` for distinct link spellings, `K` for a selected or visible result set and `B` for a database batch. Batched statements still process each row. Indexed seek costs depend on visibility, selectivity, ties and offset.

- **Library.** [Gallery actions](../public/gallery.js) request a document or fragment. [HTTP handlers](../src/server.js) resolve the reader and call [Store.list](../src/store.js). [ViewerAccess](../src/permissions.js) supplies the SQL predicates **before** sort and limit. SQLite can walk the recent order or a bounded title prefix and finish ties on full title and ID. A matching recent list can visit roughly `O(log N + offset + K)` rows instead of sorting all candidates. Folders retain the full path check. On PostgreSQL, non-indexed sorts select qualifying IDs and counts first, then fetch full records for at most `K` rows. All candidates can still need examination. Needs my review reuses the queue predicate, limits ordinary badges to the returned private pages and looks up one page on a detail read. Counts for a review queue remain live.
- **Edit and reopen.** A PUT checks publication rights, persists an immutable version and maintains the search, link and asset indexes. [Target resolution](../src/link-targets.js) groups spellings for paths, historical addresses, bare names and aliases. One lookup per spelling becomes `O(ceil(L/B))` calls per lookup family, with up to 90 bindings per batch. Ranking still prefers exact spellings and respects database collation. A prose-only edit can retain the navigation snapshot. Changes to links refresh affected sources. Changes to visibility, roles or addresses discard snapshots. A GET passes through [page delivery](../src/page-delivery.js), which resolves readable links, fetches authorized previews in sets and avoids fetching large attachment bodies just to print URLs.
- **Navigation and graph.** Store builds viewer-specific catalogs, capped at 64 readers and 100,000 combined entries with room for one oversized current reader. A reader with no additional pages can share a catalog built with anonymous SQL. The [explorer](../src/pages.js) builds and sorts its markup once per snapshot. Current-page and folder changes use known offsets. Writing the resulting HTML still takes linear output space. Large explorers reuse three icon masks. An [adjacency index](../src/graph.js) costs `O(N + E)` to build, then backlinks cost proportional to incident edges. Small neighborhoods visit nearby edges and sort selected indexes to retain order. Large ones fall back to scanning. Anonymous graph JSON reuses unchanged 128-node chunks and checks all live view counts. SQLite also checks transactions, local changes and other connections. The full graph still takes linear work and wire space.
- **Compression and static files.** Node revalidates public packaged files by revision and weak ETag. The [gzip path](../src/compression.js) sends bodies of at least 64 KiB to zlib workers, with synchronous fallback at 12 jobs or 32 MiB of queued input. Eligible public navigation can reuse up to 6 MiB of exact matching blocks. Full byte equality is required. Signed-in responses and share links stay outside that cache. The Worker handles transport encoding separately. The gallery defers distant public previews until they approach the viewport and retains native no-script rendering.
- **Bulk edits.** The gallery sends `POST /api/pins` in groups of at most 100 names and refreshes the cards. This replaces `K + 1` serial HTTP requests with `ceil(K/100) + 1`. Each request requires an admin and evaluates exact names and the right to feature each page. A private invitation alone never grants that right. Single-page routes remain available. Tagging still checks edit rights per page, skips unchanged writes and applies before/after document frequencies to a warm vocabulary. The [Durable adapter](../cloudflare/sqlite.js) requests generated IDs only at inserts that need them. Ordinary writes no longer issue a second statement to ask for an ID.
- **Stats and comments.** [Popular](../public/stats.js) requests only the selected chart. The server applies the viewer filter and runs one aggregate. The full dashboard still scans activity. Database groups now use local calendar boundaries, including daylight saving changes. A covering index on version metadata avoids loading version bodies. [Review](../public/review.js) and the account menu share a live identity request. [Comments](../public/comments.js) reuse one date formatter per page instead of constructing one per timestamp.
- **Browser graph.** The [overlay](../public/minigraph.js) uses a worker and batches SVG geometry. Above 256 nodes, [a spatial tree](../public/repulsion.js) approximates distant interactions and keeps nearby ones exact. Pairwise repulsion was `O(N²)` per step. The tree usually approaches `O(N log N)` for spread-out data and can still be quadratic for dense collisions. The UI releases the expanded graph when it closes.
- **Local analysis.** [Profiling](../public/profile.js) reuses inferred numeric data, compares rows through a branching index with exact confirmation and shares deviations across the upper triangle of complete numeric fields. Missing values retain pairwise semantics. Correlation still takes `O(rows × columns²)`. The gain comes from avoiding repeated conversions, per-pair mean updates and full-row string keys. The file never goes to the server.
- **Upgrades.** Startup rebuilds seek by the version key pair. They keep the existing 20-row limit and now fetch bodies over 64 KiB individually. Search and link writes are grouped. The grant pass issues the same number of statements but avoids revisiting earlier keys. The [PostgreSQL importer](../src/import-sqlite.js) streams large ordered tables through a transaction-scoped cursor. Repeated OFFSET scans can visit `O(N²/B)` rows. The cursor consumes a single ordered result once, plus any initial sort.

## Checks between changes

The end-to-end deltas above include interactions between changes. These narrower probes are useful for attribution. They used the same machine and disposable fixtures, with different case selections or intermediate builds. Their deltas do not add up to the final result.

| Change under test | Controlled observation | Decision |
| --- | --- | --- |
| Durable insert IDs | At 100 pages, a publish used 850 → 598 SQL calls | Use RETURNING only when needed |
| Tag batching | At 1,000 pages, repeated tags used 243 → 4 SQL calls and 6.96 → 1.39 ms | Skip unchanged pages |
| Graph index and explorer | At 1,000 pages, edit and reopen took 26.25 → 14.50 → 13.42 ms | Reuse only authorized snapshots |
| Public graph encoding | At 1,000 pages, repeated graph reads took 3.01 → 0.98 ms | Tie encoded bytes to the unchanged buffer |
| Distant preview loading | At 1,000 pages, median gallery readiness took 209 → 158 ms | Defer offscreen public cards |
| Review status | At 10,000 pages, two 51-sample SQLite detail probes on the same fixture took 3.96 → 1.29 ms | Check the requested page only |
| PostgreSQL sort | On the same 10,000-page database, views sorting took 17.96 → 13.03 ms and hearts 23.50 → 13.95 ms | Select IDs first. Grouping all visits in advance helped little after vacuum and would read visits on hidden pages |
| Stats | Grouping the most-viewed list by page ID took the SQLite dashboard from 103.32 to 62.01 ms | Keep the narrower grouping |
| Review UI | With 500 threads and replies, rendering took 120 → 80 ms after sharing the formatter. Sharing the identity request cut calls from two to one with a 79 ms render | Keep both changes |
| Long sidebar | On one 10,000-page fixture the note had 35,974 → 20,674 DOM elements and loaded in 201 → 185 ms | Reuse masks and retain keyboard order |

On three copies of an existing 10,000-page SQLite fixture the new recent, title and version indexes added 864 KiB. First open took a median 28.21 ms. The old two-column viewer index remains on existing databases. Fresh databases get the covering partial index. Reopening with the earlier code preserved recent results, a sample search, graph size and version count. The extra indexes remain on rollback and increase write costs. Allow for index creation at deployment.

## Limits and next decisions

A lower median is a directional observation. It does not establish significance. The counts below include small changes in both directions.

| Lower p50 out of 55 | 100 pages | 1,000 pages | 10,000 pages |
| --- | ---: | ---: | ---: |
| SQLite | 42 | 42 | 50 |
| PostgreSQL | 39 | 42 | 52 |
| Durable adapter | 48 | 46 | 54 |

**Regressions and neutral results.** At 10,000 pages the SQLite cold prefix case was 15.03 → 15.79 ms and ordinary search was 3.42 → 3.88 ms. Two 51-sample repeats per revision on copies of the same database put ordinary search between 3.73 and 3.89 ms and the prefix case between 14.67 and 15.88 ms. SQLite tag writes alone were 7.22 → 7.39 ms even though SQL calls fell from 283 to 8. The same action was 52.72 → 16.56 ms on PostgreSQL. Small-library writes can pay more for index maintenance. These results do not establish a search speedup.

A separate 51-sample PostgreSQL check at 1,000 pages repeated the slower reads. Search, inventory, feedback, metadata, runs and prefix search all had lower medians on that repeat. Typo search (4.35 → 4.58 ms) and live search (5.67 → 5.95 ms) remained slightly slower. Local workerd also had a slower p95 for the two-hop graph (6.83 → 8.87 ms at 10,000 pages), despite a faster median. With 11 samples the p95 is the slowest observation.

| Remaining path | Impact | Effort | Risk | Reason to defer |
| --- | --- | --- | --- | --- |
| First visit after invalidation | High for changing libraries | Large | High | A cold linked note still costs 97.54 ms on SQLite. Removing full navigation or fetching it later affects keyboard access, sandboxing and no-script pages. |
| Aggregate reports | Medium | Large | High | Stats still take 83.35 ms on PostgreSQL. Precomputed counts must follow membership, time zones and deletion. |
| PostgreSQL queries | High on remote connections | Large | High | Cold prefix search still takes 59.83 ms locally. The synchronous driver blocks the event loop. Async transactions and cancellation need a separate design. |
| Peak buffers | Medium at saturation | Medium | Medium | The queue caps input. Large concurrent responses can still increase peak RSS and trigger synchronous fallback. |
| Very dense graphs | Medium | Large | Medium | Layout is faster but painting thousands of nodes and picking links still costs time. A different renderer would need keyboard and accessibility parity. |
| Large attachments, uploads and migration | Workload dependent | Large | High | Streaming version and bundle bodies affects size checks, integrity verification and atomic publication. |

Other paths inspected include [folder sync](../src/sync.js) through inventory and batched lookup, [MCP page operations](../src/mcp-pages.js) through projected HTTP responses, [rooms](../src/rooms.js) and the [Worker bridge](../cloudflare/worker.js). A control using 1,000 files and no artificial delay preserved every sync request count on both revisions. A no-op took three calls (18 → 16 ms). Renaming an entire directory took ten calls (119 → 121 ms). Case-only renames still create versions for all 1,000 files and cost 1,006 calls. The base already has digest-based sync and compact MCP reads.

Across 14 MCP workflows with three trials apiece, all HTTP request counts stayed the same and median times moved by less than 1 ms each. Live room access still needs to be rechecked on audience changes. This suite does not model multi-region deployments, long-lived room fan-out or real CDN behavior. See the focused [search](search-performance.md), [sync](sync-performance.md) and [MCP](mcp-performance.md) experiments for their separate fixtures.

## Reproduce the comparison

Runs used macOS arm64 on an Apple M1 Max, Node 26.14.0, SQLite 3.54.1, local PostgreSQL 16.15, Chromium 159.0.8154.6, Wrangler 4.147.0 and America/Los_Angeles. The correctness suite also ran on Node 24.23.0. The machine was shared. Some setup and short experiments overlapped. Run on a quiet machine and alternate revisions for close comparisons.

Use separate clean checkouts for `f6cb25d` and `4fda356`. Run `npm ci` in each and install Playwright Chromium. Copy only `bench/` from the candidate into the baseline. Set `TEST_DATABASE_URL` to an expendable PostgreSQL database where the user can create schemas, and `TEST_WRANGLER` to the installed Wrangler executable. Run the following in each checkout, saving each set of results separately.

```sh
node --expose-gc bench/run.js --iterations=21 --trace > sqlite.json
node --expose-gc bench/run.js --backend=postgres --iterations=21 --trace > postgres.json
node --expose-gc bench/run.js --backend=durable --iterations=21 --trace > durable.json
node --expose-gc bench/workerd.js --iterations=11 > worker.json
node --expose-gc bench/run.js --browser --iterations=3 > browser.json
node --expose-gc bench/run.js --browser --cases=browser-overlay --interactions --iterations=1 > overlay.json
node --expose-gc bench/interactions.js --iterations=5 > actions.json
node --expose-gc bench/run.js --sizes=10000 --viewers=20 --private-viewers > heap.json
node --expose-gc bench/run.js --sizes=10000 --concurrency=8 --iterations=61 --separate-client > sql-load.json
node --expose-gc bench/run.js --backend=postgres --sizes=10000 --concurrency=8 --iterations=61 --separate-client > pg-load.json
node --expose-gc bench/run.js --sizes=10000 --concurrency=24 --iterations=60 --separate-client --rate=20 > fixed.json
node --expose-gc bench/run.js --backend=postgres --sizes=1000 --iterations=51 --cases=prefix,search,typo,live,feedback,metadata,runs,inventory > control.json
node --expose-gc bench/run.js --rebuild=search,links,grants > rebuild.json
node --expose-gc bench/run.js --backend=postgres --import > import.json
node --expose-gc bench/analysis.js --iterations=5 > csv.json
node --expose-gc bench/analysis.js --browser --rows=10000 --columns=128 --iterations=3 > csv-ui.json
node scripts/bench-sync.js 1000 --no-delay > sync.jsonl
node scripts/bench-mcp.js 3 > mcp.json
```

Use `node bench/compare.js before/sqlite.json after/sqlite.json 10000` for the complete ranking, substituting other file pairs from the benchmark suite as needed. The existing sync and MCP controls have their own output formats. The last argument is optional.

Each standard fixture starts with 100, 1,000 or 10,000 pages. The largest has 13,000 versions, 40,016 link targets, 22,000 tags, 1,250 invitations, 2,000 comments, 500 runs and 59,199 views. Counts are taken before timed writes. Users, private pages, roles, versions, link fan-out and activity follow deterministic distributions. Dates are relative and opaque identifiers vary.

Each HTTP case has two warmups, a separately checked trace and 21 timed samples with gzip over loopback. p50 and p95 use nearest rank. The timer includes draining the response body. It excludes fixture setup and client JSON parsing. Cold cases clear application caches while database and OS buffers may stay warm. A trace records normalized statements and order without bound values. The Worker test parses the body and uses 11 samples. Browser readiness and CSV UI use three samples, button actions and Node CSV five. Treat tails and single-run maintenance measurements as estimates. Automated tests assert behavior, permission changes, query counts and bounded reads instead of timing cutoffs.
