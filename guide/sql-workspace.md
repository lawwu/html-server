# SQL workspaces

Open **Summit Supply** in the gallery (`/gallery/type-sql.html`). The first query
charts monthly sales for a fictional US outdoor retailer. Choose **Top products**
to see how a join across line items, products and orders accounts for discounts.
**Refund reasons** joins orders to refunds. All six queries are editable.

## Explore a dataset

1. Drop one or more CSV, JSON, JSON Lines or Parquet files on the workspace, or
   choose **Import files**. Each file becomes a table. For example, `Price list.csv`
   becomes `price_list` and a second file of the same name becomes `price_list_2`.
2. Expand a table to inspect its columns and types. The eye button previews 100 rows.
   Click a column to insert its quoted name in the editor. **SQL examples** includes
   a join when the first table shares a column name with another table.
3. Choose **Run**, or press **⌘ Enter** on a Mac or **Ctrl Enter** elsewhere.
   A selection runs on its own. **Stop** requests cancellation. Drag the divider
   or use its arrow keys to resize the editor.
4. Click a heading to sort, click again to reverse the order, and a third time to
   restore query order. Use the magnifier to filter across columns. **Copy CSV**
   includes the filtered rows across all displayed pages. Click a clipped cell to
   inspect the value.
5. Choose **Chart** or **Split**, then pick a numeric measure, an x-axis and an
   area, line, bar or scatter chart. Hover or use arrow keys on the chart to
   inspect values. **Save** keeps the SQL and chart settings in this tab.

The grid holds up to 10,000 rows or 500,000 cells. Charts use up to the first
500 rows in the current sort and filter order. The footer flags partial results.
Use SQL for aggregations, filtering or ordering over the full dataset. A display
limit does not bound the work DuckDB does for a large join or sort.

**Query history** keeps up to 100 entries in memory, including errors and drafts
left when switching queries. Opening an entry puts it back in the editor. Reloading
starts a new session with the published data and saved queries.

## Publish a version

Open **Export**. Select the source files and saved queries to include, choose
the opening query and select **Prepare export**. Imports start unchecked. Check
the SQL and source files before sharing. **Anyone who can open that version can
read every included row**, even when a query shows only a summary. Publishing
stores the original selected files. SQL changes to the tables, scratch tables,
results and history stay in the tab.

When the JSON extension is available, Export asks DuckDB to parse saved SELECTs
and warns if they reference tables you left out. The check is advisory. It cannot
verify every statement or dependencies created dynamically. Try the exported page
in a fresh tab before sharing it.

Save the resulting JSON as `shop.json`. In a sandbox that blocks downloads,
**Copy JSON** or select the text and save it in a plain text editor. Use a
[signed-in CLI](install.md) to publish. The artifact never needs your API token.
To try this with the Summit Supply example, get a fresh copy with
`html-server types sql > shop.json` before publishing.

```bash
# Publish a new private page
html-server new sql reports/shop.html shop.json "Sales and refunds" --private

# Edit a copy, or export new content from the workspace
html-server content get reports/shop.html > next.json
# After editing next.json, replace 1 with the version you started from
html-server content put reports/shop.html next.json "Add a product breakdown" --base 1
```

Each [version](versions.md) retains its own rendered HTML, dataset definition,
saved queries and chart settings. Opening `/pages/reports/shop.html?v=1` brings
back the original. Deleting a column from a later version leaves older copies
intact. The [page type](page-types.md) also works over HTTP and MCP.

On a private workspace, [named collaborators](collaborators.md) can run queries
locally and read every included dataset, including those in older versions.
Only the owner and invited editors can publish another version.

### Write the content by hand

This example runs a join on open. `files` belongs **inside** the type's content,
separate from any bundle attachments. The first entry in `queries` runs on open.

```json
{
  "title": "Regional sales",
  "files": [
    {"name": "orders", "format": "csv", "data": "customer_id,total\n1,50\n2,65\n1,30\n"},
    {"name": "customers", "format": "json", "data": "[{\"customer_id\":1,\"region\":\"West\"},{\"customer_id\":2,\"region\":\"East\"}]"}
  ],
  "queries": [
    {
      "name": "Sales by region",
      "sql": "SELECT region, sum(total) AS revenue FROM orders JOIN customers USING (customer_id) GROUP BY region ORDER BY revenue DESC",
      "usd": ["revenue"],
      "chart": {"type": "bar", "x": "region", "y": "revenue", "view": "split"}
    },
    {"name": "All orders", "sql": "SELECT * FROM orders"}
  ]
}
```

Give each table a distinct `name`. Use `format` of `csv`, `json` or `parquet`.
The default `encoding` is `text`. For binary files, use `base64` or `gzip-base64`
with the encoded bytes in `data`. The exporter compresses local files when useful.
`sample: true` recreates the same five Summit Supply tables in every reader's
browser using the seeded generator in that version. Run `html-server types sql --json`
for the schema and example.

## Where the work happens

| Action | What leaves the device | Where it lives |
| --- | --- | --- |
| Publish with the CLI | Chosen data, metadata and saved SQL with chart settings | HTML Server's version store |
| Open the page | A request for the artifact and requests for runtime code | An in-memory DuckDB database in a browser worker |
| Import, run, filter or chart | No file contents, SQL or results are sent by the workspace | Reader's tab, until reload |
| Prepare an export | Nothing is uploaded | A local JSON document to review and publish |

The server checks access and serves the HTML like any other page. The browser
downloads a pinned DuckDB-WASM distribution and Apache Arrow from `cdn.jsdelivr.net`
with SHA-384 integrity checks. DuckDB loads its signed JSON and Parquet extensions
from `extensions.duckdb.org`. Those hosts see requests for code. Network access to
them is needed for a cold start. If the extensions are unavailable, CSV and the
sample still work. Gallery thumbnails skip the engine entirely.

The page keeps the [existing CSP sandbox](design.md#the-sandbox). A blob worker
works with an opaque origin and no local storage. A second CSP inside the page
limits network destinations and permits WebAssembly compilation. The single-thread
build needs no shared memory or cross-origin isolation headers. Before running any
saved or reader SQL, the workspace disables external access and extension autoloading,
allows only three temporary input paths and locks the configuration. Imports
materialize tables and release those virtual files. As with any executable page,
open workspaces from authors you trust. A query can still exhaust a tab's resources.

### Size and hosting

- **Published content** has a 1 MiB limit including JSON escaping, base64 and SQL.
  The workspace checks the serialized size before export. For large datasets,
  publish a smaller extract or have each reader import a local file.
- **Local files** bypass upload limits. The browser reads each file into memory,
  and decoded Parquet or nested JSON can take much more space than the file.
  DuckDB's [memory setting](https://duckdb.org/docs/2.0/operations_manual/limits)
  of 512 MB applies to its buffer manager. The worker, JavaScript and result grid
  use additional memory.
- **Node and Cloudflare** ship the HTML template and example. The unpacked Wasm
  file alone is about 33 MiB. Keeping it external avoids the 16 MiB Node upload
  limit, the 1.9 MiB limit enforced by this project's [Worker](cloudflare.md),
  and the encoding overhead of a static bundle. No database engine runs in the pod
  or Durable Object. A local `wrangler deploy --dry-run` put the full Worker
  at 9.81 MiB uncompressed. Compare the dry-run result for your build with the
  [current Worker limits](https://developers.cloudflare.com/workers/platform/limits/#worker-size).
- **GKE** needs capacity for normal page traffic, compression and publishing.
  Serve one [container](docker.md) per database, including with
  [PostgreSQL](postgresql.md). Server caches assume a single writer. For a
  Deployment, use one replica and a [Recreate rollout](https://kubernetes.io/docs/concepts/workloads/controllers/deployment/#recreate-deployment)
  to prevent overlap during upgrades. Expect brief downtime. For SQLite, mount a
  writable [persistent volume](https://docs.cloud.google.com/kubernetes-engine/docs/concepts/persistent-volumes)
  at `/data` for UID 1000. The container listens on port 8765 and serves `/healthz`.
  Test with your actual page sizes and concurrent opens before setting pod limits.

### A local sizing example

These measurements are from an Apple M1 Max and headless Chromium 159. Memory
is the renderer's resident set size (RSS), including shared pages and the worker.
The preview without DuckDB started around 115 MiB. Each import ran in a fresh
session with the synthetic tables already loaded. The CSV had an integer ID,
region, channel, price and quantity.

| Work in the reader's tab | Peak observed RSS | Time on this machine |
| --- | ---: | --- |
| Open Summit Supply and run its first query | 500–510 MiB | 1.9–2.2 s including network |
| Import 500,000 rows (14 MiB) | 602 MiB | 0.27 s to import, 39 ms to group |
| Import 3.5 million rows (101 MiB) | 1,000 MiB | 1.06 s to import, 176 ms to group |

One DuckDB thread did the queries. Renderer CPU was close to zero at idle and
around one core during sustained queries. Browser helpers can add bursts. Wide
tables, high-cardinality strings, sorts and joins can use much more memory.

For the serving side, two local runs of Node 24.23.0 with SQLite each served
100 gzip requests, ten at a time, for the raw example HTML (94–96 KiB before
compression). Peak process RSS was 109–114 MiB, compared with 94 MiB for a tiny
page in a separate run. CPU time averaged 4.0–4.2 ms per example response.
With 20 requests for a page padded to about 910 KiB, peak RSS was 117–122 MiB
and CPU averaged 25–27 ms per response.
These figures cover the page response alone. Allow extra capacity for the rest of
the site, writes and database traffic. Measure container memory and CPU on GKE
under a representative mix of requests.
