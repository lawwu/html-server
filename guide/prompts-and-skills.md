# Prompts, skills and runs

A **prompt** is an instruction you can reuse. A **skill** describes how to carry out
a task. Both are Markdown pages. Each time someone uses a particular version, they
can add a **run** with the outputs and an optional log of what the agent did.

For example, compare two runs of the same onboarding prompt with different versions
of a reporting skill. Open the source diff to see which instructions changed, then
compare the reports side by side.

## Try the examples

From a source checkout, run `npm run demo:runs` and open
[Compare runs](http://127.0.0.1:8766/experiments/SKILL.md?v=2&tab=compare).
The demo pairs two versions of each prompt with two versions of its skill using
simulated traces and outputs. It listens on `127.0.0.1:8766` and keeps edits in
`~/.html-server-runs-demo/` across restarts. To try **Add run**, use the token
in `demo-token.txt` there. The `try/` folder holds a follow-up trace, CSV and
HTML result for v2 of the onboarding prompt and experiment skill.

## Create a prompt or skill

Under **Artifacts**, open **Prompts → New prompt** or **Skills → New skill** to write
Markdown. These forms start private. **Upload** also lets you choose the type for a
Markdown file. A new `SKILL.md`, `PROMPT.md`, `*.skill.md` or `*.prompt.md` gets its
type automatically. You can also put `kind: prompt` or `kind: skill` in frontmatter.
An explicit type takes precedence. The file stays intact, including the skill's
`name` and `description`. Use distinct folders for multiple files named `SKILL.md`.

## Skills over MCP

Connect the updated CLI to the same server and account you use in the browser.
Use an interactive [Claude Code session, v2.1.331 or later](https://code.claude.com/docs/en/mcp#use-skills-from-mcp-servers).
Your organization may need to enable MCP skills. Check [Claude Code availability](https://code.claude.com/docs/en/mcp#mcp-skill-availability)
for supported models and connection settings. Headless `claude -p` sessions and custom
`ANTHROPIC_BASE_URL` endpoints don't load skills. Maintenance tokens only offer the
[maintenance tools](living-artifacts.md).

Run this once for a new connection.

```sh
claude mcp add html-server -- html-server mcp
```

For an existing connection, reconnect the server in `/mcp`. **Artifacts → Skills**
shows the source for both commands that ship with the CLI.

| Claude Code command | What it does |
| --- | --- |
| `/html-server:publish-analysis` | Checks calculations, links evidence to the visible report and verifies the published version. |
| `/html-server:address-feedback` | Checks outstanding review threads, previews the fix and acknowledges each change on its original thread when authorized. |

**Enable your own skill.** Publish a single Markdown file such as
`rollout/SKILL.md` with a YAML header followed by instructions.

```md
---
name: launch-check
description: Check a launch recommendation against the experiment's guardrails.
---

Compare activation lift and support volume. Explain which results would change the decision.
```

Choose the version you trust, click **Enable in Claude** and review the source.
Reconnect in `/mcp` and type `/html-server:launch-check`. If you gave the server a
different name, use it in the command prefix. Each account makes its own choice.
**Switch** replaces your pin. **Disable**, trashing the page or losing access
removes it. A move keeps the pin. Reconnect after changes to refresh the command list.

Use a unique name of up to 64 lowercase letters and digits separated by single
hyphens, and a description of up to 1,024 characters. The two built-in names and
`anthropic-skills` are reserved. Each file can be up to 1 MB. This server supports
one file per skill. Keep the instructions self-contained. Up to 98 personal skills
fit alongside the two built-ins, subject to the combined metadata size limit.

**Recommend a version.** Owners can **Compare runs** and **Promote** the version
that worked best. Readers opening the skill without a version see the recommendation.
Roll back to the previous recommendation or clear it to show the latest version.
Explicit version links, source history, runs and everyone's Claude pins stay intact.

**Record a result.** Choose **Copy run prompt** for an enabled skill and append
your request in Claude Code. The built-ins include recording instructions already.
When the agent passes `skill_uri` to `publish_page` or `patch_page`, the CLI links
your exact output version to the skill in a private run with no trace. Recording
requires an output page you own and comment permission on the skill. The first run
of each built-in version saves a private copy of its instructions under `mcp-skills/`
or a separate folder when a team already controls that path.
You can ask the agent to skip recording. Listing or reading a skill and previewing
an edit never create runs.

For an existing result, `add_run` accepts `skill_uri` and an `output_page` with
`name`, `version` and `sha256`. If a write succeeds but recording fails, check
`list_runs` and retry `add_run` with the returned `run_input`. Avoid republishing the
page. If the original pin is gone, use the reviewed page name, version and digest
with the [ordinary run workflow](#add-a-run).

The CLI serves the [MCP Skills extension](https://modelcontextprotocol.io/extensions/skills/overview)
over stdio. See **Docs → MCP** at `/docs/mcp#skills-over-mcp` for setup
and **Skill versions and access** at `/docs/api` for the HTTP endpoints.

## Add a run

On the page, choose the version you actually used and press **Add run**. Attach up
to 16 outputs, a UTF-8 trace (text, JSON or JSONL), or both. You can paste text
instead of picking a file. **Link pages** can pin the other half of a prompt and
skill pair, or a version of a result page you own. Each run needs at least one
file or linked result. Agent, model, title and note are optional. The run appears
on the selected versions without publishing new source or marking a review complete.
**Compare runs** shows two outputs and the source changes between their versions.

```sh
html-server put SKILL.md --folder reports --private
html-server put question.md --kind prompt --private
html-server ls --kind skill
html-server search launch --kind prompt
html-server runs add reports/SKILL.md --at 1 --prompt question.md@1 \
  --agent Codex --title "Onboarding results" --trace events.jsonl --output report.html
html-server runs ls question.md --at 1 --json
```

Use the returned run ID with `html-server runs get ID`. Add
`--file 1 --output saved.html` to download the first output or
`--file trace --output saved.jsonl` for the trace. Downloads require a new
destination. Pass more output paths as positional arguments to `runs add`.
`--output-page reports/readout.html@3` points to an existing page instead of
copying it. A private run does not change a linked page's own visibility.

**View trace** opens the log on demand. Small JSONL traces and JSON event lists
also have an expandable event view. **Raw trace** shows the text as uploaded.
Use **Download SKILL.md** on the source tab to save the exact selected version.

## Sharing and retention

- You need permission to comment on every linked prompt and skill. Signed-in
  readers of public and team pages can contribute. On a private page, the owner
  and invited commenters and editors can contribute. The run author controls sharing.
  Even the page owner cannot read another person's private runs or private traces.
- Remove secrets and personal data before uploading. Files are stored as provided.
  `runs visibility ID shared` shares the run, note and outputs with people who can
  currently read **every** linked page, including guests if all are public.
  Add `--share-trace` only to include the trace. Omitting it makes the trace private.
  `runs visibility ID private` withdraws the whole run. A `/v/` link alone grants
  no access to runs. These rules also apply to counts, file names and downloads.
- A move preserves the links. A restore creates a new version with its own runs.
  Trashing a linked page hides the run. Purging it or deleting the run author
  removes the run and uploaded files. `runs rm ID` permanently removes just the run
  and those files. The contributor can delete their own run even after losing
  access. A prompt or skill owner may remove a shared run they can see.
- The page kind stays fixed across edits, moves and restores. Existing notes keep
  their kind on upgrade. To promote one, the owner can publish a version with
  `--kind prompt` or `--kind skill`. Use `--kind markdown` to create an ordinary
  note with a name such as `SKILL.md`.

## HTTP and MCP

Publish Markdown with `PUT /api/artifacts/question.md?kind=prompt` or MCP
`publish_page` with `name`, `markdown` and `kind`. Browse with `?kind=skill`
or `?kind=prompt` on `/api/artifacts` or `/api/search`. MCP `list_pages` and
`search_pages` accept the same `kind`. The published version number is the one
to record when you run the prompt or skill. If the address might be reused, also
pass the version's `sha256` from `get_page` or the page history when adding a run
(`--sha256 HASH` in the CLI). The browser verifies this automatically.

Send this JSON to `POST /api/artifacts/question.md/runs`, or pass it to MCP
`add_run` with the additional field `"name": "question.md"`.

```json
{
  "version": 1,
  "skill": { "name": "reports/SKILL.md", "version": 1 },
  "agent": "Codex",
  "outputs": [{ "name": "decision.md", "content": "Hold for review." }],
  "trace": { "name": "steps.jsonl", "content": "{\"tool\":\"read\"}\n" }
}
```

A file takes `content` or standard `base64`. The whole encoded JSON request
must fit the server's upload limit. Uploaded HTML previews are static and
sandboxed. Download the original for interactive use. To link a page instead,
send `output_page` with `name` and `version`. Sharing requires `"visibility":
"shared"` and including a trace also requires `"share_trace": true`.

`GET /api/artifacts/question.md/runs?version=1` lists visible runs. Omit
`version` for all versions, newest first. `limit` defaults to 50 (maximum 90)
and `offset` starts at 0. `GET /api/runs/ID` returns metadata and download URLs.
Use `POST /api/runs/ID/visibility` with `{"visibility":"shared","share_trace":false}`
to share just the results. Use `DELETE /api/runs/ID` to remove the run.

The MCP equivalents for listing and reading are `list_runs` and `get_run`. Provide `file: "trace"`
or `file: "1"` to read one file and `encoding: "base64"` for binary data.
Use `set_run_visibility` to change sharing and `delete_run` to remove a run.

A [standalone trace page](traces.md) has its own history and share link. A run
trace belongs to the run and has a separate sharing switch. You can link an
existing trace page as a versioned result using `output_page`. The linked page
keeps its own access rules.
