# Agent traces

A trace is a coding agent's session as a page you can read and share: what the person
asked, what the agent said and thought, and every tool call it made, with the input it
sent and the result it got back. It is a built-in [page type](page-types.md) named
`trace`, so a trace is a page like any other, with versions, visibility, comments and a
share link.

## Make one from a Claude Code session

Claude Code keeps each session as a JSON Lines transcript under
`~/.claude/projects/<project folder>/<session id>.jsonl`. Make a page from one:

```bash
html-server new trace traces/flaky-upload.html --from ~/.claude/projects/-Users-me-code-app/8a07…jsonl --private
```

`--title TEXT` names it. Otherwise it takes the session's own title, or its first message.

A transcript holds everything the agent read, which may include secrets, personal data or
other people's code. Read what the page would show first:

```bash
html-server trace ~/.claude/projects/-Users-me-code-app/8a07…jsonl > trace.json
# read it, and remove or change anything that shouldn't be shared
html-server new trace traces/flaky-upload.html trace.json --private
```

The converter keeps only what a reader needs:

- **Kept:** the person's messages, the agent's replies and thinking, and tool calls with
  their results. It also keeps each tool call's time, each reply's tokens, and the session's
  model, branch, project folder, start, end and cost.
- **Left out:** system reminders and other text the harness adds to a message, copies of
  API requests, file snapshots, and subagents' turns. A subagent's report still appears as
  its tool call's result.
- **Shortened:** each tool input and result to 4,000 characters, then less if the
  session still doesn't fit the 1 MB content limit. A shortened call says so. If that's not
  enough, the earliest events are left out, and a note at the top says how many.
- **Your home folder** is written `~` everywhere.

## What the page shows

- A header with the agent, model, project, branch and start, then the number of turns
  and tool calls, the wall time, the output tokens, the input tokens, the share read from
  the prompt cache, and the cost.
- The timeline. Each turn starts with the person's message and that turn's time, tool calls
  and output tokens. Replies are drawn as Markdown. Thinking is folded. Tool calls in a
  row share a box, one line each, with a green or red dot for success or error, the
  tool's name, the command, file or query, and its time. Open one to see its input and
  result. An edit shows as removed and added lines.
- A list of turns beside it, on a wide window, for jumping between them.
- Search, which shows only the events that match and opens them. There are also switches
  to hide thinking or tool calls, and **Expand all**. Printing opens everything.

## Write one yourself

Any agent can write the content itself, through `create_from_type` over MCP, or by
`new trace NAME CONTENT.json`. `html-server types trace` prints an example. The content
is a `title`, an optional `subtitle`, `session` (`agent`, `model`, `project`, `branch`,
`started`, `ended`, `id`) and `totals` (`input`, `output`, `cache_read`, `cache_write`,
`tool_calls`, `turns`, `cost_usd`). It ends with `events` in order. Each event has a `kind`:

| kind | fields |
|---|---|
| `user` | `text`, `time` |
| `assistant` | `text` (Markdown), `time`, `tokens` |
| `thinking` | `text`, `time`, `duration_ms` |
| `tool` | `name`, `summary` (one line), `input`, `format` (`shell`, `diff`, `json` or `text`), `result`, `error`, `time`, `duration_ms`, `truncated` |
| `note` | `text`: something that happened to the session, such as an interruption |

Times are ISO 8601. `tokens` is `{ input, output, cache_read, cache_write }`.
