# Page data

An HTML page can keep what its readers do on it: a vote, a name on a sign-up sheet, the
steps someone has ticked, a label on each item of a review queue. The page says so with one
tag, and gets `window.htmlServer.data`:

```html
<meta name="html-server-data" content="">
<button id="yes">I'm coming</button> <ul id="going"></ul>
<script>
const data = window.htmlServer.data;
async function draw() {
  const all = await data.get('rsvp', { scope: 'each' });          // every reader's own answer
  document.getElementById('going').replaceChildren(...all.filter((r) => r.value).map((r) =>
    Object.assign(document.createElement('li'), { textContent: r.by + (r.mine ? ' (you)' : '') })));
}
document.getElementById('yes').onclick = () => data.set('rsvp', true, { scope: 'each' }).then(draw);
if (data.available) draw();
</script>
```

## Data scopes

Three scopes, by who a value belongs to:

| Scope | What it is | For |
|---|---|---|
| `mine` (the default) | One value a key for each reader, read only by them | Ticked steps, a draft, preferences |
| `each` | One value a key for each reader, read by everyone, with whose it is (`by`, and `mine` on your own) | Votes, sign-ups, labels: nobody can change another's |
| `shared` | One value a key, read and written by everyone | A list everyone adds to, numbers an agent feeds the page |

`data.get(key, { scope })` gives `{ value, rev, updated_at, by }` or null (in `each`, a list
of every reader's); `data.list({ scope })` every key; `data.set(key, value, { scope })`
takes any JSON; `data.delete(key, { scope })` removes your own. For a `shared` value that
several people change, pass `{ ifRev: item.rev }` (`0`: only if it isn't there) and the write
is refused if someone changed it since, so nobody's addition is lost. Use the revision
returned with the item. It can skip numbers and deleting and recreating a key invalidates
the old revision, even after clearing a whole scope.
`data.setMany(items, { scope })` writes several at once, all or none: up to 100 of
`{ key, value, ifRev }` or `{ key, delete: true }`.
`htmlServer.viewer()` gives `{ name }` for a signed-in reader, else null.

## What readers see

A page that keeps data has a **Saved data** button in the page bar (on a phone, in the menu
under the page's name) and in the site's frame. It shows each reader what the page has saved,
by who can see it:

| In Saved data | Scope | Who sees it |
|---|---|---|
| **Personal** | `mine` | Only that reader |
| **Yours, seen by everyone** | `each` | Everyone who can open the page, with the reader's name |
| **Shared** | `shared` | Everyone who can open the page: one copy for all |

Readers can delete their own entries there, one at a time or all at once. Shared values are
only listed. Personal data is kept from other readers, not from the page: its code runs as the
reader, so whoever can edit the page could change it to read what they saved.

## Starting a shared layout once

`data.sharedSnapshot()` returns `{ items, initialized }`. The flag stays true after
the last shared item is deleted. On an untouched page, `data.initializeShared(items)`
sets the whole initial layout in one operation. Pass up to 1,000 distinct shared
keys with values. An empty list initializes an empty layout. A concurrent writer or
new page version causes a 409, so read the snapshot again. Ordinary edits continue
to use `setMany` in batches of up to 100.

## Who may write

On [private pages](collaborators.md), named viewers and commenters can save data of their own
(`mine`) on a page with the tag, and only read `each` and `shared`. Editors follow the page's write policy. A share link alone
never grants account data access.

Anyone with account access to the page, and visitors to public pages, can read its data. `mine` is open to every
reader, signed in or not (a browser that isn't keeps an id of its own). `each` and `shared`
take a signed-in reader, and every write records who made it. A page can change that in its
tag: `content="shared-write=anyone"` lets guests write them too (anyone on the internet, on
a public server: there is no rate limit), and `content="shared-write=owner"` keeps `shared`
for the owner, so readers answer in `each` and only the owner or their agent sets what the
page shows. The owner can always write, and empty a scope. A page without the tag takes
data only from its owner.

## Where it works

The page is sandboxed and holds no credential: it asks the site's page
around it, which calls the API as the viewer for that page alone. So data works under the
page bar and in the site's frame; on its own (`?raw=1`), by a share link or embedded on
another site, `data.available` is false and every call rejects: say so in the page. Data
belongs to the page, not to a version: it survives new versions and a move, isn't copied by
**Duplicate**, and goes when the page is purged. A value is at most 64 KB as JSON; a page
keeps 1,000 shared keys, 100 for each reader, and 5 MB in all, measured in UTF-8 bytes.
Deleting an account removes its `mine` and `each` entries across pages.

## Who is reading

`htmlServer.viewer()` says who is reading: `{ name, owner, editor }` for a signed-in reader
(`owner`: the page is theirs; `editor`: they may publish its next version), or `null` for a
guest or where there is nobody to ask. It is there for any page with page data or a room. A
page that only wants to know who reads it (to greet them, or show its owner an edit panel)
says so with `<meta name="html-server-viewer">` and keeps no data:

```html
<meta name="html-server-viewer">
<p id="hello"></p>
<script>
htmlServer.viewer().then((me) => {
  document.getElementById('hello').textContent = me ? `Hello, ${me.name}` : 'Hello';
});
</script>
```

The page never sees the reader's token or account id, and it can't use the answer to prove
who someone is: the page's own code can say anything about it. Check on the server.

## From outside the page

An agent or a script reads what people answered and feeds a page
without publishing a version.

```bash
html-server data ls rsvp.html --scope each           # who answered what
html-server data set dashboard.html numbers '{"signups": 4812}'
html-server data get dashboard.html numbers
html-server data rm rsvp.html --scope each           # the owner empties a scope
```

Over MCP: `get_page_data`, `set_page_data` and `delete_page_data`; over HTTP, `GET`, `PUT`
and `DELETE /api/artifacts/<name>/data`. Both take `items` to write several keys at once.

## Live pages: rooms

A page that should change while it's open, as others use it, says so with a second tag and
gets `window.htmlServer.room`:

```html
<meta name="html-server-data" content="">
<meta name="html-server-room" content="">
<script>
const { data, room } = window.htmlServer;
room.on('data', ({ scope, items }) => draw(items));            // a change from anyone, anywhere
room.on('peers', () => showWho(room.peers()));                  // [{ id, name }] who has it open
room.on('presence', ({ from, data }) => moveCursor(from, data)); // what another sent
addEventListener('pointermove', (e) => room.send({ c: [e.clientX, e.clientY] }));
</script>
```

- **`data` events** come for every change to the page's data, whoever made it: another
  browser, `html-server data set`, an agent over MCP. Each has its `scope`, and `items` with
  `{ key, value, rev, by }` (or `deleted: true`). A `mine` change goes only to its reader.
- **Presence** (`room.send`) is relayed to the others in the room and never stored: cursors,
  selections, "typing…". Up to 4 KB a message and 30 a second.
- `room.on('open', (me) => …)` and `room.on('closed', ({ final }) => …)` say when the page
  joins and leaves. A dropped connection comes back by itself; `final` means it won't (the
  reader can no longer read the page).
- Everyone who can read the page joins its room, signed in or not, up to 50 at once.

The [whiteboard](whiteboard.md) page type is built this way.

**An example to start from:** `/gallery/page-data-team-lunch.html` uses all three scopes in
one page: a poll (`each`), a list everyone adds to (`shared`, with `ifRev`) and a checklist
of your own (`mine`). The gallery's examples aren't pages of yours, so there it runs on
sample answers and says so; `html-server put gallery/page-data-team-lunch.html` (from a
clone, or save it from the gallery) and open it on your server to keep real ones.
