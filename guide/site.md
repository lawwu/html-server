# The site

The library shows live previews of your pages. Notes use a three-column layout
inspired by Quartz, with the explorer on the left and related pages on the right.
HTML Server serves Funnel Display, Funnel Sans and DM Mono locally under the
SIL Open Font License. The licences are in `public/fonts`.

## Navigation and search

The Artifacts view starts with public pages. **Shared with me** lists private pages
shared with your account. **Needs my review** narrows that list to versions awaiting
your feedback. You can search, filter and sort within either view. Sign in from
your menu and see [Named collaborators](collaborators.md) for how to invite a reader.

- **Top bar** links to Artifacts, Gallery, Docs and About. It includes search and
  **your menu** behind the person icon at the right. On phones, open the navigation
  menu to see the sections. The version in the footer links to the release notes.
- **Your menu** links to **History and your pages** and **Stats**. It also has a
  light/dark switch and lets you sign in with a token or single sign-on. Once signed
  in, you'll see your name, **Shared with me**, **Needs my review**, [Trash](managing-pages.md#restore-from-trash), **Account**
  (with single sign-on) and **Sign out**. Sandboxed notes show just the two links and
  keep the theme switch in the top bar.
- **[Notifications](notifications.md)** are behind the bell beside your menu once you're
  signed in, with a count of those you haven't read.
- **Explorer** lists your folders and pages in the left sidebar. Click a folder name
  to visit it or its arrow to show the pages inside. The button at the left of the top
  bar hides the sidebar and brings it back. Your browser remembers the choice. An
  HTML page in the frame takes the whole width beside it (all of it when it's hidden). On a
  phone it collapses above the page.
- **About** (`/about`): why HTML, from Thariq Shihipar's essay [The unreasonable
  effectiveness of HTML](https://claude.dev/blog/using-claude-code-the-unreasonable-effectiveness-of-html/);
  why a server for it; and the eight skills of [effective-html](https://github.com/plannotator/effective-html)
  (agent skills for HTML artifacts), each with its examples in the gallery, one on data or
  machine learning and one on Claude Code. Each of those examples names its skill at the top.
- **A random page:** `/random` opens a random page you can see (there's no link to it;
  bookmark it). `/random?folder=research` or `/random?category=trips` picks one in a
  folder or with a tag, and `?not=NAME` skips a page.
- **Search all artifacts and the docs** with ⌘K or Ctrl+K, including inside a framed HTML page.
  Use the arrow keys to select a result and Enter to open it. ⌘Enter, Ctrl+Enter,
  ⌘-click or a middle click opens a new tab. If only titles are available, Enter
  searches all pages unless you choose a title first. Press `/` to focus the filter
  on a listing or to search all pages elsewhere.
- **Search matches** include titles, page text (even text written with JavaScript),
  tags and aliases. Results highlight the matched words. Search finds other forms of a
  word (`studies` finds `study`) and words written together or apart (`backup` finds
  “back up” and vice versa). It only guesses at a typo when a word has at least five
  letters and no indexed word starts with it. So `gardn` can find “gardening”, `sso`
  won't match “so” and `docker` won't match “blocker” when “docker” is already present.
  Title matches rank first. After that, whole words rank higher (`limit` before
  “limitations”), followed by matches where the words are close together.
  In the terminal, use `html-server search WORDS` with optional `--tag` and `--json`.
- **Narrowing a search:** put words in quotes to match them together and in that order
  (`"packing list"`; one quoted word matches only as typed, so `"art"` leaves "article"
  alone), and put `-` before a word or a quoted phrase to leave out the pages that have it
  (`trip -draft`). A `-` inside a word leaves nothing out: `ACC-18` is still two words.
  Every word must match, except the ones a question is made of (`how do I back up` looks
  for "back" and "up"; so with "the", "to", "of" and the like, in English, unless they are
  all there is to look for or are in quotes); when no page has them all, the ⌘K box, `html-server search` and
  `/api/search` give the pages with some of them instead and say so (`--any` or
  `&match=any` asks for that from the start, `&match=all` never relaxes). A search is at
  most 32 words. `/api/search` answers a page of results at a time with the `total`
  (`&limit=`, `&offset=`), takes `&owner=` and `&team=` as well as `&tag=` and `&folder=`,
  lists under `expanded` the words it matched through a typo, another form, or written
  together or apart, and with
  `&excerpts=N` gives up to five longer passages from each page around what matched, for
  reading the answer without opening the page; `search_pages` over MCP takes the same.
  One client gets so many searches a minute (see [Behind a reverse proxy](operations.md#behind-a-reverse-proxy)).
- **Hover previews:** point at a link to another page here to see it: a note or notebook
  rendered, an HTML page as its title, tags and opening text.
- **Graph view:** on notes and pages, a live local graph of the pages linked to or from
  this one (drag, zoom, hover for neighbours, click to open); its expand button opens the
  graph of every page over the current one.
- **Sortable tables.** Click a column name to sort in ascending order. Click again to
  reverse the order. You can also focus the name and press Enter or Space. Each table
  sorts independently, including People, chart tables, History and Docs.
- **Light and dark:** follows the system unless you pick one with the switch in your menu.

## Browse and organize pages

On a new server, open **Artifacts** (`/`) and drop in a file or choose **Upload**. You can
also browse the examples in **Gallery** or copy the command for publishing a file.

Click the **HTML Server** logo to return to the landing page. **Recently uploaded**
shows new public pages in creation order. **Popular pages** uses the same two weeks
of visits as Stats. When there are too few pages or visits, **From the gallery**
shows bundled examples. Each window has previous, pause and next controls when
there's more to show. With reduced motion enabled, use the controls to start rotation.

In any library or folder, choose **Upload** to see the command before picking files.
Under **Or use the CLI**, choose **Setup guide** to install and sign in, or **Copy** to
copy `html-server put index.html`. Replace `index.html` with your file. The command
includes `--folder` when you open a folder or enter one in **Folder for artifacts**.

**Artifacts** shows cards with live previews. Combine **Filter this view**
with **All tags** and **All types** when available. Choosing a tag or type on a card
keeps the other filters and the layout.
**Clear filters** returns to the unfiltered listing. Searching a folder includes
its subfolders. Clearing the search restores your previous choice of folder depth.
The grid/list toggle switches to one compact row per page (remembered in
that browser; `?view=list` puts it in a link). Previews don't count as views.

**Sort** the pages by **Recently updated** (the default), **Newest**, **Most viewed**, **Most hearts** or
**Title A–Z** with the menu beside the layout toggle; while searching, **Best match** is
the default. The choice is remembered in that browser and `?sort=views` puts it in a link.
Featured pages stay on top whatever the order, and so, in a search, do pages whose title
has the words: searching `ACC-18` by **Recently updated** still puts the ACC-18 ticket
first, then the newer pages that mention it. The same works elsewhere:
`html-server ls --sort views`, `html-server search WORDS --sort updated`, `?sort=` on
`/api/artifacts` and `/api/search`, and the MCP `list_pages` and `search_pages` tools.

**History and your pages** (`/account/recent`) contains four lists.

- **Recently viewed:** the pages you opened last, newest first, each with when.
  - Signed in, it's a history kept with your account: your last 200 pages, the same on every
    device, read by you alone. Admins have no page that shows it.
  - Not signed in, it's the last 20 pages opened in this browser, kept in a cookie of that
    browser's (`recent`, for a year) and nowhere on the server.
  - The server learns what a browser opened from that cookie, and saves it to your history
    the next time a page of the site asks for your recent pages while you're signed in.
  - A card's preview doesn't count, and a page you can no longer read drops out.
  - **Clear** forgets the history and the browser's list.
- **Pinned by you:** the pages you pinned for yourself (below).
- **Recently added by you:** your own newest pages.
- **Recently added:** the newest pages you may read, whoever made them, each with its owner.

`GET /api/recent` gives the same lists as `viewed`, `pinned`, `added_by_you` and `added`
(`?limit=`, 5 unless said, up to 200), and `DELETE /api/recent` is **Clear**.

**Your own pins.** Any signed-in reader can pin a page for themself: open the page, then its
menu (the title in the page bar) and **Pin for me**. Your pins show in the
**Pinned by you** list above the cards on Artifacts and in **History and your pages**. Nobody else
sees them. Over HTTP: `POST` or `DELETE /api/artifacts/<name>/my-pin`.

**Featured pages** appear at the top of the home page for everyone who can read them.
They come first in `html-server ls` (marked `[featured]`) and API lists, in pin order.
Only admins can pin or unpin pages here. From the page bar, open the title menu and
choose **Feature** or **Stop featuring**. To change several pages, press **Select** on
the home page, tick the pages, then press **Feature** or **Unfeature**. The CLI commands
are `html-server pin NAME` and `html-server unpin NAME`. Unpinning leaves the page,
its history and readers' personal pins intact.

**Categories** sort pages into a short list the site keeps. An admin lists them, each with
a line saying what belongs in it; that line is what a person or an agent chooses by.

- **The list:** `html-server categories` shows it; `categories add reports "Figures and findings"`
  and `categories rm reports` change it (an admin), or `PUT /api/categories` with
  `{"categories": [{"name", "description"}]}` in the order to show them. Up to 40.
- **A page's category:** a page has one at most. Whoever may edit the page chooses it:
  `html-server put page.html --category reports`, `html-server categories set page.html reports`
  (no name for none), or `PUT /api/artifacts/<name>/category` with `{"category": "reports"}`.
  Only a listed name is taken. With no list, any tag's name will do.
- **Agents:** `list_categories` gives the list with its descriptions, `publish_page` and
  `create_from_type` take `category`, and `set_page_category` sorts a page published without one.
- **On the home page** the site's categories are the first chips, in the list's order, each
  with its description when you point at it; a category with no pages has no chip.
- A category is a tag the site lists, so it filters, searches and shows on cards as tags do,
  and a page keeps its other tags. Dropped from the list, it stays on its pages as a tag.
- Adding a listed tag replaces the previous category. A source or bulk edit that adds
  multiple listed categories is refused. When making a category list, remove any
  overlaps on existing pages first. Unlisted tags stay on the page. On upgrade, a
  legacy page with several listed tags appears under only the first in alphabetical
  order. All its tags stay available to the editor until they choose a category.

**Tags** label pages. Manual tagging permits at most 20 tags per page. An HTML page's `category` and a note's or
notebook's frontmatter tags are added automatically, and the chips filter by tag. To tag many pages at once, press
**Select**, tick the pages, type a tag, and press Add tag or Remove tag; or
`html-server tag add trips plan.html notes.md` (`tag rm` to remove, `tags` to list them).
Pages you can't edit are listed and skipped.

## Hearts

Every page has a **heart** button with a count beside it: on its card on the home page, in
the bar over an HTML page, beside **Copy HTML** on a page opened in the site, and on its History.

- Anyone signed in can give a heart to any page they may read, one each, and take it back.
- Everyone who may read the page sees how many it has. Who gave them isn't shown.
- **Most hearts** in the home page's Sort menu puts the most hearted first (`?sort=hearts`).
- A note's own page shows its count as a link to its History, where the button is: a note
  is sandboxed, so it can't act for you.
- `POST` and `DELETE /api/artifacts/<name>/heart`; `GET /api/hearts` lists the pages you
  gave one. A page's `hearts` and `hearted_by_you` come with `GET /api/artifacts/<name>`,
  and `hearts` with every listing.

## How a page was made

Whoever publishes a page can say how it was made: the **prompt**, the **model**, the
**tool** (Claude Code, Codex and so on), the **skills** used, and a
[trace](traces.md) of the whole session. It goes with the version, so each version says its own.

- **Where it shows:** a **How it was made** panel at the top of the page's History
  (**How it was made** in a page's menu), and the model and tool beside each version.
  Everyone who may read the page sees it; a trace is linked only for those who may read
  the trace.
- **It is the publisher's word.** Nothing checks the model's name, and a prompt may be a
  summary. Leave out of a prompt what readers shouldn't see.
- **On the page itself:** the bar over an HTML page has **Make it my own** and, when the
  publisher said how the page was made, a **Prompt** button. It opens a panel beside the page with its title, who made it, the prompt, the
  model, tool and skills, a heart and the button again. On a wide window it is open already
  when the publisher gave a prompt, until you close it; closing it is remembered.
- **Make it my own** copies a prompt to paste into your own agent: the page's address,
  the prompt and model it was made with, and a line for what you want different. It's in
  a page's menu, beside **Copy HTML** or **Copy markdown**, and on the panel. A page
  nobody described has it too, with the address alone.
- **Saying it:**
  - An agent passes `made` to `publish_page`, `apply_bundle_changes`, `create_from_type` or `update_page_content`.
  - `html-server put page.html --prompt "…" --model "…" --tool "…" --skill NAME --trace traces/session.html`,
    or `html-server made NAME` with the same options afterwards; with none, it prints what's said.
  - `PUT /api/artifacts/<name>/made` with JSON `{"prompt", "model", "tool", "skills", "trace"}`
    (`?v=` for an older version; `{}` takes it away). `GET /api/artifacts/<name>` answers
    `made`, and each of its `versions` has its own.

## Links between pages

Links are read from each page's latest version: wikilinks, `/pages/x`, `/x` or a relative
`x.html`. What each one means is worked out when pages change, the same way for backlinks,
a note's links and the graph beside a page, and each reader sees the links to pages they
can see. `GET /api/graph` gives the pages and links as data (`?page=<name>` for one page's
neighbourhood). The separate Graph page was removed in 0.28.0.

## Usage and activity

**Stats** (`/stats`) has four tabs: **Your pages**, **Your teams**, **Whole site** and, for
admins, **Usage & retention**. Signed in, you start on your own pages. Otherwise you start on the site.

**Your pages** shows what happened to the pages you own over the last 90 days, or the period
you pick (as JSON at `/api/stats/pages`):

- **Shared pages opened** counts pages that others can open and did. Private pages with no
  invitations are left out until someone opens their share link. So are prompts and skills
  nobody has opened in a browser, because agents read them without a page view.
- **Visits** counts each visitor once a day per page.
- **Came back** counts signed-in readers who opened the page on more than one day. Anonymous
  visitors can't be recognized from one day to the next. You see how many here; a page's
  [Activity](managing-pages.md#activity) says who.
- **Latest version** shows whether anyone has opened the version you published last.

**Needs attention** lists what to do next, each with a link to where you do it:

- Comments where someone else has the last word in an open thread.
- Shared pages at least 3 days old that nobody else has opened.
- Pages with 5 or more visits in the period and no new version or freshness check in 90 days.
- For admins, with `track-searches` on: searches that found nothing and still don't.

Your own visits are left out only when the server knows they are yours. That takes
`track-people` on and sign-in through SSO. With token sign-in, a browser opens pages
anonymously, so your visits count like anyone else's.

**Your teams** has the same report for a [team's pages](teams.md#team-stats).

**Whole site**: views over the last 30 days (with a trend line and the change from the
30 days before), pages, versions and visitor-days; views per day and uploads per week; the
popular and most edited pages, pages per tag, and recent uploads, all counted over the pages
you can see. Hover any bar for its value, or open "Show as table". **Popular** ranks pages by
visits over the last 2 weeks, or the period picked beside it (1 week to a year, or all time;
`?weeks=` takes any number up to 520). A visit counts each visitor once a day per page, so
reloading a page while you edit it doesn't make it popular; hover a page for its views too.

**API and MCP usage**, for admins, in the **Usage & retention** tab of `/stats` (and as JSON at
`/api/stats/usage`): API calls over the last 90 days by kind of client (MCP tools, the
CLI, browsers, other HTTP such as curl and scripts), per day, the most used MCP tools and
CLI commands, the busiest routes and the error rate. The page uses the admin token your
browser saved (or asks for one). The CLI and MCP label their requests with an
`X-HTML-Server-Client` header (`cli/<command>`, `mcp/<tool>`), since MCP runs on your
machine and calls the API like any client. Pick 30 days, 90 days, 1 year or all time; longer
periods show weekly or monthly bars. The JSON covers 30 days unless you pass `?days=`.
Each `/api` request is kept for 90 days as its route's
pattern, client, status and user (never its query string, body or token), then folded into
daily totals per client, tool or command and route, which are kept indefinitely.
With `track-people` on, the server also keeps daily totals by user. MCP calls
that fail on your machine before reaching the server (not signed in, server down) aren't
counted.

**Unique users and retention** appear under **Usage & retention** on `/stats` for admins. Activity includes
signed-in API calls and page views recorded with an account. Anonymous visitor IDs change
daily and never count toward these metrics. All dates use the server's time zone.

- **Unique users** counts each account once in the selected period, including today,
  across all clients and pages. In `/api/stats/usage`, this is `totals.unique_users`.
  The existing `totals.users` counts API callers in the detailed records only.
- **Period retention** is the share of users active in the previous equal-length period
  who were active again in the selected period. If 6 of the 10 users from the previous
  30 days returned in the last 30 days, retention is 60%, regardless of how many new
  users arrived. `retention.period` includes both date ranges, the counts and the rate.
  All time has no previous period, so `retention.period` is `null`.
- **Day 1, 7 and 30** measure returns on those exact days after each account's first
  recorded activity (day 0). Each row includes users whose return date fell in the last
  selected number of **complete** days, ending yesterday. For example, with 30 days
  selected, Day 30 covers users first seen 31 to 60 days ago. All time includes every
  completed return date. Hover or focus a row to see when those users were first active.
  `retention.by_day` includes those dates, the eligible and returning user counts and
  the rate for each day.
- **Retention by cohort** groups users by the day, week or month of their first
  recorded activity. Read across a row to see what share of that group returned
  in each later period. For example, Week 2 counts users active two calendar weeks
  after their first week, even if they skipped Week 1. Weeks start on Monday.
  The grid shows up to the last 31 complete periods within the selected range.
  A blank cell means the period hasn't ended. A measured zero displays as 0%.
  **All cohorts** pools the users eligible for each column, so larger groups
  carry more weight. Hover a cell or use the arrow keys to see dates and counts.

The JSON under `retention.cohorts` has `day`, `week` and `month` arrays, oldest first.
Each row has a `start`, `end`, `users` and `retained` counts by period. For example,
`retained[2] / users` gives the rate in the third column (period 2). Counts stop
at the last complete period. A period without new users has an empty `retained`
array and no row in the chart.

Rates in JSON are fractions from 0 to 1. A dash (`null`) means no eligible users.
Results reflect the history still available. By default only recent API calls identify
users. Turn on `track-people` to include signed-in page views and keep per-user API
history beyond 90 days. Earlier anonymous records cannot be linked to accounts.

**People** lists active accounts, busiest first, with API calls by client, errors, pages
uploaded, pages viewed, views and last activity. **Pages uploaded** counts each page once
per person in the selected period. If two people upload versions of the same page, both
get credit. The count comes from version history and works even with `track-people` off.

Select a name to see totals, recently viewed pages and frequently used MCP tools and CLI
commands. The upload count is available as `people[].pages_uploaded` in `/api/stats/usage`
and `totals.pages_uploaded` in `/api/stats/usage/people/NAME`. Pages the admin can't see
contribute to counts without revealing their names. To record who views each page, run

```bash
html-server config track-people on
```

From then on a view made while signed in also records who made it, kept as long as the view
(for good), and each person's API calls are kept as daily totals once their details pass the
90 days. Anonymous visitors stay anonymous. Each page's [Activity](managing-pages.md#activity) then
names its signed-in viewers. Each user's Account page says that it's on.
`config track-people off` stops recording; what was recorded stays.

**Searches**, in the same section, once it's turned on: what was searched for most, and the
searches that found nothing, which is the list of what people look for here and don't find.
Each links to the search itself, to see what it finds now; as JSON it's `searches` in
`/api/stats/usage`.

```bash
html-server config track-searches on
```

From then on the server counts each search made in the search box, with `html-server
search`, over MCP or by `/api/search`: the words, the day, and whether any page was found.
Not who searched, from what address or at what time, so a search can't be traced to a
person; still, the words themselves are kept, and admins read them. Typing in the search
box counts once, as the search it ended on, and reading on through the results (`&offset=`)
isn't another search. The counts are kept 90 days, then deleted. Each user's Account page
says that it's on. `config track-searches off` stops counting; what was counted stays until
it is 90 days old. On Cloudflare, see [Cloudflare](cloudflare.md#counting-searches).

## Gallery and docs

**Gallery** (`/gallery`) shows the example pages that ship in this package's `gallery/`
folder, read-only, so every install has them and they never mix with your own. In a browser
tab an example opened from its card shows on its own, with nothing of the site's around it; opened from the sidebar or
search, or with `?frame=1`, it sits in the site's frame.
Sixteen of them show the skills of [effective-html](https://github.com/plannotator/effective-html),
two per skill: filter by **Effective HTML**, or open them from the table on **About**. To make
one your own, copy it and `html-server put` it.

**Docs** (`/docs`) covers the browser and the command line, and links to the rest. The sidebar
lists every docs page in place of your artifacts.

- **Connect your agent** (`/docs/mcp`) has the MCP setup, prompts to try and every tool.
- **Use the API** (`/docs/api`, also `/api`) has a quickstart, the rules and every endpoint.
  Under **Tools** and **Endpoints**, choose a topic to jump to its sortable table. The server
  generates the tables from the tool definitions and route list.
- **The guide** (`/docs/guide/<name>`) is these pages, for the version the server runs.

**Searching the docs.** ⌘K finds sections of the docs as well as artifacts, marked **Docs**, and
opens them at the heading. Docs come first when you search from a docs page. Agents use
`search_docs` over MCP, or `GET /api/docs/search?q=`.

Use **Copy markdown** for a page's source, or add `.md` to its address. `/docs.md` has the
command line, MCP and API reference in one file, and links to the guide.
