# Documents

A **document** is a page people write together in the browser, much as in Google Docs:
a formatting toolbar, everyone's changes as they type, comments beside the text, and a
menu that says how your typing is taken.

| Mode | What typing does | Who has it |
| --- | --- | --- |
| **Editing** | Changes the document | The owner, invited editors, members of its team |
| **Suggesting** | Proposes the change, for an editor to accept or reject | Editors and invited commenters |
| **Viewing** | Nothing. Shows the text without the suggestions | Everyone who can open it |

You start in the first of these your role allows. A reader who can't comment sees the text
change live, and never the suggestions.

## Start one

On **Artifacts**, press **New**, choose **Document** and give it a title. It starts private: use
**Share** to invite people as readers, commenters or editors ([Collaborators](collaborators.md)).
The **Documents** tab lists the ones you can find.

From the command line or an agent, publish Markdown with the kind `document`:

```sh
html-server put plan.md --kind document
```

`kind: document` in a new file's frontmatter does the same. The owner of a note can turn it
into a document by publishing it once with that kind. This can't be undone.

## Write

The toolbar has styles, bold, italic, links, lists, checklists, quotes, tables and images.
Markdown shortcuts work as you type: `# ` for a title, `- ` for a list, `- [ ] ` for
a checklist item, `> ` for a quote and `---` for a divider. Hold the pointer over a button
to see its keys. Paste or drop an image to upload it. Only the owner can upload images to a
document, because they become the owner's [assets](publishing.md). Anyone else can add one
by its web address.

Everything is kept as you type, and offline edits wait in the open tab until the connection
is back. The menu under the document's name has its versions, a Markdown download, printing
(and so PDF), moving and the trash.

## Suggest and decide

A suggestion shows in its author's colour, with a card beside it. An editor presses
**Accept** or **Reject** on the card, or decides all of them from the menu that counts them.
Undo brings them back. You can withdraw your own.

You can suggest text, formatting, headings, paragraph breaks and pasted content. Turning
text into a list, changing a table's rows and ticking a checkbox can't be suggested yet:
the editor says so, and you can comment instead.

## Comment

Select words and press the comment button beside them. Comments are the page's own: they
also show on its Review page, in [notifications](notifications.md) and to agents. A resolved
comment leaves the margin and can be shown again.

## Versions

A document is a Markdown page, so it has [versions](versions.md), diffs, search and an API like
any other. A version is made one minute after the last edit, ten seconds after the last
person leaves, or when an editor presses **⌘S** or **Save a version**. A version holds the
text without the suggestions still waiting.

You can also publish a version another way, from the CLI, an agent or a restore. Edits not
yet in a version become one first, so nothing written is lost, and with `--base` the
publisher hears that the document has moved on. The new version then joins the open document,
and suggestions on the parts it didn't change stay.

Markdown the editor has no shape for, such as HTML or footnotes, is kept as written and shown
in grey.

## Agents

An agent with comment access can propose changes and leave the decision to people:

- `suggest_edits` takes the words to find and what should replace them.
- `get_suggestions` lists what is waiting.

Over HTTP, `GET` and `POST /api/artifacts/<name>/suggestions` do the same, and
`POST /api/artifacts/<name>/suggestions/decide` accepts or rejects them
([API](api.md)).

```sh
curl -H "Authorization: Bearer $TOKEN" "$SERVER/api/artifacts/plan.md/suggestions" \
  -d '{"edits": [{"find": "ships in May", "replace": "ships in **June**"}]}'
```

A document kept in step by [folder sync](sync.md) is not edited in the browser: change the
file instead.
