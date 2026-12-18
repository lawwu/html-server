# Search performance

On 10,000 pages with **130,013 distinct indexed terms**, local HTTP searches
for `th`, `rep` and `gardning` took at most **4.65 ms p95 on SQLite** and
**7.30 ms p95 on PostgreSQL** with a warm server. The first typo search
after writing a page locally also stayed under 20 ms on both databases.
Cold typo searches and the first typo search after another process writes
still exceed that target. So did the cold PostgreSQL prefix search.

## Run the benchmark

```sh
npm run --silent bench:search -- 75 10000
TEST_DATABASE_URL=postgres:///html_server_test npm run --silent bench:search -- 75 10000
npm run --silent bench:search -- 31 10000 --browser
```

The [benchmark](../scripts/bench-search.js) uses a temporary SQLite file or
a disposable schema in a PostgreSQL test database. Arguments set the sample
count per case and the number of pages. The optional browser run requires
Playwright Chromium. The HTTP and browser tests share the server's anonymous
request limit, so use fewer samples when running both.

The fixture has 12 generated words per page, common prose of varying length,
repeated titles, rare matches near the ends of bodies and a private page
every eleventh record. It uses the real indexer. For local edits, the script
times `putVersion` with a new word and then the next search independently.

## Store and HTTP latency

Cells give **median / p95 in milliseconds** over 75 serial samples per case.
Both runs used the same script on an Apple M1 Max with Node 24.23.0, SQLite
3.54.1 and PostgreSQL 16.15 over a local Unix socket. The baseline was
[`d85b753`](https://github.com/lawwu/html-server/commit/d85b7534c0a004f8c00d19f3271a2d922453b953).
These figures depend on host load, query distribution and content.

| Operation | SQLite before | SQLite after | PostgreSQL before | PostgreSQL after |
| --- | ---: | ---: | ---: | ---: |
| Cold prefix `th` | 65.35 / 74.63 | 10.45 / 11.69 | 171.99 / 192.12 | 17.71 / 28.61 |
| Cold count `th` | 57.18 / 72.00 | 1.40 / 1.63 | 159.91 / 212.38 | 7.27 / 8.55 |
| Cold typo `gardning` | 81.69 / 98.86 | 53.16 / 61.32 | 164.42 / 207.61 | 115.69 / 159.58 |
| First `gardning` after local write | 87.97 / 127.94 | 3.66 / 4.23 | 148.70 / 169.14 | 6.55 / 7.15 |
| First typo after external write | 82.19 / 94.71 | 40.99 / 45.84 | Stale result | 105.29 / 122.39 |
| Write one version | 2.09 / 6.82 | 1.63 / 3.48 | 2.33 / 3.39 | 2.19 / 2.87 |
| Unseen typo, expansion alone | 11.42 / 13.56 | 1.74 / 4.09 | 8.39 / 9.15 | 2.79 / 5.40 |
| Unseen typo, full list | 12.12 / 12.96 | 2.03 / 3.25 | 11.31 / 12.05 | 4.89 / 6.45 |
| `tokne` among 110,000 similar identifiers | 36.32 / 42.38 | 5.82 / 6.30 | 36.37 / 38.27 | 5.78 / 6.63 |
| 10,000-word snippet, hit at end | 1.06 / 1.48 | 0.58 / 0.63 | 1.06 / 1.39 | 0.56 / 0.65 |
| Warm `t` | 9.58 / 12.91 | 0.17 / 0.21 | 17.91 / 18.69 | 0.47 / 0.83 |
| Warm `th` | 10.01 / 11.04 | 0.38 / 0.46 | 19.65 / 20.36 | 0.77 / 1.09 |
| Warm `rep` | 10.15 / 10.44 | 0.24 / 0.28 | 17.54 / 21.99 | 0.83 / 1.42 |
| Warm `garden` | 1.43 / 1.81 | 0.26 / 0.27 | 4.99 / 5.89 | 0.65 / 1.02 |
| Warm `gardning` | 0.74 / 1.13 | 0.25 / 0.28 | 3.77 / 10.34 | 0.81 / 5.15 |
| Warm `budget studies` | 1.16 / 1.62 | 0.28 / 0.32 | 1.51 / 1.84 | 0.75 / 1.27 |
| Warm `the` | 11.04 / 23.62 | 0.35 / 0.42 | 18.80 / 19.25 | 0.72 / 1.21 |
| Fresh sort, 48 rows, `th` | 11.69 / 12.63 | 11.39 / 13.24 | 21.08 / 22.08 | 11.58 / 12.46 |
| Count `th` | 1.15 / 1.36 | 1.03 / 1.26 | 3.99 / 4.69 | 3.61 / 4.31 |
| Warm 48 rows + count `th` | 12.88 / 13.53 | 2.48 / 2.96 | 26.20 / 27.10 | 6.03 / 6.94 |
| Fresh sort, 48 rows, `budgt` | 4.61 / 5.23 | 3.88 / 4.49 | 12.90 / 14.58 | 7.88 / 8.62 |
| Count `budgt` | 0.60 / 0.75 | 0.45 / 0.60 | 6.03 / 6.64 | 5.41 / 6.14 |
| Warm 48 rows + count `budgt` | 4.75 / 8.55 | 1.34 / 1.76 | 18.98 / 20.24 | 7.77 / 8.46 |
| Local HTTP `th` | 13.23 / 16.63 | 3.53 / 4.65 | 25.53 / 26.77 | 6.63 / 7.30 |
| Local HTTP `rep` | 13.58 / 14.06 | 3.36 / 3.68 | 23.35 / 23.97 | 6.40 / 7.25 |
| Local HTTP `gardning` | 3.09 / 3.66 | 2.32 / 2.80 | 6.94 / 7.54 | 3.64 / 4.06 |

- Cold means the first operation on a new store, excluding connection setup
  and migrations. OS and database page caches remain warm.
- Warm lists use 12 results with snippets unless specified. A different
  offset forces a new sort for each 48-row ranking measurement. Unseen
  typos use disjoint sets of misspelled words against a warm vocabulary.
- HTTP timings include loopback, server logging, visibility-filtered totals
  and JSON parsing of the 12-result `brief` projection.
- A second store alternates new titles. Its peer must find each one through
  a typo before a timing counts. The original PostgreSQL reader missed the
  first change, so there is no comparable latency for that case.

## Search dialog

In 31 trials per query, headless Chromium 159 opened a fresh document
against the warm server. The timer started on the input event and stopped
when the dialog inserted the matching results, before paint. Values are
median / p95 in milliseconds.

| Query | SQLite before | SQLite after | PostgreSQL before | PostgreSQL after |
| --- | ---: | ---: | ---: | ---: |
| `th` | 78.40 / 81.90 | 6.00 / 9.30 | 97.50 / 105.20 | 10.80 / 15.20 |
| `rep` | 77.90 / 81.20 | 6.20 / 9.50 | 90.90 / 93.80 | 10.70 / 14.70 |
| `gardning` | 67.50 / 71.10 | 5.30 / 10.10 | 72.30 / 73.70 | 7.60 / 11.90 |

The first input after a pause starts a request immediately. While typing
quickly, the dialog spaces requests up to 60 ms apart and clears the old
selection. Anonymous public results can be reused until the dialog closes.

## How the changes preserve search behavior

- JavaScript evaluated `this.vocabulary()` before `queryWords` could check
  term lengths. Parsing now precedes vocabulary construction. Short word
  forms and adjacent words like `ab cd` can still need exact membership
  checks. These use the index directly.
- Character masks and length bounds rule out impossible matches before
  similarity scoring. Mask collisions only admit extra candidates. The
  whole-word cutoff, prefix fallback and descending lexical ties still
  apply after the top matches have been found.
- A warm store compares the native token sets of the old and new page.
  Document counts retain each term until its last occurrence disappears.
  SQLite watches `PRAGMA data_version`. PostgreSQL triggers track changes
  to indexed words and access separately, including writes by other tools.
  Rollback, a rebuild or an external edit can make the next typo search
  cold. Reading the vocabulary then dominates latency. Other PostgreSQL
  caches still assume one server process.
- The store keeps at most 32 full ranked pages of up to 64 IDs and title
  marks each. Reuse requires a current visibility check and every expected
  ID. PostgreSQL also checks the revisions in the query's snapshot. Each
  request reads live metadata and snippet text. Owner filters, pending
  reviews and explicit non-relevance sorts bypass the cache.
- Run `node --test test/search.test.js` with or without `TEST_DATABASE_URL`.
  The [differential tests](../test/search.test.js) compare exhaustive
  alternatives, independent snippet windows and the original ranking SQL
  on each backend. They also cover rollbacks, access changes and writes
  from a separate process.

A separate comparison against `d85b753` on the full-size fixtures matched
all 702 list/count pairs (8,825 rows including raw highlight markers) and
234 `searchPages` responses across the two databases. Randomized tests
against that commit also matched in 3,500 fuzzy matching cases and 5,000
snippet and excerpt cases.
