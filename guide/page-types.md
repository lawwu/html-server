# Page types

## Slides and dashboards

A page type is a ready-made page that draws a small JSON document, its **content**. You
(or an agent) write only the content; the server writes the page from the type's template.
A deck or a dashboard is then a few kilobytes of JSON instead of a whole HTML page, every
one looks the same, and changing it sends only the new content. Two ship with HTML Server:

- **`slides`**: a deck shown one slide at a time, scaled to the window. ← → (or space, or a
  swipe) to move, **N** for speaker notes, `#3` in the address for slide 3, and one slide
  per page when printed or saved as PDF. A slide draws what it's given: `kicker`, `title`,
  `subtitle`, `text`, `bullets`, `columns`, `stat` (one big number), `quote` with `source`,
  `code`, `table`, `image`, and `notes` for the speaker.
- **`dashboard`**: headline `tiles` (a value, its change, and whether that's good), bar and
  line `charts` (up to four series, each with a table of its values underneath), sortable
  `tables`, `notes`, and the `sources` behind the numbers.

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
Use `GET` to read, `POST` to create only if the name is free, and `PUT` to publish or update. Each type's example is in the gallery
(`/gallery/type-slides.html`, `/gallery/type-dashboard.html`).
