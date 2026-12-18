# Folder sync performance

A no-op sync of 10,000 Markdown notes used **21 HTTP requests**. The client at
`e29cccb` made 10,022 requests for the same files, a **477× reduction**.
We measured the earlier client against the same server on loopback with
artificial delay disabled to count requests.

## Reproduce the benchmark

```sh
npm run bench:sync -- --git
```

[The benchmark](../scripts/bench-sync.js) creates a temporary Git repository
with 100 folders of 100 small notes each. It starts the HTTP server on loopback
with an in-memory SQLite database and adds 50 ms to each request. Each scenario
uses a fresh FolderSync instance, the same local file cache and `--prune`.
The script checks action counts, page and share IDs, source paths, versions,
redirects and pruning. Verification runs outside the timers.
Pass a different file count after `--` or add `--no-delay` for a quick check.

## Results on the PR branch

The run based on `e29cccb` used Node 26.14.0 and SQLite 3.54.1. The timer
includes file discovery, Git, authentication, SQL and HTTP. Repository setup
and edits on disk are outside the timers.

| Scenario | HTTP requests | Time | Git processes |
| --- | ---: | ---: | ---: |
| Initial publication | 10,042 | 47.50 s | 1 |
| No changes | 21 | 1.33 s | 0 |
| Edit 100 notes | 121 | 1.88 s | 1 |
| Rename 10,000 files | 82 | 2.76 s | 0 |
| Move 100 directories | 82 | 2.94 s | 0 |
| Repeat after moves | 21 | 1.27 s | 0 |
| Change the case of all 10,000 filenames | 10,042 | 52.01 s | 1 |
| Remove one file | 22 | 1.57 s | 0 |

## Renaming files and moving directories

After the 1% edit, rename all 10,000 notes from `Note-N.md` to `Report-N.md`.
Then rename all 100 parent directories from `group-N` to `archive-N`. The comparison
below isolates the move fix in the original 0.20.0 development checkout,
after inventory and lookup batching were already in place. Both runs used
the real server, a Git checkout, `--prune` and 50 ms of added latency per request.

| Operation | Requests before | Time before | Requests after | Time after |
| --- | ---: | ---: | ---: | ---: |
| Rename 10,000 files | 20,062 | 92.26 s | 82 | 2.82 s |
| Move 100 directories containing 10,000 files | 20,082 | 102.60 s | 82 | 2.82 s |
| Repeat after moves | — | — | 21 | 1.33 s |
| Remove one file after the case-only rename | — | — | 22 | 1.36 s |

Before the fix, each operation uploaded 10,000 replacements and trashed
10,000 originals. The first file went from a two-version page to a new ID
with one version. Its old URL returned 404. The second operation also had
to page through the trash left by the first.

Each fixed operation made 21 active inventory requests, one trash inventory
request, 40 bulk address checks and 20 batches of 500 moves. Neither operation
uploaded content, deleted pages or ran Git. The benchmark checked all 10,000
page IDs, share IDs and source paths, compared the 10,100 version records
(page ID, version number, hash, link base and note), and checked all 20,000
old address mappings after the second move. Sample HTTP requests through both
old addresses returned 302 directly to the current address with `?v=1` intact.
Deleting one file later trashed exactly its original page ID.

The client matches cached file identities or unique pairs of missing and new
files with the same hash and extension. The server checks the owner, source,
old path, latest hash and destination inside each transaction. A rejected
batch with a conflict can be split to isolate the failing move. An uncertain
network outcome is never retried automatically. A failure blocks pruning.

## Where the requests go

- Each no-op reads 20 full inventory pages of 500 entries and one empty page
  confirming the end. Each entry carries the current address, source path,
  state, knowledge bundle role and SHA-256. No scenario needed an individual page history request.
- Editing 1% adds exactly 100 uploads. A cache hit only skips local work.
  The fresh remote hash still catches changes made on the server.
- Initial publication checks both folder and legacy flat addresses in 40
  batches, after reading the active and trashed inventories. Each new page
  still needs its own upload.
- A case-only rename keeps the page and publishes a version even when the
  bytes match. The active inventory supplies the old addresses. One trash
  request and 20 batches check for other identities before the 10,000 uploads.
- Independent requests peaked at 12 in flight. Moves finish before uploads.
  Pruning starts only after all reconciliation work succeeds. Servers without
  inventory hashes or batch lookup may need individual requests.
