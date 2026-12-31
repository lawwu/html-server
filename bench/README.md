# Artifact benchmarks

These scripts exercise the real Store, HTTP handlers, browser code and SQL adapters. See the [performance audit](../docs/performance.md) for ranked results, remaining bottlenecks and tradeoffs.

## Quick start

Run from the repository root with Node 24 or later and the development dependencies installed. Use a quiet machine on mains power. Keep the Node version, browser, database settings, timezone, dataset sizes, run order and client count the same on both revisions.

```sh
npm ci
npm run -s bench -- --sizes=100 --iterations=5 --cases=gallery,list,note,local,report > smoke.json
npm run -s bench -- --iterations=21 > before.json
# Run the same command on the candidate revision, saving it as after.json
node bench/compare.js before.json after.json 10000
```

Progress goes to stderr. The single JSON object on stdout contains the environment, seed counts and timings. The default command uses SQLite, gzip, 11 timed interactions per case and 100, 1,000 and 10,000 artifacts. Omit the last argument of `compare.js` for all common sizes. Its tables also support the modes below.

On a 0.37.1 checkout without the harness, copy just `bench/`, install that checkout's dependencies and run `node --expose-gc bench/run.js` with the same flags. Keep the original program and fixture helpers. When the bulk feature API is absent, the runner sends the original sequence of individual pin requests. A comparison requires the same seeded counts, mode and encoding. A filtered run can have a different history of writes and cache warmups from a full run, so compare like for like.

## Backends

```sh
node --expose-gc bench/run.js --backend=durable --iterations=21 > durable.json
# Use a disposable PostgreSQL test database with permission to create schemas.
TEST_DATABASE_URL=postgres:///hs_test node --expose-gc bench/run.js --backend=postgres --iterations=21 > pg.json
```

Each size gets a fresh temporary directory, authentication tokens and a loopback server. SQLite disables synchronous writes only while constructing the fixture and restores FULL before measurement. PostgreSQL requires `pg-native` and `TEST_DATABASE_URL`. Each run creates and drops a randomly named schema, with ANALYZE after seeding. Never point benchmark tooling at a production database. The Durable mode exercises `cloudflare/sqlite.js` against the test storage adapter with the Node HTTP server. It measures query counts and local timings. It does not model network distance, workerd CPU limits or edge compression. A separate compatibility check uses a local Worker and disposable Durable Object storage.

```sh
TEST_WRANGLER="$(command -v wrangler)" node --test test/performance.test.js test/collaborators.test.js test/runs.test.js
```

### Local workerd and Durable Object

```sh
TEST_WRANGLER=/absolute/path/to/wrangler node bench/workerd.js --sizes=100 --iterations=3 > worker-smoke.json
TEST_WRANGLER=/absolute/path/to/wrangler node bench/workerd.js --iterations=11 > worker.json
```

The [workerd runner](workerd.js) starts Wrangler in local mode in a temporary directory with new storage and credentials. It uses [the Worker test fixture](../test/worker-fixture.js) and accepts no deployment URL. Use an installed Wrangler executable. The recorded test used 4.147.0. The test fixture shuts down the process and removes the temporary directory at the end. The 10,000-artifact run issues thousands of real writes and can take several minutes.

One Worker grows through increasing sizes between 100 and 10,000. The normal HTTP API receives HTML pages, Markdown notes, notebooks, prompts and skills. Three authors publish the same fixture bodies and version distribution as the main suite. One in four pages is private, one in eight has a named review grant and one in five has a comment. The Worker assigns timestamps. This workload omits simulated visit history, runs, moves and trash. Prior timed edits stay in place as the library grows. `seededVersions` counts only the setup versions and `setupMs` measures growing from the previous size.

Each case has two warmups. The sample includes reading the response and parsing the returned JSON or text in the client. Response and visibility assertions run outside the timer. The signed-in list and review queue use the invited reader. The public gallery, graph and two-hop graph use no credentials. An edit and reopen uses one authorized write and one anonymous read. Feature and Unfeature alternate on 40 public pages with a final authenticated refresh. The runner checks anonymous access, the exact graph membership of a reader before and after revocation and reinvitation, pin order in the response, and the final featured count. The output contains request counts, per-interaction milliseconds, p50 and p95. It does not instrument SQL or predict deployed edge latency.

Compare two recordings with `node bench/compare.js worker-before.json worker-after.json`. Use the same increasing size sequence and iteration count. Earlier edits affect the history seen by later stages.

## What gets timed

[The generator](dataset.js) creates HTML, Markdown, notebooks, prompts and skills through real writes. It includes aliases, folders, moves, HTML attachments, wiki links, images, uneven fan-out, multiple versions, public and private pages, collaborators, comments, runs and trash. Historical writes are spread over the previous 90 days. Visits and API calls use a deterministic distribution with a long tail. Absolute timestamps, IDs and credentials can vary between runs. The 10,000-artifact seed includes 13,000 versions, 40,016 link targets, 22,000 tags, 1,250 grants to collaborators, 2,000 comments, 500 runs and 59,199 views.

Use `--cases=name,name` for a subset of [HTTP workloads](http.js). Use `--encoding=identity` to isolate server computation from compression. Cases run in declaration order.

| Path | Cases |
| --- | --- |
| Gallery and lists | `gallery`, `cold-gallery`, `folder`, `fragment`, `shared`, `list`, `title`, `views`, `tagged`, `offset`, `review`, `source`, `inventory` |
| Search | `prefix`, `search`, `typo`, `live` |
| Documents and graph | `frame`, `embed`, `note`, `notebook`, `hub`, `cold-hub`, `previews`, `metadata`, `feedback`, `runs`, `diff`, `graph`, `local` |
| Analytics and assets | `stats`, `popular`, `usage`, `person`, `static`, `revalidate`, `attachments` |
| Edits and bulk actions | `publish`, `relink`, `create`, `alias`, `tag-pages`, `tag-repeat`, `tag-search`, `feature` |
| Edits including the next screen | `edit-open`, `relink-open`, `edit-refresh`, `feature-refresh`, `heart-open`, `asset-open` |
| Navigation | `browse-frame`, `browse-note`, `browse-notebook`, `report` |
| Editor permissions | `tag-shared`, `tag-open` |

The two editor cases repeat bulk tagging as a different user. One grants that user the editor role on 40 private pages. The other uses the same selection as public pages on an open wiki. The permission changes happen in the disposable fixture before timing.

`source` exercises the original owner-only listing used by older sync clients. `inventory` requests its smaller replacement. Both check that the files belong to a source folder. The inventory check also verifies that every file has a digest, so unchanged files need no history lookup.

The four edit workflows time the write and the next read together. `edit-open` revises a 44-link note and then opens its public URL without the author's token. `relink-open` also alternates one outgoing link. `edit-refresh` follows a prose edit with the gallery's authenticated card refresh. `feature-refresh` follows the same gallery flow after toggling the 40-page selection. That interaction takes 41 requests with the old API and two with the bulk endpoint.

`heart-open` gives a page a heart or takes it back, and `asset-open` replaces a small image. Each then opens a 44-link note without a token.

Each interaction has two warmups, an untimed checked response with SQL instrumentation and then timed requests through the last body byte. Cold cases invalidate application caches each time. Filesystem and database buffers may remain warm. The prefix case also clears the vocabulary. Writes and their real invalidations stay in the workload. Setup of the incoming aliases, 16 linked charts plus a thumbnail, and the 42,000-point HTML report happens outside the timer. A batch is one interaction, including 12 parallel previews, nine static files or 40 selected pages. Browse cases rotate document URLs. Repeated cases measure revisiting the same URL.

- `p50` and `p95` are nearest-rank milliseconds. `rps` counts HTTP requests per second. Divide by `requests` for interactions per second. `cpuMs` includes both ends of loopback and Node worker threads per interaction. PostgreSQL server CPU runs in a separate process.
- `sampleMs` contains the individual HTTP interaction times in measurement order, rounded to hundredths of a millisecond. The runner records these before sorting. Warmups, SQL instrumentation and forced collections are outside the sample.
- `wireBytes` is the mean encoded response body size per interaction, excluding headers and uploads. `decoded` is the checked pass after decompression. The client drains timed responses without parsing them.
- `sql` counts Store statements on SQLite, PostgreSQL queries or Durable `sql.exec` calls in the checked interaction. Compare within a backend. An update inside a trigger is part of its parent statement.
- `heapGrowthMiB` samples JS heap after interactions. It can miss transient peaks and excludes native buffers. Use the reader test for retained heap and the mixed test for process RSS. A small negative change after collection is noise.
- Percentiles from a few observations are noisy. Repeat runs, alternate revisions and inspect absolute milliseconds, correctness checks, bytes and statement counts before attributing a small change to code.

### Trace repeated SQL

```sh
npm run -s bench -- --trace --cases=cold-hub,feature,person --sizes=1000 --iterations=5 > traced.json
node --input-type=commonjs -e "const q=require('./traced.json').sizes[0].results['cold-hub'].trace; console.table(q.statements.sort((a,b)=>b.calls-a.calls).map(x=>[x.calls,x.ms,x.text.slice(0,75)]))"
```

`--trace` records the checked HTTP interaction. Each `trace.statements` entry gives the normalized SQL text, call count and total synchronous adapter time in ms. `trace.order` lists zero-based statement indexes in call order. Values bound to SQL placeholders are omitted. Only use these measurements to locate expensive or repeated work. They include tracing overhead and come from a single untimed probe. The runner removes the instrumentation before collecting request latencies. Use the same case order on both revisions.

## Throughput, retained heap and maintenance

```sh
npm run -s bench -- --concurrency=8 --iterations=61 > mixed.json
npm run -s bench -- --concurrency=8 --iterations=61 --separate-client > server-only.json
npm run -s bench -- --sizes=10000 --concurrency=24 --iterations=120 --separate-client --rate=20 > fixed.json
npm run -s bench -- --sizes=10000 --concurrency=24 --iterations=3000 --separate-client > sustained.json
npm run -s bench -- --viewers=20 > readers.json
npm run -s bench -- --viewers=20 --private-viewers > private-readers.json
npm run -s bench -- --rebuild=search,links,grants > rebuild.json
TEST_DATABASE_URL=postgres:///hs_test npm run -s bench -- --backend=postgres --import > import.json
```

- Mixed mode rotates eight routes per iteration across a fixed number of active clients. With the flags above it sends 488 requests split evenly over notes, lists, graphs, health, frames, gallery fragments, notebooks and CSS. It records throughput, overall and per-route latency, event-loop p99 with 2 ms sampling and peak sampled RSS growth. The loopback client shares the event loop.
- Add `--separate-client` to generate traffic from a child process. The client still measures latency through the last response byte. CPU, memory and event-loop delay come from the server alone. In this mode the server samples memory every 8 ms while the loop can run. The default mode samples after responses. Use the same mode for both revisions.
- By default each client starts another request as soon as a response finishes. Use `--rate=N` with `--separate-client` to schedule the same number of arrivals per second on each server. The fixed example schedules 960 requests 50 ms apart, capped at 24 in flight. Latency includes any wait from the original scheduled arrival, even at that cap. `dispatchLag` measures the delay to actual dispatch, including timer jitter. `peakInFlight` records the highest number of unfinished requests on the wire. Look at p95 and p99 latency at equal offered load. A rate-limited run cannot establish peak capacity.
- A separate client also enables `timeline`, with the initial, approximately one-second and final server memory samples. The sustained example runs 24,000 requests without any forced collection in the timed interval. Normal garbage collection continues. Use the timeline and post-collection deltas together when checking for persistent growth.
- `peakRssMiB` includes the process's warmed working set. `rssGrowthMiB` subtracts the warm baseline. `peakHeapMiB` and `peakBuffersMiB` are independent high-water marks. They may occur at different times, miss brief allocation spikes and overlap with RSS. Collection can free objects while the allocator retains resident memory.
- Reader mode measures additional heap after garbage collection as successive signed-in readers open a trusted HTML frame with its explorer and graph. By default they have access only to public pages. Add `--private-viewers` to grant each reader a different existing private page before measurement. Seed counts precede these grants. No pages change between readers. `elapsedMs` sums HTTP time through the last response byte, excluding explicit collections between samples. Compare like access patterns.
- Both reader and mixed mode report `retainedBuffersMiB`, the change in ArrayBuffer memory including Node Buffers after collection. For mixed mode the reference point is the end of warmup.
- Rebuild mode forces the selected upgrade steps once each. `maxBatchBytes` measures source bytes in the largest single read. It is independent of allocator behavior and excludes derived data and SQL engine buffers.
- Import measures the SQLite to PostgreSQL migration including digest verification. The verification timer is a subset of the import timer. Rebuild and import use disposable data and run separately from request timing.

## Browser

```sh
npx playwright install chromium
npm run -s bench -- --browser --iterations=3 > browser.json
npm run -s bench -- --browser --cases=browser-review --sizes=10000 --threads=2500 --iterations=5 > review.json
npm run -s bench -- --browser --cases=browser-overlay --sizes=10000 --settle > layout.json
npm run -s bench -- --browser --cases=browser-overlay --sizes=10000 --interactions --reduced-motion > gestures.json
```

[Browser measurements](browser.js) use a fresh Chromium context at 1280 × 800 per sample. The default is three samples. Readiness includes navigation, the case-specific DOM marker and two animation frames. The overlay has its own open timer, Escape and retention check. The review signs in and checks the rendered thread and reply counts. By default it adds one root and one reply per 20 artifacts. `--threads=2500` produces 5,001 comments including the one already on this report.

Gallery measurements also count total and preview requests through network idle. Each visible card must have a matching preview response. `lastVisibleMs` is the last of those response end times from navigation start. Neither time includes the idle confirmation delay.

`--settle` observes the last transform of a representative graph node, allowing 1.2 seconds of inactivity for confirmation and a 180 second observation bound. A false `settled` value is a censored sample. `--interactions` adds hover timings after settling. `--reduced-motion` selects the browser preference. Compare the same motion settings and readiness markers. Large baseline graphs can take several minutes per sample.

### Buttons, server requests and the next paint

```sh
node bench/interactions.js --iterations=5 > interactions.json
node bench/compare.js interactions-before.json interactions.json 10000
node bench/interactions.js --sizes=100 --delays=0,10,40 --iterations=3 > delays.json
```

This SQLite and Chromium test uses the same library sizes. It clears the fixture's initial pins and selects 24 public cards, a full page, in list view as a signed-in admin. Each trial activates Feature, then Unfeature, and checks the success message, visible pinned cards and database count. Another context switches the anonymous Popular chart between four and two weeks. Setup and row selection are outside the timer.

`domMs` starts at the button click or selector change and ends after the application updates the DOM, including the gallery refresh. `readyMs` includes two more animation frames. `fetches` and `encodedBytes` come from browser resource timing. The checked `probe` traces each action request and counts SQLite calls. The subsequent `samples` skip SQL instrumentation. `serverMs` sums the time from handler dispatch through response finish, including local response writes.

The default `--delays=0,40` runs once on loopback and once with a simulated 40 ms delay before **each** write, fragment or chart request. This isolates the effect of serial round trips. It does not model bandwidth, TLS, geography or packet loss.

## Local data explorer

```sh
node --expose-gc bench/analysis.js --iterations=5 > engine.json
node bench/compare.js engine-before.json engine.json 10000
node --expose-gc bench/analysis.js --browser --iterations=5 > explorer.json
node --expose-gc bench/analysis.js --browser --rows=10000 --columns=128 --gaps=some > partial.json
```

These are rows in **one local CSV**, independent of the library size. The default grid has 100, 1,000 and 10,000 rows with 8, 32 and 128 numeric measures plus a region. It includes trends, repeated rows and a search that keeps about three quarters of the rows. `--gaps=none` uses complete measures. `some` puts gaps in every seventh measure, and `each` puts gaps in every measure.

The Node run warms each shape once before timing file parsing, profiling and the first selection together. It then times a new selection on the existing profile. `--browser` starts a fresh Chromium context per sample and measures from dropping the file through rendering column profiles, then from the search input through the filtered row count. Both observations allow two animation frames. The latter includes the UI debounce. The browser run checks that only static assets are requested after the drop. Both modes verify the selected count, report medians and retain each sample in JSON.

The repository also includes dedicated [search](../docs/search-performance.md), [sync](../docs/sync-performance.md) and [MCP](../docs/mcp-performance.md) experiments.
