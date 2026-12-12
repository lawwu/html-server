# Knowledge bundles (Open Knowledge Format)

The [Open Knowledge Format](https://okf.md/) (OKF) is a folder of Markdown files with YAML
frontmatter: one file per *concept* (a table, a metric, a playbook), linked to each other
with ordinary Markdown links. HTML Server reads a bundle as one, so a data catalog exported
as OKF can be browsed here: by folder, by type, by search, and along its links. It follows
[version 0.3 of the specification](https://github.com/open-knowledge-format/open-knowledge-format/blob/main/SPEC.md).

```bash
html-server sync ~/catalog --folder catalog --prune    # the bundle, under /catalog/
```

[`sync`](sync.md) recognises a bundle by its root `index.md`, whose frontmatter declares
`okf_version`. For a bundle that doesn't say, add `--okf`. To return to ordinary folder
listings, remove the declaration and sync without `--okf`. Changing membership
creates a version of each affected page, even when its bytes are unchanged.
Use `--dry-run` to see the affected files first.

```markdown
---
type: BigQuery Table
title: Customer Orders
description: One row per completed customer order across all channels.
resource: https://console.cloud.google.com/bigquery?p=acme&d=sales&t=orders
tags: [sales, orders]
generated: { by: odcl/0.6.0, at: "2026-11-02T08:00:00Z" }
verified: { by: "human:ahormati", at: "2026-11-05T09:00:00Z" }
---

Joined to [customers](customers.md) on `customer_id`. Part of the [sales dataset](/datasets/sales.md).
```

## What a concept gets

A note whose frontmatter names a `type` is a concept, in a bundle or not (a note you `put`
by hand counts too).

- **Type.** Shown as a badge on the page, on its card, in search results and in hover
  previews. It is a filter: the badge goes to every page of that type, a folder and the home
  page offer the types in use as chips, and `?concept_type=` narrows `/api/artifacts` and
  `/api/search` (`html-server search --concept-type`, `concept_type` on the MCP tool
  `search_pages`). Any type is accepted; none is special.
- **Description.** Under the title, on the card, as the search result's text when the words
  matched elsewhere, first in the hover preview, and in the search index.
- **Resource.** A web address is a link; anything else (`bigquery://…`) is shown as written.
- **Trust.** *Human-reviewed*, *Machine-confirmed* or *Unverified*, worked out from
  `verified` and `generated` as the specification says: only a check made at or after the
  last change counts, and only a `human:` actor is a person. Older checks are listed as
  made before the last change.
- **Status and staleness.** `status: draft` or `deprecated` is a badge (any other value is
  shown as written), `superseded_by` links to the replacement, and a page past its
  `stale_after` says *Stale since*. A `stale_after` that can't be read as a date is said
  to be unreadable, never taken as fresh.
- **Sources.** Listed with their links, author, use count and date. A footnote whose label
  is a source's `id` (`[^ga4-schema]`) links to that source.
- **Title.** From `title`, else the note's first heading, else its file name.
- **Tags.** A list, or one tag written alone (never split at commas).

Unknown keys, such as `x-acme-owner`, are kept in the note's source and otherwise left alone.
A concept with only a `type` is complete; nothing is ever refused for what it lacks.

## Links, backlinks and the graph

- A link without a leading `/` is read from the folder of the file it is in
  (`customers.md`, `../datasets/sales.md`).
- A link with a leading `/` is read from the top of the bundle, wherever the bundle is
  published: with `--folder catalog`, `/tables/orders.md` is the page
  `/catalog/tables/orders.md`. This holds for any synced folder, not only bundles.
- Both count as backlinks and as edges of the [graph](site.md), and so do the path fields
  `superseded_by` and a source's `resource` when they name a concept.
- A link to a concept nobody has written is not an error. It goes where the page would be.
- In a bundle, only concepts link. A link from or to `index.md`, `log.md` or a file that
  isn't a concept (a `README.md`) still works when clicked, but makes no backlink and no edge.
- `[^label]` footnotes are numbered and listed at the end of the note.

## `index.md` and `log.md`

In a bundle these two names are reserved at every level, and neither is a concept.

- **`index.md` is its folder's listing.** The folder page (`/catalog/tables/`) shows its
  sections and entries, each with its description, above the folder's own cards; an entry
  for a subdirectory goes to that folder, and one for a page not written yet is marked. The
  explorer names the folder by its index. The bundle-root `index.md` also shows the
  bundle's `description`, `okf_version` and `license`.
- **`log.md` is its folder's history.** The folder page links to it as **Update log**.
- Neither is a card in its folder, and both still open as pages of their own.

A folder with no `index.md` lists its pages as every folder does.

## What isn't handled

- **Attested computations.** `type: Attested Computation` is a type like any other. Its
  `runtime` is shown, and that it has no attester when it has none. Nothing is run, no
  receipt is checked, and no value is ever shown as attested.
- **Assets other than images and PDFs.** `sync` uploads those two kinds only, so a link to
  `/references/attesters/check.py` or a `computation: lib/revenue.sql` file has nothing to open.
- **Credibility.** A source's `author`, `usage_count` and `last_modified` are shown. No
  score is worked out from them, and trust isn't followed from one concept to its sources.
- **Filtering to current knowledge.** Deprecated, draft and stale pages are marked, not
  left out of lists or search, and a search doesn't follow `superseded_by` for you.
- **Reference-style links** (`[text][ref]`) are drawn, but don't count as backlinks.
- **Case.** OKF paths are case-sensitive; a page's address here is not, so two files that
  differ only in case are one page.
- **Earlier versions.** A v0.1 `timestamp` is read where there is no `generated`. A v0.1
  `# Citations` list is shown as the text it is. A v0.2 path field written from the bundle
  root without its leading `/` is not retried from the root.
- **Checking a bundle.** Nothing validates one: a date heading in `log.md` that isn't
  `YYYY-MM-DD`, frontmatter in a subfolder's `index.md` or a duplicate key are all read
  as they are. A note whose frontmatter isn't valid YAML is read as a plain note.
- **Archives.** A bundle is synced from a folder, not from a tarball or zip.

Pages synced by an earlier release become part of their bundle the next time the folder is synced:
each is uploaded once more, as a new version with the same text.
