# Agent traces

A trace is a coding agent's session as a page you can read and share: what the person
asked, what the agent said and thought, and every tool call it made, with the input it
sent and the result it got back. It is a built-in [page type](page-types.md) named
`trace`, so a trace is a page like any other, with versions, visibility, comments and a
share link.

To attach a trace and outputs to the exact version of a prompt or skill you used,
[add a run](prompts-and-skills.md#add-a-run). Run traces start private.

## Make one from a session

Make a page from a Claude Code or Codex transcript. The format is detected.

- **Claude Code** keeps each session under `~/.claude/projects/<project folder>/<session id>.jsonl`, with its sub-agents in the folder of the same name beside it.
- **Codex** keeps each session under `~/.codex/sessions/YYYY/MM/DD/rollout-<time>-<id>.jsonl`. It reads the newer `item_completed` format and the older response-item formats.

```bash
html-server new trace traces/flaky-upload.html --from ~/.claude/projects/-Users-me-code-app/8a07…jsonl --private
html-server new trace traces/codex-refactor.html --from ~/.codex/sessions/2026/12/03/rollout-…jsonl --private
```

An agent can do the same over MCP with `publish_trace` (`name`, `transcript`, and optionally `title`, `note`, `public`, `team`).

Both `new trace` and `publish_trace` require an unused page name, even for the owner.
The page starts private, including inside a team folder. Name a team explicitly to
share the new page with its members, or use `public: true` in MCP for a public page.
The same defaults apply to `create_from_type` with `type` set to `trace`.

`--title TEXT` names it. Otherwise the page takes the session's own title, or its first message. Claude Code's title is a custom title or summary, and Codex's is the thread name in `~/.codex/session_index.jsonl`.

A transcript holds everything the agent read, which may include secrets, personal data or
other people's code. Read what the page would show first:

```bash
html-server trace ~/.claude/projects/-Users-me-code-app/8a07…jsonl > trace.json
# read it, and remove or change anything that shouldn't be shared
html-server new trace traces/flaky-upload.html trace.json --private
```

`html-server trace` prints the whole trace, long output in full. `new trace` then splits it
the same way `--from` does.

The converter keeps what a reader needs:

- **Kept:**
  - The person's messages, including ones sent while the agent was working.
  - The agent's replies and thinking.
  - Tool calls with their whole input and result, and the exit code of a command.
  - An edit as a patch with line numbers.
  - A todo list as a checklist.
  - Pictures a tool returned.
  - Sub-agents, each with its own timeline, and sub-agents of sub-agents up to four deep.
  - Each reply's model, tokens (reasoning tokens too) and why it stopped, when that is unusual.
  - System events: context compaction, API errors, failed hooks and slash commands.
  - The session's model, branch, project folder, start, end and cost.
- **Left out:**
  - System reminders and other text the harness adds to a message, including the IDE context Codex adds.
  - Copies of API requests and file snapshots.
  - Environment and prompt snapshots.
- **Your home folder** is written `~` everywhere, and paths inside the project are relative to it.

### Long sessions

Page content is at most 1 MB, so a trace keeps its full detail in files beside the page:

- The page's content holds every event, with each long field cut to a preview of 2,000 characters.
- The whole field is in `details/N.json`.
- A sub-agent's timeline is in `agents/<id>.json`.
- Pictures are in `images/`.

The page fetches these files when you open a call, show a long message in full, or open a
sub-agent. A short session needs no files.

If the content still doesn't fit, the previews get shorter, down to the one-line summary.
Only then are the earliest events left out, and a note at the top says how many.

The files beside a version are capped too:

- 11 MB in all. A larger trace keeps less of each very long result.
- 4 MB of pictures. A picture past that shows as left out.

## What the page shows

- **Header:** the agent, model, project, branch and start. Then the number of turns, tool calls and sub-agents, the wall time, the output and reasoning tokens, the input tokens, the share read from the prompt cache, and the cost.
- **Timeline:** each turn starts with the person's message, then that turn's time, tool calls and tokens in and out.
  - Replies are drawn as Markdown, with a chip for a model other than the session's, or for an unusual stop reason.
  - Thinking is folded.
  - Tool calls in a row share a box, one line each. A line has a green or red dot for success or error, the tool's name, the command, file or query, the exit code of a failed command, and its time. Open one to see its whole input and result.
  - An edit shows as a patch with line numbers, and a todo list as a checklist. A plan or a sub-agent's prompt is drawn as Markdown, and pictures are shown inline.
  - A sub-agent's call shows its type, task, model, tool calls and tokens. **Open its trace** shows its timeline in place.
- **System events** are hidden until you turn on **System**: compaction, API errors and the like.
- **Turn list:** beside the timeline, on a wide window, for jumping between turns.
- **Search and switches:** search shows only the events that match and opens them. Switches hide thinking or tool calls, and **Expand all** opens everything. Printing opens everything too.

## Write one yourself

Any agent can write the content itself, through `create_from_type` over MCP, or by
`new trace NAME CONTENT.json`. `html-server types trace` prints an example.

The content has these parts:

- `title`, and an optional `subtitle`.
- `session`: `agent`, `model`, `project`, `branch`, `started`, `ended`, `id`, `source`.
- `totals`: `input`, `output`, `cache_read`, `cache_write`, `reasoning`, `tool_calls`, `turns`, `subagents`, `subagent_tokens`, `cost_usd`.
- `events`, in order. Each event has a `kind`:

| kind | fields |
|---|---|
| `user` | `text`, `time`, `mid_turn` (sent while the agent worked) |
| `assistant` | `text` (Markdown), `time`, `tokens`, `model`, `stop_reason`, `final` |
| `thinking` | `text`, `time`, `duration_ms` |
| `tool` | `name`, `summary` (one line), `input`, `format`, `result`, `error`, `exit_code`, `time`, `duration_ms`, `truncated`, `images`, `agent` |
| `note` | `text`: something that happened to the session, such as an interruption |
| `system` | `text`, `summary`: compaction, an API error, a hook, hidden until **System** is on |

Fields:

- Times are ISO 8601.
- `tokens` is `{ input, output, cache_read, cache_write, reasoning }`.
- `model` on an event is only for a model other than the session's.
- `format` says how `input` is drawn:

  | format | drawn as |
  |---|---|
  | `shell` | A command. |
  | `diff` | Lines starting `-` and `+`. |
  | `patch` | A unified diff, with line numbers from its `@@` headers. |
  | `json` | JSON. |
  | `text` | Plain text. |
  | `markdown` | Markdown. |
  | `todos` | A JSON list of `{ text, status }`, where `status` is `pending`, `in_progress` or `completed`. |

- `agent` marks a sub-agent's call: `{ type, description, model, file, count, totals }`.
  - `file` is an `agents/<id>.json` beside the page, holding `{ events }`.
  - `count` is that file's number of events.

To keep long fields out of the 1 MB content, give the event an `id`, a `detail` index and
`more: true`. Put the whole fields in `details/<detail>.json`, as `{ "<id>": { "result": …, … } }`.
Send that file with the content:

- Over HTTP, `files` holds `{ path, text }` or `{ path, base64 }` items.
- `packTrace` in `src/trace.js` builds both from a whole trace.
