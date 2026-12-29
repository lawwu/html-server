# Page types

## Slides, dashboards, sheets, SQL workspaces, traces and whiteboards

A page type is a ready-made page that draws a small JSON document, its **content**. You
(or an agent) write only the content; the server writes the page from the type's template.
A deck or a dashboard is then a few kilobytes of JSON instead of a whole HTML page, every
one looks the same, and changing it sends only the new content. Six ship with HTML Server,
and you can [make your own](#make-your-own-type):

- **`slides`**: a deck shown one slide at a time, scaled to the window. ← → (or space, or a
  swipe) to move, **N** for speaker notes, `#3` in the address for slide 3, and one slide
  per page when printed or saved as PDF. A slide draws what it's given: `kicker`, `title`,
  `subtitle`, `text`, `bullets`, `columns`, `stat` (one big number), `quote` with `source`,
  `code`, `table`, `image`, and `notes` for the speaker. It can be edited in the browser,
  presented full screen and downloaded as PowerPoint. See [Slides](slides.md).
- **`dashboard`**: headline `tiles` (a value, its change, and whether that's good), bar and
  line `charts` (up to four series, each with a table of its values underneath), sortable
  `tables`, `notes`, and the `sources` behind the numbers.
- **`sheet`**: a spreadsheet with tabs and formulas, edited live in the browser and cell by cell
  by agents. See [Sheets](sheets.md).
- **`sql`** runs DuckDB-WASM in the reader's tab. Publish a dataset with saved queries,
  or import local CSV, JSON and Parquet files to join, filter and chart.
  See [SQL workspaces](sql-workspace.md).
- **`trace`**: a coding agent's session: the person's messages, the agent's replies and
  `thinking`, and `tool` calls that open to their input and result, with times, tokens and
  cost. `html-server new trace NAME --from SESSION.jsonl` makes one from a Claude Code
  transcript. See [Agent traces](traces.md).
- **`whiteboard`**: an Excalidraw board people draw on together, live, seeing each other's
  cursors. Its content is a title and an optional
  starting layout. The board itself is [page data](page-data.md), so it changes element by
  element and agents write it with `set_page_data`. See [Whiteboards](whiteboard.md).

## Create and update a typed page

```bash
html-server types                                  # the types
html-server types slides > deck.json               # an example of its content, to change
html-server new slides talks/q3-review.html deck.json "first cut" --private
html-server content get talks/q3-review.html > deck.json
html-server content put talks/q3-review.html deck.json "add the ask" --base 1
```

A typed page is an HTML page like any other: it has versions, comments, tags, search (by
its content), a share link, and the same sandbox. Each version is the type's template as it
was then with that version's content set into it, so an old version looks as it did, and a
page picks up a newer template the next time its content changes. **Show changes** and
`diff` compare the content, a value to a line. Content a type doesn't draw (a misspelt
property, a string where a number goes) is refused with the place it's at, and nothing in
the content is ever drawn as markup. A page keeps its type; `title`, `description` (or
`subtitle`) and `category` become the page's title, card text and tag. Content is at most
1 MB. Over MCP: `list_page_types`, `create_from_type`, `get_page_content` and
`update_page_content`; over HTTP, `GET /api/types` and `/api/artifacts/<name>/content`.
Use `GET` to read, `POST` to create only if the name is free, and `PUT` to publish or update.

### Files beside the content

A typed page can keep more than its content. Over HTTP, `"files": [{"path": "details/0.json", "text": "…"}]` sends files with the content. Each file is `{path, text}` or `{path, base64}`.

The page reads them by relative URL, as in `fetch('details/0.json')`. A version made without `files` keeps the previous version's files, and `"files": []` removes them. `GET …/content` lists their paths.

The whole upload is at most 16 MB. A [trace](traces.md) keeps its long output this way.

Each type's example is in the gallery, including `/gallery/type-slides.html`,
`/gallery/type-dashboard.html`, `/gallery/type-sheet.html`, `/gallery/type-sql.html`, `/gallery/type-trace.html`
and `/gallery/type-whiteboard.html`.

## Make your own type

A type of your own is a **type page**: an HTML page at a path you choose, such as
`templates/weekly-report.html`, that holds a template and what its content may be. It
shows its own example, and it has versions, visibility, a team, a share link and trash like
any page. Whoever can read it can make pages from it, so a team type (`--team NAME
--team-only`) is the team's, and a private one is yours.

It takes two files. `template.html` is one whole HTML page that reads its content and draws
it. It must hold these two lines, which the server fills in:

```html
<meta name="html-server-type" content="{{type}}">      <!-- in the head -->
<script type="application/json" id="page-content">{{content}}</script>
```

and may use `{{title}}`, `{{description}}` and `{{category}}`. Its script reads the content
with `JSON.parse(document.getElementById('page-content').textContent)`. Set every value with
`textContent`, never as markup: whoever makes a page writes its content, and the server only
promises that for the types it ships. The page runs in the [sandbox](design.md#the-sandbox),
so keep its styles and scripts inline.

`type.json` says what the content may be:

```json
{
  "title": "Weekly report",
  "description": "What shipped this week, one line each.",
  "schema": {
    "type": "object", "required": ["title", "items"],
    "properties": {
      "title": { "type": "string", "maxLength": 200 },
      "items": { "type": "array", "items": { "type": "string" } }
    }
  },
  "example": { "title": "Week 47", "items": ["Search is fuzzy now"] }
}
```

The schema is the same subset of JSON Schema the built-in types use: `type`, `enum`,
`required`, `properties`, `items`, `minItems`, `maxItems` and `maxLength`, with a property
the schema doesn't name refused. The example must follow it.

```bash
html-server types put templates/weekly-report.html template.html type.json "first cut" --team docs --team-only
html-server new templates/weekly-report.html reports/week-47.html week.json
html-server types get templates/weekly-report.html --output report-type/   # template.html and type.json, to change
html-server types put templates/weekly-report.html report-type/template.html report-type/type.json "add owners" --base 1
```

**A page keeps the version of the type it was made with.** Changing the template doesn't
redraw pages already made from it, and new content for them is checked against the schema
they were made with, so a change to a type can't break someone else's page or refuse their
next edit. `content put --upgrade` (MCP: `upgrade: true`; HTTP: `"type_version": "latest"`)
draws the page with the type's newest version, whose schema its content must then follow.
A page made from a type page you can no longer read, or that is in the trash, still takes
new content with the version it holds; once that type page is purged, the page can only
take new HTML.

Over MCP: `publish_page_type` and `get_page_type`; over HTTP, `PUT` and `GET
/api/types/<name>` (`?template=1` includes the template, `?v=n` an old version).
