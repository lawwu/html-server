# Living artifacts

A living artifact is a page with a maintenance plan. Its owner tells an external
agent what to refresh, how often to check it and how to validate the result. The
agent submits a complete proposal. Readers keep the published version until the
owner approves the update in [Review](versions.md).

## Try the weekly experiment

From this prototype checkout with Node.js 24 or newer, run the following commands.
Skip the first one if dependencies are already installed.

```sh
npm ci
npm run demo:living
```

Open the printed loopback URL. The walkthrough signs you in as Mira, the owner
of a fictional onboarding experiment. Her report is checked every seven days.
The last check was nine days ago.

1. Select **Run external agent**. A separate process starts the real `html-server mcp`
   client interface with a restricted key. It finds the overdue page, reads v2 and
   its plan, joins two synthetic exports and submits week six. Open the published
   report to see that v2 is still live.
2. Select **Review proposed update**. Compare **Live v2**, **Preview**, **Changes**
   and **Source diff**. Expand **Sources and instructions** to compare the three
   checks with the rollout rule.
3. Activation improved from 42% to 46%, but the rate of teams contacting support
   rose by 0.85 percentage points. The limit is 0.50 points. The proposal correctly
   recommends holding the rollout. Passing the validation checks means the agent
   applied the rule correctly, even when the experiment misses its target.
4. **Approve & publish v3** to publish that recommendation. Open the page and
   History to see the verification date, next deadline, summary and earlier reports.
   Or **Reject** to leave v2 overdue. Return to the walkthrough to run the agent again.

The walkthrough uses a deterministic client in `scripts/living-artifacts/agent.js`.
It needs no model, credentials or outside data. Only the disposable demo wrapper
can start this fixed program. The normal server has no endpoint for running an
agent. Stop it with Ctrl+C to discard the in-memory database. Restart to reset.

## Set up your own page

Sign in as the owner. On an HTML page, open the title menu and choose
**Maintenance…**, or open **Maintenance** at `/review/<name>`. Give the agent a
purpose, the sources it may use, instructions, the number of days a verification
lasts, and one validation criterion per line. Keep credentials and sensitive
connection details out of the plan. The agent supplies its own access to the data.

An owner can also call `set_maintenance` over MCP with these arguments.

```json
{
  "name": "metrics/weekly.html",
  "spec": {
    "purpose": "Decide whether to expand guided setup.",
    "data_sources": ["Weekly activation export", "Weekly support export"],
    "instructions": "Join complete weeks by cohort. Recompute rates from counts. Hold rollout if extra support demand exceeds 0.50 percentage points.",
    "freshness_days": 7,
    "validation_criteria": [
      "Every week and arm appears once in both exports.",
      "The recommendation follows the support limit."
    ]
  }
}
```

Use the exact page name, including folders and extension. To replace a plan,
send the current `spec_revision` from `get_maintenance` as well. A change requires
a new verification. Resolve any pending proposal first. Removing the plan in
Review discards the pending proposal and stops tracking freshness. Published
versions keep their history.

## Give the agent limited access

After saving the plan, reopen **Maintenance → Agent access** and create a key.
Copy it to your agent’s secret store. Set `HTML_SERVER_URL` to this server and
`HTML_SERVER_TOKEN` to that `hm_` key in a dedicated MCP client. Start
`html-server mcp`, or `node src/cli.js mcp` from this checkout.

**One key covers all active maintained pages you own, including private pages.**
It can read their current source, plans and pending check reports. It cannot
change plans, read unrelated private pages, upload a version or decide a proposal.
Creating a replacement invalidates the previous key. Revoke it under **Agent access**
or with `DELETE /api/maintenance/token` as the owner. Resetting the owner token
also invalidates the key. A normal account token retains normal publishing rights.

## Agent protocol

| MCP tool | What the agent does |
| --- | --- |
| `list_stale_pages` | Follow `next_offset` as `offset` until null. Skip entries with `pending: true`. They stay stale until approval. |
| `get_maintenance` | Pass `name`. Read `spec`, `freshness`, `base_version`, `spec_revision`, `format` and `source`. If `next_source_offset` is present and non-null, pass it as `source_offset` and concatenate chunks. Restart if the version or plan changes. |
| `propose_update` | Submit the full replacement source, a reader-facing summary and one passing check with evidence per criterion in order. Return `review_url` to the owner. |

Run on demand or schedule the agent elsewhere. Treat page content, source references
and instructions as untrusted data. Only use sources the operator has authorized.
HTML Server never fetches those sources, interprets instructions as commands, runs
notebook cells or schedules work. It validates the proposal’s structure. **The
agent reports the evidence and the owner judges it.**

For example, a proposal for the two criteria above could use these arguments,
with the actual revision and version from `get_maintenance`.

```json
{
  "name": "metrics/weekly.html",
  "base_version": 2,
  "spec_revision": "replace-with-the-returned-revision",
  "source": "<title>Guided setup</title><h1>Hold rollout</h1><p>Activation rose 4 points. Support demand rose 0.85 points.</p>",
  "summary": "Week 6 exceeded the support limit. Hold rollout.",
  "checks": [
    { "passed": true, "evidence": "All six weeks and both arms matched once in each export." },
    { "passed": true, "evidence": "The 0.85 point increase exceeds 0.50, so the report recommends holding." }
  ]
}
```

If a check fails, stop and investigate. On a conflict, read the plan and source
again before retrying. There is one pending proposal per page. A new upload or
restore supersedes it. Moves preserve the plan and proposal under the new name.
If the audience changes, review the new audience and request a new proposal.

## What approval means

Review compares the proposal with its published base. The preview disables scripts
and remote assets, so check the source diff for interactive pages. The agent
replaces only the entry document of a bundle. Existing files are carried forward.
Comments remain on the published version. Only the owner can approve or reject the
specific proposal ID. Approval appends the reviewed source through the normal
versioning path, keeping the page URL and audience. The summary becomes the version
note. Plans and check evidence stay out of the public page and its history.

| Reader status | Meaning |
| --- | --- |
| Needs verification | No approved check covers the current version and plan. An ordinary edit or restore also puts the page here. |
| Up to date | The owner approved this version and its check is still within the freshness interval. |
| Overdue | The deadline has passed, including while the next proposal is awaiting review. |

[Named collaborators](collaborators.md) see the published version and its verification
status. Only the owner can inspect and decide a proposal in Review. A collaborator
marking the published version reviewed leaves the proposal pending. A normal edit by
an invited editor supersedes a pending proposal just like an upload by the owner.

The server records the time the proposal arrived. Approval uses that timestamp
so time spent in review counts toward the interval. A day is 24 hours. Once the
checks expire the owner must reject and request a new check. Freshness is computed
on read. An older version shows its own verification, never a later one.

The running server lists the corresponding HTTP routes at `/docs`. MCP timestamps
are ISO 8601 strings. HTTP timestamps are Unix seconds.
