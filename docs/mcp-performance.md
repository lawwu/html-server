# MCP performance on a 5 MiB report

Finding a heading near the end of the report, previewing a correction and
publishing it took **3 HTTP requests and 3,815 bytes**, down from 9 requests
and 12,414,227 bytes. The agent already saw only a small excerpt on the base
revision. The big savings came from keeping the rest of the report off the
network between MCP and the server.

## What changed

| Task | Previous work | Current work |
| --- | --- | --- |
| Read or find source | Fetch one version's metadata and download the entire entry. Decode and slice in MCP. | `POST /api/source/<slug>` returns the selected version, permissions, SHA-256 and window. Search literals stay in the body. |
| Recheck a cached entry | Download the entry again. | Pass `if_sha256` to skip matching source. Raw version GETs also support `If-None-Match`. Both recheck access first. |
| Preview or patch | Plan an upload, fetch metadata and source, apply edits in MCP and upload the entire result on save. | One `PATCH /api/artifacts/<slug>` per preview or commit. The server uses the same transaction, authorization and base checks as a publish. |
| Publish a complete page | Check the address for legacy visibility handling, then upload. | After a matching read, reuse its opaque snapshot check and validate it at commit. A separate lookup remains for unknown server capabilities. Return a short receipt. |
| Discover pages and review | Transfer unused metadata for every result. | Project fields before serialization. Optional `compact` also trims agent output and skips snippet reads unless excerpts are requested. |
| Inspect feedback | Retrieve unrelated threads and echo the posted comment. | Filter by `thread_id` in SQL, optionally omit dates and links, and return the new comment ID and version. Keep cursor pagination. |

Large new versions include a sparse UTF-16 to UTF-8 index. A range reads
the overlapping blocks with SQL `substr`. A literal search still scans the
entry on the server. Small entries, versions written before migration and
entries containing the replacement character use a full server-side decode.
There is no backfill. Both paths return complete Unicode characters and
report the next UTF-16 offset in `end`. Markdown previews use the version's
Markdown renderer and transfer at most 200,000 UTF-16 code units.

The last current-version read can supply an opaque snapshot check for the
same name and base. It protects against page replacement, a changed audience
or a reissued invitation. The server always rechecks permissions and version.
An explicit missing route on older servers enables the previous client path.
An oversized edit request can also use the guarded upload path. A rejected
or uncertain write never triggers an automatic retry.

## Results

Each cell compares `ed0882a` on main → this branch. Both runs used Node
26.14.0, SQLite and loopback HTTP. Each figure is the median of three trials.
Small latency differences can be noise. Peak RSS includes process startup.

| Workflow | HTTP requests | HTTP bytes | Estimated input tokens | Estimated result tokens | MCP peak MiB | Server peak MiB | Elapsed ms |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Default list | 1 → 1 | 1,392 → 1,162 | 23 → 23 | 1,759 → 1,759 | 73.1 → 72.1 | 82.2 → 82.9 | 5.79 → 5.6 |
| Compact list | 1 → 1 | 1,392 → 921 | 23 → 27 | 1,759 → 718 | 71.8 → 71.4 | 81.9 → 82.1 | 5.44 → 4.7 |
| Default search | 1 → 1 | 1,421 → 1,243 | 29 → 29 | 999 → 999 | 76.7 → 76.8 | 82.5 → 82.7 | 10.67 → 10.29 |
| Compact search | 1 → 1 | 1,421 → 921 | 29 → 32 | 999 → 305 | 76.1 → 72.7 | 82.8 → 82.5 | 10.29 → 6.82 |
| Recent history | 1 → 1 | 1,371 → 1,377 | 34 → 34 | 210 → 210 | 77 → 77.2 | 84.8 → 84.6 | 12.29 → 12.34 |
| Default read | 2 → 1 | 2,389,327 → 94,219 | 31 → 31 | 52,216 → 52,216 | 115.6 → 84.1 | 99.3 → 91.7 | 297.62 → 29.51 |
| Text-only read | 2 → 1 | 2,389,327 → 94,219 | 31 → 31 | 52,216 → 52,216 | 116.3 → 82.7 | 99.5 → 91.1 | 295.51 → 26.63 |
| Find and read range | 4 → 2 | 4,778,660 → 3,123 | 87 → 87 | 362 → 362 | 111.4 → 79.6 | 101.8 → 94.7 | 582.47 → 18.26 |
| Check unchanged source | 2 → 1 | 2,389,327 → 1,361 | 31 → 50 | 52,216 → 119 | 115.7 → 76.5 | 99.3 → 84.4 | 302.91 → 11.32 |
| Find, preview, patch | 9 → 3 | 12,414,227 → 3,815 | 179 → 179 | 341 → 341 | 154.7 → 80 | 145.1 → 156.1 | 977.13 → 59.11 |
| Read base and publish | 3 → 2 | 5,247,165 → 5,245,054 | 1,365,408 → 1,365,408 | 183 → 202 | 119.3 → 119.2 | 139.6 → 129.7 | 87.5 → 79.36 |
| Review and mark read | 4 → 3 | 2,391,240 → 3,202 | 111 → 115 | 307 → 272 | 112.9 → 80.2 | 99.6 → 94.6 | 311.72 → 20.51 |
| Compact feedback | 1 → 1 | 1,438 → 1,168 | 39 → 43 | 2,495 → 1,447 | 72.2 → 70.8 | 82.2 → 82.1 | 5.56 → 4.71 |
| Fix thread and verify | 12 → 6 | 12,417,877 → 6,562 | 297 → 308 | 5,092 → 502 | 155.5 → 80.3 | 145.4 → 156.6 | 961.36 → 69.21 |

For a default read, the optional `HTML_SERVER_MCP_TEXT_ONLY=1` reduced the measured JSON-RPC reply
from 426,241 to 217,354 bytes on this branch. The result token estimate counts
the displayed text once in either mode. The default still includes structured
content. A whole-page publish still transfers all 5 MiB and dominates input
tokens. Prefer `patch_page` for small edits.

During find, preview and patch, peak MCP memory fell from 154.7 to 80 MiB.
Peak server memory rose from 145.1 to 156.1 MiB as the server took on
the exact replacements.

## Reproduce

Run `npm ci` and `npm run bench:mcp -- 3` on this branch. To compare a previous
revision, copy `scripts/bench-mcp.js` into its `scripts` directory and run
`node scripts/bench-mcp.js 3` there. Use a positive odd trial count. The
driver consults `tools/list` and omits options absent from the older schema.

The fixture has 100 distinct 5,242,880-byte HTML versions, multibyte text,
a reproducible JSON dataset, 40 top-level comments, 10 replies and 24 other
pages. A named editor works on a private report. Each trial starts fresh
server and stdio MCP processes on a copy of the seeded database. It warms
the connection with `server_info`, then times the workflow from request
construction through parsing and checking the last result. The measurements
exclude seeding, startup time, tool discovery and model inference.

HTTP bytes count request and response socket traffic including headers and
compression. The JSON report also splits upload, download and stdio reply
bytes. Input and result tokens use four UTF-16 code units per token, counting
JSON-RPC requests and the text of successful results respectively. Actual
tokenization depends on the model and content. Each process reports its own
OS high-water RSS. The two peaks can occur at different times.
