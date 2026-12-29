# HTML Server

HTML Server publishes pages, keeps their versions, and links them into a shared collection.

## Language

**Page**: A published HTML document, Markdown note, prompt, skill or Jupyter notebook, identified by its current address and retaining its history when moved.

**Opening address**: The link that opens a page for one reader, at one version, to read or to edit. A page has one address but many opening addresses: they differ with the page's kind and with how the reader is signed in.

**Version**: An immutable snapshot of a page's source and any bundled files. It keeps the path used to resolve links, any pinned page type version, the author, date and optional note.

A **prompt** is a reusable instruction written in Markdown. A **skill** describes a procedure in Markdown, often in `SKILL.md`. Each is a page with its own versions.

A **skill pin** selects the exact version one account makes available to Claude over MCP. A **promotion** is the owner's recommended version for readers opening the skill page. Changing the recommendation leaves personal pins intact.

A **run** records one use of an exact prompt version, skill version or both. **Outputs** are files or a linked version of a published page. An optional **run trace** records the agent's steps and has its own sharing setting.

**Asset**: An uploaded image or PDF that a page can reference. Access follows ownership or an authorized page reference.

**Viewer**: The person opening a page, who may be anonymous or signed in. Their permission to open a page does not give that page access to their other private content.

**Owner**: The user who created a page. Only the owner trashes, deletes or moves it, and changes who may read it or which team it belongs to.

**Named collaborator** means an existing account the owner invited to a private page as a viewer, commenter or editor. The role follows that page and account.

**Needs my review** includes private invitations for commenters and editors when someone else published the latest version and the invited person has neither marked it reviewed nor left a comment or reply on it.

**Team**: A named group of users that a page can belong to. A page has at most one team, and its owner must be in it.

**Member**: A user in a team. Members add versions to the team's pages and read the ones only the team may read. A **maintainer** is a member who also adds and removes members.

**Team folder**: A folder given to a team. Only the team's members make pages in it or move pages into it, and a page made there starts as the team's. It never decides who reads a page.

**Visibility**: Who may read a page: everyone (public), its team's members and admins (team), or its owner and [named collaborators](guide/collaborators.md) (private). The owner always may.

**Share link**: A revocable link granting access to one active page and its authorized assets. A deployment requiring single sign-on also requires the viewer to sign in.

**Browser sign-in**: The browser's current identity, established through a single sign-on session or a saved token. An active single sign-on session takes precedence over a saved token.

**Source folder**: The local folder whose files are published together by sync. A file's location within it identifies the corresponding published page even after a server-side move.

**Sync**: Reconciliation of a source folder with its published pages and assets. A dry run previews changes; pruning moves missing pages from that source into the trash.

**Concept**: A Markdown note whose frontmatter names its `type`, as the Open Knowledge Format defines it. The type is shown on the page and filters lists and search. Not a page type.

**Knowledge bundle**: A source folder in the Open Knowledge Format: concepts, with an `index.md` that lists each folder and a `log.md` that records its changes. Those two are never concepts, and only concepts make backlinks and graph edges.

**Page bar**: The site's one slim bar over an HTML page opened on its own: the page's name with its menu, whose it is, comments and Share. Trusted site chrome; the page under it is sandboxed and can't reach it.

**Page data**: What an HTML page keeps of what its readers do, by key, in three scopes: a reader's own (mine), every reader's own read by all (each), and one value for everyone (shared). It belongs to the page, not to a version.

**Room**: The live channel of one page, for whoever can read it: who is here, presence such as cursors (relayed, never stored), and the page's data changes as they land. A page opts in with `<meta name="html-server-room">`.

**Document**: A Markdown page of kind `document`, written by several people in a rich text editor.

**Suggestion**: A change someone proposes to a document. It stays out of versions, and out of sight of readers who can't comment, until an editor accepts it.

**Mode**: How a document takes your typing: Editing, Suggesting or Viewing. Your role decides which you have.

**Sheet**: A typed page of kind `sheet`: a spreadsheet with tabs and formulas, changed live by several people and by agents.

**Live draft**: The text of a Markdown note, document or sheet being edited live, kept by the server between versions. Saving it makes the next version.

**Whiteboard**: The built-in page type that draws an Excalidraw board whose elements are page data, one shared value per element (`el/<id>`), drawn on together live in the page's room.

**Trace**: The built-in page type that shows an agent's session: the person's messages, the agent's replies and thinking, and its tool calls with their inputs, results, times and tokens. `new trace --from` makes one from a Claude Code transcript.

**Page delivery**: Preparing a page for a viewer, including its version, presentation mode and permitted surrounding content. Trusted site chrome remains distinct from sandboxed page content.

**Page type**: A ready-made page (slides, dashboard, sheet, sql, trace, whiteboard, or a **type page**) that draws a JSON document, the page's **content**. Publishing sends the content; the server writes the HTML page from the type's template, and that page is versioned like any other.

**Type page**: A user's own page type, stored as an HTML page that shows its example and holds its template and definition (title, description, schema, example). Named by its path; a page made from it records the version it was made with, and keeps it until upgraded.
