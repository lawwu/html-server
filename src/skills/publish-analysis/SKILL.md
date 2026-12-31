---
name: publish-analysis
description: Publish or refresh an analytical HTML Server report with verifiable calculations, linked evidence for charts and recommendations, and a review link. Use for data readouts and dashboards.
---

# Publish an analysis

Start with the decision the reader needs to make. Identify the input files or tables, cohort, units and time window. Call `get_evidence_guide` for the current schema and a runnable example. The example uses synthetic data. Use the user's actual inputs for the report.

## Establish the baseline

- For an update, call `get_page` first and keep the exact name, version and visibility. Check the existing `show-work` manifest, including upstream dependencies. Use `find` or pinned ranges on large pages. Never replace a page with a truncated read.
- Check that inputs are available and that the user wants the result published. If the request is for a draft, stop at a draft. If you cannot verify a number, say what is missing and preserve the previous value until it can be checked.

## Make the evidence reproducible

1. Compute results from records. For pooled rates, divide the sum of events by the sum of exposures. Distinguish relative changes from percentage points. Round only for display.
2. Give each visible chart, table, headline metric and recommendation a literal `data-claim` ID. Keep IDs stable across revisions when their meaning stays the same. Match each to a title and definition in `evidence.claims`. Set `root` to the main conclusion and use `dependsOn` to trace it back to inputs without cycles.
3. Include the actual runnable SQL or Python for calculations. Record the source fingerprint, filters, sample size, assumptions and computation time when known. Leave out credentials, private links and sensitive rows. Readers can inspect the entire manifest.
4. Check the code on the real input and a changed copy. Confirm the affected results change. Recompute dependent claims from the real inputs and check the displayed values against them. Respect requests to omit evidence.

## Publish and verify

Use `publish_page` with complete `html` and one `evidence` object. For a new report use `base_version: 0` and `public: false` without a team unless the user requests a different audience. For an edit, keep the audience unchanged and send the exact `base_version`. Update an existing inline manifest in place or remove it before passing `evidence`. A local edit can use `patch_page` with `dry_run` first.

When publishing your own result, pass `skill_uri` set to `skill://html-server/builtin/v1/publish-analysis/SKILL.md` to record a private run with the output version. Omit it if the user declines recording. Leave traces out.

Verify the saved version with `get_page`. For a refresh, use `diff_versions` with `claims: true` to check for unexpected changes in results or methods. Return the page and review links, the decision and any remaining uncertainty. If the run failed to save, report that separately and never republish the report to retry it.
