# Whiteboards

A whiteboard is a page people arrange together, live: sticky notes, boxes, text, sections
and arrows that stay attached to what they connect, with everyone's cursors on screen. It's a
[page type](page-types.md) named `whiteboard`, so making one takes a title:

```sh
html-server new whiteboard boards/retro.html board.json   # board.json: {"title": "Launch retro"}
```

Everyone who can read the page sees the board and who else is on it. Everyone signed in who
can read it can change it. Readers who aren't signed in watch.

## Where the board lives

The page itself holds only the title, a description and, if you like, a starting layout
(`elements` in its content). The board is [page data](page-data.md): one shared value per
element, at the key `el/<id>`. That means:

- Each element changes on its own, with its own revision. Two people moving two different
  notes never clash. Two people changing the same note at once: the second write is refused
  (409) and the board merges the change field by field, then tries once more.
- A new version of the page (a new title, say) leaves the board as it is.
- An agent or a script writes a board with the page data tools (`set_page_data` over MCP,
  `html-server data set`, or `PUT /api/artifacts/<name>/data`). People with the board open see
  each change land as it's made.
- The starting layout in `elements` shows until someone first changes the board. Then it is
  copied into page data, and page data is the board from there on. Where the page runs on its
  own (`?raw=1`, a share link, an embed elsewhere) it draws the starting layout, read-only.

## Elements

Every element is a JSON object with a `type`. Coordinates are board units (pixels at 100%),
`x` and `y` the top-left corner. `z` orders the elements drawn over one another (higher on
top). Sections are always drawn behind and arrows in front.

| type | fields |
| --- | --- |
| `shape` | `kind` (`sticky`, `rect`, `rounded`, `pill`, `diamond`, `ellipse`), `x`, `y`, `w`, `h`, `color`, `text`, `size` |
| `section` | `x`, `y`, `w`, `h`, `text` (its title, drawn above it), `color` |
| `text` | `x`, `y`, `text`, `size`, `wrap` (a width to wrap at; without it, one line per line), `color` |
| `arrow` | `from`, `to`, `fromSide`, `toSide`, `label`, `head` (`end`, `both`, `none`), `dash`, `color` |

- **`from` and `to`** are an element's id, so the arrow follows it when it moves, or an
  `[x, y]` point. `fromSide` and `toSide` (`top`, `right`, `bottom`, `left`) pick the side it
  leaves or enters. Without them, the sides that face each other are used. Arrows are drawn as
  right-angle legs.
- **`color`** is a fill for shapes and sections: `yellow`, `peach`, `pink`, `green`, `blue`,
  `purple`, `white`, `grey`. For text and arrows it is an ink: `ink`, `terracotta`, `blue`,
  `green`, `purple`. Either can also be `#rrggbb`.
- **`size`**: `small`, `body` (the default), `large` or `title`.
- **`text`** is plain text, never HTML. `**bold**`, `*italic*`, `` `code` `` and lines that
  start with `- ` or `1. ` are drawn as you'd expect. Everything else is shown as typed.
- **Moving a section** moves every element wholly inside it.
- An element the board doesn't understand is skipped, not an error. A board holds up to 800
  elements (page data allows 1,000 shared keys a page).

## Writing a board from an agent

Make the page, then write its elements in one go, all or none, with `items`:

```json
{
  "name": "boards/retro.html",
  "items": [
    { "key": "el/s1", "value": { "type": "section", "x": 0, "y": 0, "w": 520, "h": 300, "text": "Went well", "color": "green" } },
    { "key": "el/n1", "value": { "type": "shape", "kind": "sticky", "x": 24, "y": 40, "w": 220, "h": 120, "text": "Zero rollbacks" } },
    { "key": "el/n2", "value": { "type": "shape", "kind": "rounded", "x": 24, "y": 380, "w": 260, "h": 90, "color": "blue", "text": "Keep the checklist" } },
    { "key": "el/a1", "value": { "type": "arrow", "from": "n1", "to": "n2", "label": "so" } }
  ]
}
```

That is `set_page_data` over MCP. Over HTTP it's the same `items` in the body of
`PUT /api/artifacts/boards/retro.html/data`. Up to 100 items a call. An item
`{"key": "el/n1", "delete": true}` removes an element. Give `if_rev` with the revision you
read, so you don't overwrite a change someone made meanwhile. `get_page_data` reads the
board back, each element with its `rev`.

## Using it

| | |
| --- | --- |
| Add | Pick Sticky, Box, Text or Section (S, R, T, F) and click the board. Double-click empty board for text. |
| Connect | Pick Arrow (A), then drag from one element to another. |
| Select | Click, shift-click to add, or drag a box around elements. ⌘A selects everything. |
| Change | Double-click or press Enter to edit the words. The bar at the bottom sets the colour, shape and size. |
| Move | Drag, or the arrow keys (shift for bigger steps). Resize from the corner handle. |
| Look around | Scroll to pan, ⌘-scroll or pinch to zoom, space-drag to pan, 1 to fit everything. |
| Undo | ⌘Z and ⇧⌘Z undo and redo your own changes. ⌘D duplicates, Delete removes. |

Tab goes through the elements, top-left first, and a screen reader says what each is.
Printing or saving as PDF fits the whole board on the page.
