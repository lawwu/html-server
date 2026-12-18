# What HTML Server can learn from Simon Willison’s projects

December 17, 2026. I screened [Willison’s release index](https://github.com/simonw/simonw/blob/main/releases.md) (417 projects at the time) and [his GitHub repositories](https://github.com/simonw?tab=repositories), then followed the most relevant projects into code, demos and his accounts of using them. Some are collaborations under the Datasette organization. The comparison includes [unreleased work](../../CHANGELOG.md#unreleased) on top of [`ce3462d`](https://github.com/lawwu/html-server/tree/ce3462d738ca2b85ef8ef86b437b62a81ed245d7). The measurements describe that checkout. Local links point to the corresponding files after the port to main. The proposal sections below preserve the original prioritization.

**I prioritized a Claims tab in Review.** When I changed one rule in the churn demo, 196 fewer customers qualified for the pilot. HTML Server already stores almost everything a reviewer needs to explain why. Willison’s work on tracking individual street trees suggests how to present the answer.

| Priority | What to borrow | First useful release |
| --- | --- | --- |
| 1 · Analytical review | [csv-diff](https://github.com/simonw/csv-diff) and [git-history](https://github.com/simonw/git-history) | Compare claim IDs across two versions and link to the affected decision. |
| 2 · Everyday sharing | [Datasette Apps](https://github.com/datasette/datasette-apps/releases/tag/0.4a0) and [Tools](https://tools.simonwillison.net/) | Keep the selected view when a reader copies a version link. |
| 3 · Agent editing | [datasette-agent-edit](https://github.com/datasette/datasette-agent-edit) | Let an agent repair one line of a long report in one guarded revision. |
| 4 · Report creation | [datasette-charts](https://github.com/datasette/datasette-charts) | Turn a selected finding into a reviewable claim at export. |

This order favors the [analytical reports and review features](../../guide/versions.md#compare-report-claims) in this checkout. For a collection used mainly for small interactive tools, ship the second item first.

## What changed after the initial experiments

The measurements below describe the starting point. The follow-up implementation is in this checkout. The newer page bar on main already forwards ordinary fragments. The new opt-in contract adds filtering, copying, pinning and restoration for declared state.

- [Claims in Review](../../src/claim-diff.js) separated four changed claims from five with changed inputs in the two rebuilt churn reports. The pilot count changed from 749 to 553, a decrease of 196. Changing the shared Python file left the recorded overall rate at 6.9%. The [CLI regression test](../../test/cli.test.js) covers that distinction.
- [Copy this view](../../public/page-view.js) restored rule 7 on reload and Back, including a separate signed-in private page check. The [threshold test](../../test/browser.check.js) recovered both controls, 75% precision and 60% recall after a newer version shipped.
- The [bike report test](../../test/mcp.test.js) ran the actual sample and exporter through MCP. At this check the generated HTML with rows was 207,801 UTF-16 code units. A title edit preserved every other byte. The test compares content instead of relying on the template staying that length.
- [Publish a finding](../../test/analysis.check.js) kept the selected correlation and sample size while excluding search text and labels. [Remix](../../test/browser.check.js) created a private copy with the example digest and refused to replace a page.
- The [Datasette Apps follow-up](datasette-apps.md) ranks five further ideas, starting with a preview of the history an audience change would expose.

## Compare what the report claims

Willison used `TreeID` to describe how [one San Francisco street tree’s recorded address changed](https://simonwillison.net/2019/Mar/13/tree-history/). [csv-diff’s comparison function](https://github.com/simonw/csv-diff/blob/main/csv_diff/__init__.py#L55-L108) matches records by key and reports field changes. [git-history](https://github.com/simonw/git-history#track-the-history-of-individual-items-using-ids) follows a keyed item across many snapshots. HTML Server already gives each claim a [stable ID](../../guide/versions.md#compare-report-claims).

**I tested the idea on two real builds of the synthetic churn report.** In a temporary copy I changed the pilot cutoff and matching labels from 25% to 30%, rebuilt both versions and held the run timestamp constant for comparison. The November input fingerprints matched. I published them to an in-memory HTML Server and requested both diffs. The original report was a separate local example. The [CLI test](../../test/cli.test.js) reproduces the key comparison with a small fixture.

| What a reviewer needs to know | v1 | v2 |
| --- | ---: | ---: |
| Minimum risk for outreach | 25% | 30% |
| Eligible customers | 749 | 553 |
| Eligible group’s share of expected cancellations | 35.7% | 29.5% |
| Overall predicted churn across 12,480 customers | 6.9% | 6.9% |

The default diff returned HTTP 200 with **zero characters**. The source diff returned **17,042 characters**, including 66 added or removed lines. The report draws its numbers from a JSON script, which the [visible-text extractor](../../src/text.js) drops. [Visual comparison](../../guide/versions.md) lets someone spot the numbers. A claims view could put the eligibility rule next to its consequences.

**First release.** Add a proposed `?of=claims` to the [existing diff endpoint](../../src/server.js), behind the same read check. In [compareVersions](../../src/comparison.js), extract a size-limited, unambiguous v1 manifest from each stored source without running the page. Plain uploads can bypass the [authoring checks](../../src/evidence.js). Treat absent, ambiguous or malformed evidence as “comparison unavailable” and leave the other views intact.

- Merge defaults the way the [viewer](../../public/show-work.js) does. Match IDs within this page. Show additions and removals, changes to values or results, changes to definitions, filters or code, and changes to inputs. Collapse run metadata. A renamed ID appears as a removal and an addition.
- Use `dependsOn` to show which recommendations rely on a changed input. Label an unchanged dependent as “input changed” and link to [its existing thread](../../public/review.js) at `/review/churn.html?v=2&claim=pilot`. Leave prior comments on their original versions. The graph records the author’s account of dependencies and cannot establish causation.
- Start with exact field differences. The example above uses the generator’s named fields. Only calculate deltas for compatible typed values. For arbitrary result objects show changed fields, and never guess units from a string. A later “History of this claim” could follow `high` across releases.

**Acceptance test.** The two builds must flag the changed `high` rule, show the new `pilot` result, and keep the overall rate unchanged. Reordering JSON keys or changing only the run time must leave the substantive comparison empty. A reader who loses access must also lose this diff.

**Make the test double as the demo.** Willison [used Datasette’s test fixtures for its live demo](https://simonwillison.net/2018/Oct/4/datasette-ideas/) and later [shared paired Datasette Lite links to reproduce a pagination bug and its fix](https://simonwillison.net/2026/nov/17/datasette-lite/). Use the two synthetic reports as fixtures for [browser tests](../../test/browser.check.js) and a read-only “Compare two reports” example on the [static docs site](../../scripts/build-site.js). That gives a new user a real decision to review before they have an account or a second version.

## Share the exact view of a tool

**Start with a link that opens the right rule.** I published [Rules of ML](../../gallery/rules-of-ml.html) as `rules.html` on an isolated local server and checked it in Chromium. Opening `/pages/rules.html?v=1#rule-7` left the iframe’s fragment empty. The workaround then was `/pages/rules.html?v=1&raw=1#rule-7`, which focused and highlighted rule 7. The earlier [frame template](../../src/pages.js) builds its inner URL from the page name, version and embed flag. [In-page links](../../public/in-page-links.js) update the inner document.

Willison’s [icon editor](https://github.com/simonw/tools/blob/main/icon-editor.html#L534-L597) puts the palette and pixels in the URL fragment. [URL Map](https://github.com/simonw/url-map#parameters) accepts a center, zoom and repeated markers, so a link can describe a specific map. The closest implementation is [Datasette Apps](https://github.com/datasette/datasette-apps#fragment-urls-and-links-between-apps). Its iframe sees the fragment before its first script runs, changes travel in both directions, and Back and Forward work. Apps can even advertise supported links in a short JSON manifest.

1. Pass an opted-in page’s fragment into its initial iframe URL. Test the example above, reloads, ordinary heading links and Back. Keep unrelated query parameters out of the frame.
2. Add **Copy this view** to the trusted toolbar. Pin the iframe and copied link to the same version. As a test, I set the [precision and recall example](../../gallery/precision-recall-threshold.html) to 0.70 with a missed spam message costing twice a false alarm. Chromium showed 75% precision and 60% recall. A proposed link like `/pages/spam.html?v=3#threshold=0.70&cost=2` should reproduce both controls and those numbers in another browser after v4 ships.
3. Use the [existing MessageChannel pattern](../../public/page-view.js) to request a small, validated set of declared values on click. The parent constructs the URL. Leave out private share tokens, arbitrary form contents and dataset rows. Incoming values should only select a view. Keep the [sandbox](../../guide/design.md#the-sandbox) intact.

The unusual part of [Datasette Apps 0.4a0](https://github.com/datasette/datasette-apps/releases/tag/0.4a0) is discovery. Its [manifest parser](https://github.com/datasette/datasette-apps/blob/main/datasette_apps/links.py) accepts bounded fragment templates. An agent can then find views it can link to. Once copying a view works, let a tool declare `#rule-{number}` and expose the allowed templates in [get_page](../../src/mcp.js). A note-writing agent could link directly to rule 7 without guessing the URL or reading the tool’s JavaScript. Keep discovery limited to readable pages and never send a private catalog to an artifact.

## Let an agent fix one line of a large report

I ran the [built-in bike sample](../../public/analysis.js) through [reportFile](../../public/report-file.js) as `bike.html`, published both outputs on an isolated in-memory server and called the actual [MCP handlers](../../src/mcp.js). The 1,284-row summary was 99,878 characters long by JavaScript’s `string.length`. With **Include raw data** it reached 206,672. [get_page](../../src/mcp.js) returned the first 200,000 with `truncated: true`. The [feedback prompt](../../public/comments.js) correctly tells the agent to stop there. Even this small demo reaches the limit.

Willison’s [datasette-agent-edit](https://github.com/datasette/datasette-agent-edit#what-the-tools-do) provides range reads and requires an exact, unique match for each replacement. A [batch of edits](https://github.com/datasette/datasette-agent-edit/blob/main/datasette_agent_edit/operations.py) either finishes in full or fails.

**Adapt it in the local MCP process first.** [readPage](../../src/manage.js) already downloads the complete source before MCP truncates it. Add a bounded read around a literal search term, with offsets for long lines. The sample has 102,217 characters on one line. Let a proposed `patch_page` take the exact name, required `base_version` and a list of literal replacements. Apply them in memory, show a preview, and submit the full result once through the existing upload path. Keep the [server’s permission and stale-version checks](../../src/store.js). This saves model context while still transferring the entire file between client and server.

Start with standalone UTF-8 HTML. Test a title correction with the data block byte-for-byte intact. A repeated match, missing second match, or concurrent v3 must save nothing. Return the new visual comparison link on success. Update the feedback instructions to use this path only when the client supports it.

## Publish a finding from the data explorer

[Datasette Charts](https://github.com/datasette/datasette-charts#usage) ranks chart suggestions, explains the choice and lets authors edit the same [chart specification](https://github.com/datasette/datasette-charts/blob/main/spec.md) used for suggestions. It also exposes the underlying query. The most useful part for HTML Server is preserving a chosen calculation as something readers can inspect.

**Try “Include as evidence” on one relationship.** On the bike sample the [local profiler](../../public/profile.js) returned Pearson’s *r* = 0.8552 for distance and duration, with 1,284 complete pairs. The [summary snapshot](../../public/profile.js) already retains both values. The [exporter](../../public/report-file.js) writes `report-data` and currently supplies no `show-work` claim. Emit a stable ID, the column names, the complete-pair rule, sample size and unrounded result. Bind it to the chart so readers can comment and the next upload can be compared. Describe a correlation as an association.

Construct this only from the approved summary. Do not restore search terms, excluded labels or point data through evidence. Use the [existing privacy test](../../test/analysis.check.js) on the entire output, including its new manifest. A summary reader should be able to understand the method while the source rows stay on the author’s machine.

## Find examples by the APIs they use

I joined the live [tool catalog](https://tools.simonwillison.net/tools.json) and [tag index](https://tools.simonwillison.net/tags.json) by slug on December 17. Of 248 tools, 40 had the `url-hash` tag, 42 had `url-search-params` and 15 had both. That gives **67 distinct tools (27%)** with a match for either pattern. Another useful signal was `localstorage` on 42 tools. These are [static code matches](https://simonwillison.net/2026/nov/11/tools-tags/). They cannot say how many tools need deep links or would fail in a sandbox.

[Willison’s classifier](https://github.com/simonw/tools/blob/main/build_tags.py#L463-L518) parses scripts and inline event handlers, recognizes CDN libraries and infers external services. His [index](https://tools.simonwillison.net/) lets a reader browse those groups. HTML Server already [extracts prose from scripts](../../src/text.js) and [indexes author categories](../../src/store.js). Keep detected features separate from manual tags.

**Start at upload.** Show a browser compatibility note when code references storage or downloads that the current sandbox blocks. For example, the [agentic ML gallery page](../../gallery/agentic-ml-plugin.html) catches storage errors and falls back to its initial selection. Warn that the selected tab may reset. Use a page that only mentions `localStorage` in prose as a negative test. Later let readers filter for examples like “Canvas + drag and drop” and see which versions reference an external CDN. Compute counts only over pages the reader can open.

**Then show what actually failed.** [Datasette Apps](https://github.com/datasette/datasette-apps#sandboxed-apps) catches script, resource and policy errors in a collapsible panel. Its [agent can also check an app](https://simonwillison.net/2026/aug/1/datasette-apps/). Try a small diagnostics drawer on the author’s preview with error category, filename and line number. Strip query strings and keep the events local and short-lived. A reviewer could select a diagnostic to include with feedback. Treat messages from the frame as untrusted. A broken chart should be easy to report without sharing an entire console log.

## Turn a working example into a private draft

Willison [built PyPI Changelog by starting from his package explorer](https://simonwillison.net/2025/Dec/10/html-tools/). His [colophon](https://tools.simonwillison.net/colophon) pairs descriptions with commit histories and transcript links. His [documentation generator](https://simonwillison.net/2025/Mar/13/tools-colophon/) records which commit each description covers. That last detail is useful even without generating any text.

**Try “Use as a starting point” on one gallery example.** The [gallery already holds the original bytes](../../src/examples.js), while [Copy HTML](../../src/pages.js) on published pages reads a specific version. Open the source in a plain text box, accept pasted HTML from a coding assistant, then let the author preview and publish a private copy under a fresh name. Reuse the [report publisher’s separate sandboxed preview and `base=0` creation check](../../public/report-publish.js). Record the gallery filename and source digest so the author can find the starting point later. Keep prompts and transcripts optional. For published pages, start with the owner’s standalone files. Copying only a bundled site’s entry page would lose [its other files](../../guide/pages.md#publish-a-folder-as-one-site).

**Add Gist import only if people already share examples that way.** Willison’s [Gist Host fork](https://simonwillison.net/2026/Jan/1/gisthost/) handles links modified by email trackers and [retrieves the full file when GitHub truncates the API response](https://github.com/gisthost/gisthost.github.io/blob/main/index.html#L169-L219). Fetch one selected public HTML file in the browser, show its source first, and use the same draft workflow. Run imported code only on explicit preview inside the sandbox. Save the reviewed bytes so editing the Gist tomorrow leaves today’s version unchanged.

## Attach a demonstration to a version

In [Showboat and Rodney](https://simonwillison.net/2026/Feb/10/showboat-and-rodney/), an agent records commentary, commands, outputs and screenshots in a readable document. [Showboat](https://github.com/simonw/showboat#verifying) can rerun the commands and compare results. [datasette-showboat](https://simonwillison.net/2026/Feb/17/chartroom-and-datasette-showboat/) receives the document in pieces so a person can follow along. The [remote protocol](https://github.com/simonw/showboat#remote-document-streaming) includes a way to pop the last step, and delivery errors can leave gaps.

**Use the finished demo first.** Have the publishing agent run a local check, then attach the reviewed Markdown as an existing [evidence text snapshot](../../public/show-work.schema.json) on the appropriate claim. A useful first example is “Set the threshold to 0.70, confirm precision and recall, then repeat on mobile.” Supply the tested source digest and viewport. Keep checks in the author’s environment. HTML Server should display the record as author-supplied evidence and never run submitted commands. [Willison notes](https://simonwillison.net/2026/Feb/10/showboat-and-rodney/) that an agent can also edit the record by hand.

If people need to watch long runs, try a private, expiring draft keyed by the Showboat document ID. Finish with one explicit publish of the complete file. Turning each intermediate step into a permanent version would crowd [History and Needs my review](../../guide/versions.md).

## Smaller ideas and where to stop

| Idea | What to try here |
| --- | --- |
| Carry original dates through sync | [Willison’s TIL builder](https://github.com/simonw/til/blob/main/build_database.py) follows renames with Git to recover creation and update dates. [Sync](../../src/sync.js) already reads a commit subject. Optionally retain authored dates separately from upload dates so importing years of notes preserves their chronology. Handle shallow clones as incomplete history. |
| Follow a collection | [datasette-atom](https://github.com/simonw/datasette-atom) turns a query into a feed. Offer an Atom link for public tags and folders on deployments with anonymous reads. Use a stable page ID plus version as the entry identity. Link to the pinned page and its changes. Use the anonymous reader’s permissions even when the person copying the link is signed in. [Current list filters](../../guide/api.md) |
| Give shared links a visual preview | [Willison’s TIL cards](https://til.simonwillison.net/shot-scraper/social-media-cards) use [shot-scraper](https://github.com/simonw/shot-scraper) on a purpose-built template. Start with a trusted title, description and version card for the [existing public preview](../../src/page-delivery.js). Avoid starting a browser on arbitrary uploads in the request handler. |
| Add a disclosure check | [scan-for-secrets](https://github.com/simonw/scan-for-secrets) searches for supplied secret values and common encodings. Offer a local preflight for author-selected values across the final HTML, evidence files and bundle text. Report only the affected paths. Flag unscanned files and remind authors that [older versions remain accessible](../../guide/versions.md). |

**Keep the app sandbox narrow.** The closest peer, [Datasette Apps](https://simonwillison.net/2026/jun/18/datasette-apps/), can broker database access because it combines [app-specific grants and user permissions](https://github.com/datasette/datasette-apps#data-access) with [network restrictions](https://github.com/datasette/datasette-apps/blob/main/datasette_apps/csp.py). HTML Server’s [default sandbox](../../guide/design.md#the-sandbox) has a different contract. Preserve the distinction between being allowed to view a page and allowing its scripts to read other content.

For richer interaction between summary and full row export, borrow a smaller idea from the [drilldown cube experiment in Willison’s research repo](https://github.com/simonw/research/tree/main/http-range-drilldown-cubes), explicitly labeled AI-generated. Precompute only an author-approved set of grouped counts in the browser. A bike report could switch between weekly and monthly totals without carrying trip records. Preview every group before publication because small groups and differences between totals can still reveal information. A compact JSON snapshot would test the idea within [current upload limits](../../guide/pages.md#publish-a-folder-as-one-site).
