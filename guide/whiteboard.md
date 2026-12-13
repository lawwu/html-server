# Whiteboards

A whiteboard is an [Excalidraw](https://excalidraw.com) board people draw on together, live:
shapes, sticky notes, text, frames, arrows that stay attached, freehand lines, with everyone's
cursors and selections on screen. It's a [page type](page-types.md) named `whiteboard`, so
making one takes a title:

```sh
html-server new whiteboard boards/retro.html board.json   # board.json: {"title": "Launch retro"}
```

Everyone who can read the page sees the board and who else is on it. Everyone signed in who
can read it can change it. Readers who aren't signed in watch.

Excalidraw (MIT) and the React it runs on are served by this server from its own installed
packages, under `/_static/vendor/`: a board contacts no other site. It is version 0.17.6, the
last one that runs without a build step, so features added to excalidraw.com since April 2024
aren't here. Images are turned off, since a board's elements are page data and an image would
not fit in one.

## Upgrading an existing board

Each published version keeps its original template. To pick up the fix for deleted
starter shapes on a board published with `whiteboard@1`, publish its existing content
as a new version. For example, if the board is at v3, run

```sh
html-server content get boards/retro.html > retro.json
html-server content put boards/retro.html retro.json "Update board template" --base 3
```

Existing shared shapes stay in place. If the old board lost the last deletion before
the upgrade, remove the unwanted starter shapes once in the new version.

## Where the board lives

The page itself holds only the title, a description and, if you like, a starting layout
(`elements` in its content). The board is [page data](page-data.md): one shared value per
element, at the key `el/<id>`. That means:

- Each element changes on its own. Two people moving two different shapes never clash. When
  two people change the same shape at once, every browser keeps the same one: the higher
  Excalidraw `version`, then the lower `versionNonce`.
- A new version of the page (a new title, say) leaves the board as it is.
- An agent or a script writes a board with the page data tools (`set_page_data` over MCP,
  `html-server data set`, or `PUT /api/artifacts/<name>/data`). People with the board open see
  each change land as it's made.
- The starting layout in `elements` is copied into page data the first time someone who can
  change the board opens it. Two simultaneous first opens use the same layout. The
  board stays empty after you delete the last shape, even when its key is freed.
  Where the page runs on its own (`?raw=1`, a share link, an embed
  elsewhere) it draws the starting layout, read-only.
- A removed element is kept for a day, marked `isDeleted`, so everyone sees it go. Then the
  next editor to open the board frees its key. A board holds up to 1,000 keys (page data's
  limit), removed ones included.

## Elements

Each value is an Excalidraw element. Write the short form, a **skeleton**, and the board turns
it into a whole element (with Excalidraw's `version`, `seed`, size of its text and so on) the
next time someone who can change it has it open, then writes that back under the same key.

A skeleton is an object with a `type` and an `id` (use the id in the key: `el/<id>`):

| type | fields |
| --- | --- |
| `rectangle`, `ellipse`, `diamond` | `x`, `y`, `width`, `height`; `label: {text}` for words inside, wrapped to fit |
| `text` | `x`, `y`, `text`; `fontSize` (20 by default) |
| `arrow`, `line` | `x`, `y` (where it starts), `width`, `height` (towards where it ends); `start: {id}` and `end: {id}` attach it to elements, so it follows them; `label: {text}` |
| `frame` | `children` (ids of the elements it holds, which it is sized around), `name` |

Any of Excalidraw's element fields may be given with them. The useful ones:

- **`backgroundColor`** with **`fillStyle: "solid"`** fills a shape (`#ffec99` yellow,
  `#ffc9c9` red, `#b2f2bb` green, `#a5d8ff` blue, `#d0bfff` purple are Excalidraw's own);
  **`strokeColor`** colours its line or text.
- **`roundness: {"type": 3}`** rounds a rectangle's corners.
- **`strokeStyle`**: `solid`, `dashed` or `dotted`. **`endArrowhead`** / **`startArrowhead`**:
  `arrow`, `triangle`, `dot`, `bar` or `null`.
- **`fontFamily`**: 1 is hand-drawn (the default), 2 plain, 3 code.
- **`z`**, a number, orders the elements drawn over one another (higher on top). The board
  keeps it as people bring elements forward or back.

A label's text becomes an element of its own, `<id>-label`. An arrow's `width` and `height`
should point the way it goes: `0` reads as "not given", so write `1` for a straight vertical
arrow.

## Writing a board from an agent

Make the page, then write its elements in one go, all or none, with `items`:

```json
{
  "name": "boards/retro.html",
  "items": [
    { "key": "el/well", "value": { "id": "well", "type": "frame", "children": ["n1"], "name": "Went well" } },
    { "key": "el/n1", "value": { "id": "n1", "type": "rectangle", "x": 20, "y": 20, "width": 220, "height": 120, "backgroundColor": "#ffec99", "fillStyle": "solid", "label": { "text": "Zero rollbacks" } } },
    { "key": "el/n2", "value": { "id": "n2", "type": "rectangle", "roundness": { "type": 3 }, "x": 0, "y": 300, "width": 260, "height": 90, "backgroundColor": "#a5d8ff", "fillStyle": "solid", "label": { "text": "Keep the checklist" } } },
    { "key": "el/a1", "value": { "id": "a1", "type": "arrow", "x": 130, "y": 145, "width": 1, "height": 150, "start": { "id": "n1" }, "end": { "id": "n2" }, "label": { "text": "so" } } }
  ]
}
```

That is `set_page_data` over MCP. Over HTTP it's the same `items` in the body of
`PUT /api/artifacts/boards/retro.html/data`. Up to 100 items a call. An item
`{"key": "el/n1", "delete": true}` removes an element at once; to remove one so open boards
see it go, write it back with `"isDeleted": true`. `get_page_data` reads the board back: whole
elements, each with its `rev`. An arrow may attach to an element already on the board, by its
id.

To change an element someone may have edited, read it, change the fields you mean to, add 1 to
its `version`, and write it with `if_rev` set to the `rev` you read.

## Using it

It's Excalidraw: the toolbar at the top (or the keys 1 to 9, R, O, A, T and so on) picks a
tool, the menu at the top left exports a PNG or SVG, and the help button lists every shortcut.
Undo is your own changes. Where the reader can't change the board, it opens in Excalidraw's
view mode, where they can still pan, zoom and export.
