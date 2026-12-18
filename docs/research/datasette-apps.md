# Five more ideas from Datasette Apps

December 17, 2026. I reviewed [Datasette Apps 0.4a0](https://github.com/datasette/datasette-apps/releases/tag/0.4a0), a prerelease, against HTML Server’s working tree on [`ce3462d`](https://github.com/lawwu/html-server/tree/ce3462d738ca2b85ef8ef86b437b62a81ed245d7). The [earlier review](simon-willison.md) covers sharing a view, advertising links and reporting script errors. Here I followed the [authoring and sharing workflow](https://datasette.io/blog/2026/datasette-apps/) into the plugin’s source and tests. The experiments below ran locally on HTML Server with synthetic data.

**Start by showing owners what will become public.** I replaced a private report containing 1,284 trips with a summary and made the page public. An anonymous reader could still download every trip in v1. That follows HTML Server’s [page-wide visibility rules](../../guide/managing-pages.md#change-page-visibility). The decision an owner faces is whether to share the whole history or just the finished report.

| Priority | First useful release | Estimated effort |
| --- | --- | --- |
| 1 · Sharing | Show the versions and comments an audience change will expose. | Medium · one owner-only read and CLI/MCP integration |
| 2 · Authoring | Copy a chart prompt with invented sample values for selected field types. | Small · browser only |
| 3 · Browsing | Restrict remote resources in automatic card previews. | Medium · two rendering paths and browser tests |
| 4 · Review | Attach another report as a reference that respects each reader’s access. | Larger · storage, authorization, comments and feedback |
| 5 · Returning to work | Expose the existing personal pin action on cards. | Small · the page menu already supports this |

## 1. Preview the change in audience

Datasette Apps shows [before and after values for privacy, data and network settings](https://github.com/datasette/datasette-apps/blob/0.4a0/datasette_apps/views.py#L246-L281) separately from the [HTML diff](https://github.com/datasette/datasette-apps/blob/0.4a0/datasette_apps/templates/app_revision.html#L39-L74). A [privacy-only revision](https://github.com/datasette/datasette-apps/blob/0.4a0/tests/test_registry.py#L259-L307) records the changed field without duplicating HTML. Its agent also [previews new write-query grants](https://github.com/datasette/datasette-apps/blob/0.4a0/datasette_apps/agent_tools.py#L303-L382). The [tests](https://github.com/datasette/datasette-apps/blob/0.4a0/tests/test_stored_query_agent_tools.py#L122-L193) check that the entire request stays unsaved while the user decides. Applying that pattern to visibility is my proposal.

**What I measured.** I passed the [bike sample](../../public/analysis.js) through the [profiler](../../public/profile.js) and [report exporter](../../public/report-file.js) twice. On an in-memory SQLite server without SSO, I uploaded both files as `bike.html`, added one review comment, and used the [visibility endpoint](../../src/server.js) twice. These are unauthenticated GETs under `/api/artifacts/bike.html`.

| Request | Private | Public | Private again |
| --- | --- | --- | --- |
| `/versions/1` | 404 | 200 · 1,284 rows including `T-10001` | 404 |
| `/versions/2` | 404 | 200 · summary, no row table | 404 |
| `/comments` | 404 | 200 · the review comment | 404 |

The latest version stayed at v2. Both [source](../../src/store.js) and [comments](../../src/store.js) check access to the page. The [report publisher](../../public/report-publish.js) already tells authors to keep the existing visibility or choose another name when uploading. The separate [CLI](../../src/cli.js) and [MCP visibility command](../../src/mcp.js) are good places to explain the full consequence.

**First release.** Give the owner a read-only preview such as `html-server visibility bike.html public --preview`. Return the same summary to MCP. For this case show “Anyone who can browse this server will be able to read 2 versions and 1 comment. v1 contains a report table with 1,284 rows.” Provide a link to History. Count all versions and comments. Inspect only bounded, recognizable `report-data` blocks without executing HTML. Label everything else **Unchecked**, including bundles and older versions beyond the scan budget. A summary can itself contain [sensitive extrema or column names](../../guide/pages.md#explore-a-dataset).

If the author wants just the summary, offer **Publish under a new name** in the data explorer. Regenerate from the summary snapshot, preview it and create with `base=0`. Keep the original private. Copying the latest arbitrary HTML would give no assurance about embedded data.

**Acceptance test.** The preview performs no write. The separate summary starts at v1 with no prior comments and no trip IDs. A subsequent visibility change based on the preview must recheck ownership and reject a stale preview if a version or comment was added. Cover both [direct visibility changes](../../src/store.js) and [uploads that change visibility](../../src/store.js). Later, record audience changes alongside [Moves in History](../../src/pages.js) for the owner. Keep content version numbers and [review status](../../src/permissions.js) independent of those events.

## 2. Give a coding assistant the shape of a chart

Datasette’s [copyable prompt](https://github.com/datasette/datasette-apps/blob/0.4a0/datasette_apps/templates/_llm_prompt.html#L147-L204) reflects unsaved selections and the current HTML. Its [starter template](https://github.com/datasette/datasette-apps/blob/0.4a0/datasette_apps/templates/app_create.html#L354-L405) updates until the author starts editing. Its [schema builder](https://github.com/datasette/datasette-apps/blob/0.4a0/datasette_apps/prompt.py#L8-L37) and [hidden-schema test](https://github.com/datasette/datasette-apps/blob/0.4a0/tests/test_llm_prompt.py#L162-L174) illustrate a useful principle. Choose what may enter the prompt before constructing it.

HTML Server already has a [general evidence prompt](../../src/evidence.js). Add **Copy chart prompt** to the [local data explorer](../../public/analysis.js). For the bike sample I selected distance and duration, which the [profile](../../public/profile.js) classified as number and integer. A proposed prompt could read like this.

> Build a single-file HTML scatterplot. Use the fictitious pairs `[[1.5,7],[2.0,9],[3.5,12]]` for X (number) and Y (integer). Label the chart “Example data”. Include an accessible table. Use inline CSS and JavaScript. Keep all inputs in one JSON block.

Generate the pairs from a fixed example library. Let authors inspect the prompt, opt into original field names individually and copy it to any chat. Keep the real dataset in the [local worker](../../public/analysis-worker.js). An author can try a layout before deciding what analysis to disclose. The first release ends at a mockup. Never feed the original rows to generated code automatically.

**Acceptance test.** Switch fields and datasets, then check the preview and clipboard. Extend the [summary privacy fixture](../../test/analysis.check.js) with distinctive headers, filename, filters, extreme values and text labels. None should appear by default. Changing only the real values while preserving field types should produce the same prompt.

## 3. Limit what a thumbnail loads

Datasette Apps [starts with restrictive resource rules](https://github.com/datasette/datasette-apps/blob/0.4a0/datasette_apps/csp.py#L7-L11) and [adds selected origins](https://github.com/datasette/datasette-apps/blob/0.4a0/datasette_apps/csp.py#L104-L114). Its [browser tests](https://github.com/datasette/datasette-apps/blob/0.4a0/tests/test_playwright.py#L1047-L1101) check which requests reach a separate server. HTML Server’s [cards](../../src/pages.js) load live iframes as readers browse. Their [preview policy](../../src/config.js) permits scripts in a sandbox and sets no resource allow-list.

**What I measured.** In isolated Chromium 158 I replayed the `?preview=1` responses for all 35 [bundled examples](../../gallery/) in iframes. I repeated the run with the sandbox retained, [`default-src 'none'`](https://www.w3.org/TR/CSP3/#directive-default-src), inline scripts and styles, `data:` and `blob:` images and `form-action 'none'`. In both runs all 35 showed nonempty body text with no observed page errors. A separate test card tried to load an external image only under the current policy. Playwright intercepted and canceled it locally. This checked initial rendering, with no visual comparison or interaction tests.

**First release.** Try the stricter policy on automatic card previews only. For a site that needs supporting files or a CDN, offer a title card with **Open page**. Keep ordinary pages and [side-by-side comparisons](../../public/compare.js) unchanged. Both currently share parts of the [delivery code](../../src/page-delivery.js).

**Acceptance test.** Intercept requests for an image, script, stylesheet and fetch while scrolling the list. Check both ordinary iframe URLs and [private previews](../../public/gallery.js). The [saved-token path](../../public/private-frame.js) reconstructs a sandbox with `srcdoc` and loses the other response directives. A header-only change would miss it. Use a static card there until the same rules apply before any authored markup loads. Describe the feature as limiting automatic resource loads. [CSP fetch directives](https://www.w3.org/TR/CSP3/#directive-default-src) alone cannot guarantee that arbitrary scripts stay offline.

## 4. Attach a report to a review comment

Datasette Agent users can [mention an app by typing `#`](https://github.com/datasette/datasette-apps/blob/0.4a0/README.md#tagging-apps-in-datasette-agent). The [resolver](https://github.com/datasette/datasette-apps/blob/0.4a0/datasette_apps/agent_references.py#L23-L64) rechecks the reference and supplies a URL and edit context. [Tests cover private, deleted and invented IDs](https://github.com/datasette/datasette-apps/blob/0.4a0/tests/test_agent_references.py#L94-L121).

I tested two commenters on a private `roadmap.md`. Alice could open `staffing.html`. Bob got 404. When Alice pasted `/review/staffing.html?v=1` into her comment, both received that path in [open feedback](../../public/comments.js). That’s ordinary [comment text](../../public/review.js), which everyone reading the thread can see.

**First release.** Offer **Reference a page** next to the comment box. Search through the [signed-in viewer’s catalog](../../src/server.js). Store a separate page ID and version alongside the comment. Resolve the target for each reader on display and again when generating feedback. Alice sees a link to v1. Bob gets no target title, path or ID. Give agents only the reference as context and keep the original page as the sole edit target. Explain that text a reviewer types manually remains visible.

**Acceptance test.** Move the target, revoke Alice’s access, then purge and recreate it under the same name. The reference should follow the move, disappear after revocation and never attach to the replacement. Keep references out of [sandboxed page content](../../src/page-delivery.js).

## 5. Save personal shortcuts

Datasette [stores pins by account](https://github.com/datasette/datasette-apps/blob/0.4a0/datasette_apps/registry.py#L793-L844) and [tests its three recent homepage shortcuts](https://github.com/datasette/datasette-apps/blob/0.4a0/tests/test_pins_homepage.py#L55-L80). HTML Server’s [Featured action](../../src/store.js) changes the page’s placement for everyone who can see it.

**Update after checking main.** HTML Server already has [Pin for me](../../guide/site.md) and **Pinned by you**. Reuse that list. The useful remaining idea is a direct shortcut on each card, with the existing review indicator.

**Acceptance test.** Save four pages and revoke access to the newest. Datasette’s [homepage code](https://github.com/datasette/datasette-apps/blob/0.4a0/datasette_apps/views.py#L806-L816) takes three candidates before checking access. Apply HTML Server’s [active-page filter](../../src/permissions.js) before ordering, counting and limiting so the other three still appear. Another account should see neither the shortcuts nor their count.
