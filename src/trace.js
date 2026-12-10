// An agent's session, as content for the trace page type: what the person asked, what the
// agent said and thought, each tool call with its input and result, the sub-agents it started
// (with their own sessions), and what the harness did along the way (hooks, compaction).
//
// Two steps. A reader turns one agent's transcript into a *full* trace, nothing shortened:
// Claude Code (the .jsonl under ~/.claude/projects/..., with its subagents/ folder beside it)
// and Codex (the rollout-*.jsonl under ~/.codex/sessions/..., in any of its formats so far).
// The format is told from the lines themselves. Then packTrace splits a full trace into the
// page's content, kept under the 1 MB a typed page holds (every event, with long fields cut
// to a preview), and files kept beside the page: details/N.json (each long field in full, by
// event id), agents/<id>.json (a sub-agent's timeline) and images/. The page fetches those
// when a reader opens an event. Anything the session kept for itself (API request copies,
// file snapshots, the environment it was told about) is left out, and the home folder is
// written ~.
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { MAX_CONTENT_BYTES, scriptJson, typeNamed } from './types.js';

export const PREVIEW = 2000; // characters of a long field shown before it's opened
const LONG = 300; // a field longer than this is also kept in full in a details file
const CHUNK_BYTES = 900 * 1024; // a details file at most (a Cloudflare row holds 2 MB)
const FILES_BUDGET = 11 * 1024 * 1024; // all files of a version, within the 16 MB upload
const MAX_DEPTH = 4; // sub-agents of sub-agents of ...

const clip = (s, n) => (s.length <= n ? s : `${s.slice(0, n)}\n… (${(s.length - n).toLocaleString('en-US')} more characters)`);
const ms = (a, b) => (a && b ? Math.max(0, Date.parse(b) - Date.parse(a)) : undefined);
const oneLine = (s, n = 160) => { const l = String(s ?? '').replace(/\s+/g, ' ').trim(); return l.length > n ? `${l.slice(0, n - 1)}…` : l; };
const zeroTotals = () => ({ input: 0, output: 0, cache_read: 0, cache_write: 0, tool_calls: 0, turns: 0 });
const addTokens = (into, t) => { for (const k of ['input', 'output', 'cache_read', 'cache_write', 'reasoning']) if (t?.[k]) into[k] = (into[k] ?? 0) + t[k]; };

/** The lines of a JSON Lines file, skipping any that don't parse (a torn last line). */
export function readJsonl(text) {
  const lines = [];
  for (const raw of String(text).split('\n')) {
    if (!raw.trim()) continue;
    try { const l = JSON.parse(raw); if (l && typeof l === 'object') lines.push(l); } catch { /* skip */ }
  }
  return lines;
}

/** Which agent wrote these transcript lines: 'claude-code', 'codex', or null. */
export function detectFormat(lines) {
  for (const l of lines) {
    if (['session_meta', 'response_item', 'event_msg', 'turn_context'].includes(l.type)) return 'codex';
    if ((l.type === 'user' || l.type === 'assistant') && l.message) return 'claude-code';
    if (l.type === 'message' && l.role) return 'codex'; // Codex's first format: the items themselves
  }
  return null;
}

/**
 * A full trace from a transcript file, with what lies beside it: Claude Code's sub-agents
 * (<session>/subagents/) and title, Codex's sub-agent threads and thread names.
 * Options: title, home (the folder written ~; default this machine's).
 */
export function traceFromFile(path, { title, home = homedir() } = {}) {
  const lines = readJsonl(readFileSync(path, 'utf8'));
  const format = detectFormat(lines);
  if (!format) throw new Error(`${path} is not a Claude Code or Codex transcript`);
  const trace = format === 'codex' ? codex(lines, { file: path }) : claudeCode(lines, { dir: path.replace(/\.jsonl$/, '') });
  return finish(trace, { title, home });
}

/** A full trace from a transcript's text alone (no sub-agent files). */
export function traceFromTranscript(jsonl, { title, home = homedir() } = {}) {
  const lines = readJsonl(jsonl);
  const format = detectFormat(lines) ?? 'claude-code';
  return finish(format === 'codex' ? codex(lines, {}) : claudeCode(lines, {}), { title, home });
}

// ---- Claude Code ------------------------------------------------------------------------

/** Text a person typed, without what the harness wrapped around it. */
function userText(text) {
  let t = String(text).replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '');
  const cmd = t.match(/<command-name>([\s\S]*?)<\/command-name>/);
  if (cmd) {
    const args = t.match(/<command-args>([\s\S]*?)<\/command-args>/)?.[1].trim();
    return `${cmd[1].trim()}${args ? ` ${args}` : ''}`;
  }
  t = t.replace(/<\/?(command-message|local-command-caveat|local-command-stdout|local-command-stderr)>/g, '');
  return t.trim();
}

const imageOf = (b) => (b?.type === 'image' && b.source?.type === 'base64' && typeof b.source.data === 'string'
  ? { media_type: b.source.media_type || 'image/png', data: b.source.data } : null);
const blockText = (content) => (typeof content === 'string' ? content
  : Array.isArray(content) ? content.map((b) => (b.type === 'text' ? b.text : b.type === 'image' ? '[image]' : '')).filter(Boolean).join('\n') : '');
const blockImages = (content) => (Array.isArray(content) ? content.map(imageOf).filter(Boolean) : []);

/** A unified diff from Claude Code's structured patch: hunks with their line numbers. */
function patchText(path, hunks) {
  const head = `--- ${path}\n+++ ${path}\n`;
  return head + hunks.map((h) => `@@ -${h.oldStart},${h.oldLines} +${h.newStart},${h.newLines} @@\n${(h.lines ?? []).join('\n')}`).join('\n');
}

/** A tool call's input as a reader wants it: the command, the file and its change, the plan, or the JSON. */
function toolInput(name, input = {}) {
  const i = input ?? {};
  if (name === 'Bash' && typeof i.command === 'string') return { summary: i.description || oneLine(i.command), input: i.command, format: 'shell' };
  if ((name === 'Edit' || name === 'MultiEdit') && i.file_path) {
    const edits = name === 'MultiEdit' ? i.edits ?? [] : [i];
    const diff = edits.map((e) => [...String(e.old_string ?? '').split('\n').map((l) => `-${l}`), ...String(e.new_string ?? '').split('\n').map((l) => `+${l}`)].join('\n')).join('\n…\n');
    return { summary: i.file_path, input: diff, format: 'diff' };
  }
  if (name === 'Write' && i.file_path) return { summary: i.file_path, input: String(i.content ?? ''), format: 'text' };
  if (name === 'Read' && i.file_path) return { summary: `${i.file_path}${i.offset ? `:${i.offset}` : ''}`, input: JSON.stringify(i, null, 2), format: 'json' };
  if (name === 'TodoWrite' && Array.isArray(i.todos)) return { summary: todoSummary(i.todos), input: JSON.stringify(i.todos.map((t) => ({ text: t.content, status: t.status }))), format: 'todos' };
  if (name === 'ExitPlanMode' && typeof i.plan === 'string') return { summary: 'The plan', input: i.plan, format: 'markdown' };
  if ((name === 'Agent' || name === 'Task') && typeof i.prompt === 'string') return { summary: i.description || oneLine(i.prompt), input: i.prompt, format: 'markdown' };
  const first = i.description ?? i.pattern ?? i.query ?? i.url ?? i.file_path ?? i.path ?? i.prompt ?? i.command ?? i.action;
  return { summary: oneLine(first ?? Object.values(i).find((v) => typeof v === 'string') ?? ''), input: JSON.stringify(i, null, 2), format: 'json' };
}
const todoSummary = (todos) => {
  const done = todos.filter((t) => t.status === 'completed').length, now = todos.find((t) => t.status === 'in_progress');
  return `${done}/${todos.length} done${now ? `: ${oneLine(now.content ?? now.text ?? now.step, 100)}` : ''}`;
};

const usageOf = (u) => u && ({
  input: u.input_tokens ?? 0, output: u.output_tokens ?? 0,
  cache_read: u.cache_read_input_tokens ?? 0, cache_write: u.cache_creation_input_tokens ?? 0,
});

/** Claude Code's sub-agents beside a session: the tool call that started each → its transcript and what it was. */
function subagentFiles(dir) {
  const out = new Map(), folder = dir && join(dir, 'subagents');
  if (!folder || !existsSync(folder)) return out;
  for (const f of readdirSync(folder)) {
    if (!f.endsWith('.meta.json')) continue;
    try {
      const m = JSON.parse(readFileSync(join(folder, f), 'utf8'));
      const file = join(folder, f.replace(/\.meta\.json$/, '.jsonl'));
      if (m.toolUseId && existsSync(file)) out.set(m.toolUseId, { file, meta: m });
    } catch { /* an unreadable side file: that agent shows as a call only */ }
  }
  return out;
}

function claudeCode(lines, { dir, agents = subagentFiles(dir), depth = 0 } = {}) {
  const events = [], tools = new Map(), usages = new Map();
  const meta = {}, totals = zeroTotals();
  let customTitle, cost, firstPrompt, lastAssistant;
  if (dir && existsSync(join(dir, 'custom-title.json'))) {
    try { customTitle = JSON.parse(readFileSync(join(dir, 'custom-title.json'), 'utf8')).customTitle; } catch { /* no title */ }
  }
  const system = (time, name, text, extra = {}) => { if (text) events.push({ kind: 'system', time, name, text, ...extra }); };

  for (const l of lines) {
    if (l.type === 'custom-title' && l.customTitle) customTitle = l.customTitle;
    if (l.type === 'cost-state' && typeof l.totalCostUSD === 'number') cost = l.totalCostUSD;
    if (l.type === 'summary' && l.summary) system(l.timestamp, 'Summary', l.summary);
    if (l.type === 'system') {
      if (l.subtype === 'compact_boundary') {
        const c = l.compactMetadata ?? {};
        system(l.timestamp, 'Compaction', `The context was compacted${c.trigger ? ` (${c.trigger})` : ''}${c.preTokens ? `: ${c.preTokens.toLocaleString('en-US')} tokens before${c.postTokens ? `, ${c.postTokens.toLocaleString('en-US')} after` : ''}` : ''}.`);
      } else if (l.subtype === 'api_error') system(l.timestamp, 'API error', l.error?.formatted || l.error?.message || 'The request failed', { error: true });
      else if (l.subtype === 'stop_hook_summary' && l.hookErrors?.length) system(l.timestamp, 'Hook', l.hookErrors.map((e) => (typeof e === 'string' ? e : JSON.stringify(e))).join('\n'), { error: true });
      else if (l.subtype === 'local_command' || l.subtype === 'informational') system(l.timestamp, 'Harness', userText(l.content ?? ''));
      continue;
    }
    if (l.type === 'attachment') {
      const a = l.attachment ?? {};
      if (a.type === 'queued_command' && typeof a.prompt === 'string') {
        const text = userText(a.prompt);
        if (/^<agent-message/.test(text)) system(l.timestamp, 'Sub-agent report', text.replace(/^<agent-message[^>]*>\s*|\s*<\/agent-message>$/g, ''));
        else if (text) events.push({ kind: 'user', time: l.timestamp, text, mid_turn: true });
      } else if (a.type === 'hook_additional_context') system(l.timestamp, 'Hook', [].concat(a.content ?? []).join('\n'));
      continue;
    }
    if ((depth === 0 && l.isSidechain) || !l.message || (l.type !== 'user' && l.type !== 'assistant')) continue;
    meta.started ??= l.timestamp;
    if (l.timestamp) meta.ended = l.timestamp;
    meta.cwd ??= l.cwd; meta.branch ??= l.gitBranch; meta.agent_version ??= l.version; meta.session ??= l.sessionId;
    const { content } = l.message;

    if (l.type === 'user') {
      if (l.isMeta) continue;
      if (l.isCompactSummary) { system(l.timestamp, 'Compaction summary', blockText(content)); continue; }
      const blocks = typeof content === 'string' ? [{ type: 'text', text: content }] : content ?? [];
      const said = [], images = [];
      for (const b of blocks) {
        if (b.type === 'tool_result') {
          const call = tools.get(b.tool_use_id);
          if (!call) continue;
          call.result = blockText(b.content);
          const shots = blockImages(b.content);
          if (shots.length) call.images = shots;
          if (b.is_error) call.error = true;
          const took = ms(call.time, l.timestamp);
          if (took != null) call.duration_ms = took;
          enrich(call, l.toolUseResult);
          const sub = agents.get(b.tool_use_id);
          if (sub && depth < MAX_DEPTH) call.agent = subagent(sub, agents, depth + 1);
        } else if (b.type === 'text') said.push(userText(b.text));
        else if (b.type === 'image') { said.push('[image]'); const i = imageOf(b); if (i) images.push(i); }
      }
      const text = said.filter(Boolean).join('\n\n');
      if (!text) continue;
      if (/^\[Request interrupted by user/.test(text)) { events.push({ kind: 'note', time: l.timestamp, text: 'Interrupted by the person.' }); continue; }
      // What the app said to the agent (a session's report, a CI event), not the person.
      const event = text.match(/^<([a-z][\w-]*)>([\s\S]*)<\/\1>$/);
      if (event) { system(l.timestamp, event[1], event[2].trim()); continue; }
      // A sub-agent's first message is its task, from the agent that started it.
      firstPrompt ??= text;
      totals.turns++;
      events.push({ kind: 'user', time: l.timestamp, text, ...(images.length ? { images } : {}) });
      continue;
    }

    // An assistant message is written one content block per line, each repeating its usage.
    const m = l.message;
    if (m.model && m.model !== '<synthetic>') meta.model ??= m.model;
    for (const b of Array.isArray(content) ? content : [{ type: 'text', text: String(content ?? '') }]) {
      let e;
      if (b.type === 'text' && b.text?.trim()) e = { kind: 'assistant', time: l.timestamp, text: b.text.trim() };
      else if (b.type === 'thinking' && b.thinking?.trim()) e = { kind: 'thinking', time: l.timestamp, text: b.thinking.trim(), ...(l.thinkingDurationMs >= 100 ? { duration_ms: l.thinkingDurationMs } : {}) };
      else if (b.type === 'redacted_thinking') e = { kind: 'thinking', time: l.timestamp, text: '(This thinking was redacted.)' };
      else if (b.type === 'tool_use') {
        e = { kind: 'tool', time: l.timestamp, name: b.name, ...toolInput(b.name, b.input) };
        tools.set(b.id, e);
        totals.tool_calls++;
      }
      if (!e) continue;
      events.push(e);
      lastAssistant = { e, id: m.id };
    }
    // Its usage, model and why it stopped, as of its last line, go on its last event.
    if (m.id && m.usage) usages.set(m.id, { u: usageOf(m.usage), model: m.model, stop: m.stop_reason, e: lastAssistant?.id === m.id ? lastAssistant.e : usages.get(m.id)?.e });
  }
  for (const { u, model, stop, e } of usages.values()) {
    if (e) {
      e.tokens = u;
      if (model && model !== '<synthetic>') e.model = model;
      if (stop && stop !== 'tool_use' && stop !== 'end_turn') e.stop_reason = stop;
    }
    addTokens(totals, u);
  }
  // Tokens a session's sub-agents spent are theirs; the session's totals count them apart.
  const agentsOf = events.filter((e) => e.agent);
  if (agentsOf.length) {
    totals.subagents = agentsOf.length;
    totals.subagent_tokens = agentsOf.reduce((n, e) => n + (e.agent.totals?.output ?? 0) + (e.agent.totals?.input ?? 0) + (e.agent.totals?.cache_read ?? 0) + (e.agent.totals?.cache_write ?? 0), 0);
  }
  return {
    title: customTitle, firstPrompt, cost,
    session: { agent: `Claude Code${meta.agent_version ? ` ${meta.agent_version}` : ''}`, model: meta.model, project: meta.cwd, branch: meta.branch !== 'HEAD' ? meta.branch : undefined, started: meta.started, ended: meta.ended, id: meta.session, source: 'claude-code' },
    totals, events,
  };
}

/** A tool result's structured side (Claude Code's toolUseResult): an edit's real patch, a run that was stopped. */
function enrich(call, r) {
  if (!r || typeof r !== 'object') return;
  if (Array.isArray(r.structuredPatch) && r.structuredPatch.length && (r.filePath || call.summary)) {
    call.input = patchText(r.filePath ?? call.summary, r.structuredPatch);
    call.format = 'patch';
  }
  if (r.interrupted) call.error = true;
  if (typeof r.returnCodeInterpretation === 'string' && call.result != null) call.result += `\n(${r.returnCodeInterpretation})`;
}

function subagent({ file, meta }, agents, depth) {
  let lines;
  try { lines = readJsonl(readFileSync(file, 'utf8')); } catch { return { type: meta.agentType, description: meta.description, model: meta.model, events: [] }; }
  const t = claudeCode(lines, { agents, depth });
  return { type: meta.agentType, description: meta.description, model: t.session.model ?? meta.model, totals: t.totals, events: t.events };
}

// ---- Codex ------------------------------------------------------------------------------

/** The folder holding Codex's sessions (…/sessions), from a rollout file inside it. */
function codexRoot(file) {
  let d = file && dirname(file);
  for (let i = 0; d && i < 5; i++, d = dirname(d)) if (basename(d) === 'sessions') return d;
  return null;
}
const codexFiles = new Map(); // sessions folder → [file paths], read once
function codexThread(root, id) {
  if (!root) return null;
  if (!codexFiles.has(root)) {
    const found = [];
    const walk = (d, n) => { for (const f of readdirSync(d)) { const p = join(d, f); if (n < 3 && statSync(p).isDirectory()) walk(p, n + 1); else if (f.endsWith('.jsonl')) found.push(p); } };
    try { walk(root, 0); } catch { /* unreadable */ }
    codexFiles.set(root, found);
  }
  return codexFiles.get(root).find((f) => f.endsWith(`-${id}.jsonl`)) ?? null;
}
function codexTitle(root, id) {
  const index = root && join(dirname(root), 'session_index.jsonl');
  if (!id || !index || !existsSync(index)) return undefined;
  let name;
  for (const l of readJsonl(readFileSync(index, 'utf8'))) if (l.id === id && l.thread_name) name = l.thread_name;
  return name;
}

const codexText = (content) => (typeof content === 'string' ? content : Array.isArray(content)
  ? content.map((c) => (typeof c?.text === 'string' ? c.text : c?.type === 'input_image' || c?.type === 'image' ? '[image]' : '')).filter(Boolean).join('\n') : '');
const durationMs = (d) => (d && typeof d === 'object' ? Math.round((d.secs ?? 0) * 1000 + (d.nanos ?? 0) / 1e6) : typeof d === 'number' ? d : undefined);
const shellCommand = (cmd) => (Array.isArray(cmd) ? (cmd.length === 3 && /(^|\/)(ba|z|da)?sh$/.test(cmd[0]) && /^-l?c$/.test(cmd[1]) ? cmd[2] : cmd.join(' ')) : String(cmd ?? ''));
const codexTokens = (u) => u && ({
  input: Math.max(0, (u.input_tokens ?? 0) - (u.cached_input_tokens ?? 0)), output: u.output_tokens ?? 0,
  cache_read: u.cached_input_tokens ?? 0, cache_write: u.cache_write_input_tokens ?? 0,
  ...(u.reasoning_output_tokens ? { reasoning: u.reasoning_output_tokens } : {}),
});
// What Codex puts in the conversation as the user's but the user didn't write.
const injected = (t) => /^\s*<(environment_context|user_instructions|permissions instructions|turn_aborted)>|^\s*# AGENTS\.md instructions/.test(t);

function codex(lines, { file, depth = 0 } = {}) {
  const root = codexRoot(file);
  const events = [], meta = {}, totals = zeroTotals(), calls = new Map();
  let firstPrompt, total = null, sinceTokens = [];
  // Codex has written its sessions three ways: the response items alone (2025), the items
  // wrapped as response_item with event_msg beside them, and (now) an item_completed event
  // for every finished item. The newest is read when there, the response items otherwise.
  const byItems = lines.some((l) => l.type === 'event_msg' && l.payload?.type === 'item_completed');
  const push = (e, fromModel = true) => { events.push(e); if (fromModel) sinceTokens.push(e); return e; };
  const user = (time, text) => {
    if (!text || injected(text)) return;
    // The IDE extension sends its context first, then what was asked.
    const asked = text.match(/^# Context from my IDE setup:[\s\S]*?\n## My request for Codex:\s*([\s\S]*)$/);
    if (asked) text = asked[1];
    firstPrompt ??= text; totals.turns++;
    push({ kind: 'user', time, text: text.trim() }, false);
  };
  const tool = (e) => { totals.tool_calls++; return push({ kind: 'tool', ...e }); };
  const startedBefore = (time, took) => (time && took ? new Date(Date.parse(time) - took).toISOString() : time);

  function item(it, time) {
    switch (it.type) {
      case 'UserMessage': return user(time, codexText(it.content));
      case 'AgentMessage': { const text = codexText(it.content).trim(); if (text) push({ kind: 'assistant', time, text, ...(it.phase === 'final_answer' ? { final: true } : {}) }); return; }
      case 'Reasoning': { const text = [...(it.summary_text ?? []), ...(it.raw_content ?? []).map((r) => r?.text ?? r)].filter((x) => typeof x === 'string' && x.trim()).join('\n\n'); if (text) push({ kind: 'thinking', time, text }); return; }
      case 'CommandExecution': {
        const took = durationMs(it.duration), command = shellCommand(it.command);
        return tool({ time: startedBefore(time, took), name: 'Shell', summary: oneLine(it.parsed_cmd?.[0]?.cmd ?? command), input: command, format: 'shell',
          result: it.aggregated_output ?? '', ...(it.exit_code ? { error: true } : {}), ...(it.exit_code != null ? { exit_code: it.exit_code } : {}), ...(took != null ? { duration_ms: took } : {}) });
      }
      case 'McpToolCall': {
        const took = durationMs(it.duration), r = it.result;
        return tool({ time: startedBefore(time, took), name: `${it.server}.${it.tool}`, summary: oneLine(Object.values(it.arguments ?? {}).find((v) => typeof v === 'string') ?? ''),
          input: JSON.stringify(it.arguments ?? {}, null, 2), format: 'json', result: codexText(r?.content) || (r?.error ? JSON.stringify(r.error) : ''), ...(r?.isError || it.status === 'failed' ? { error: true } : {}), ...(took != null ? { duration_ms: took } : {}) });
      }
      case 'FileChange': {
        const files = Object.entries(it.changes ?? {});
        const diff = files.map(([path, c]) => `--- ${path}\n+++ ${path}\n${c.unified_diff ?? (c.content != null ? String(c.content).split('\n').map((x) => `+${x}`).join('\n') : `(${c.type})`)}`).join('\n');
        return tool({ time, name: 'ApplyPatch', summary: files.map(([p, c]) => `${c.type === 'add' ? '+' : c.type === 'delete' ? '−' : ''}${p}`).join(', '), input: diff, format: 'patch',
          result: [it.stdout, it.stderr].filter(Boolean).join('\n'), ...(it.status === 'failed' ? { error: true } : {}) });
      }
      case 'Extension':
        if (it.kind === 'web.search') {
          const qs = it.action?.queries ?? [it.query ?? it.action?.query].filter(Boolean);
          return tool({ time, name: 'WebSearch', summary: oneLine(qs.join(' · ')), input: qs.join('\n'), format: 'text',
            result: (it.results ?? []).map((r) => [r.title, r.url, r.snippet].filter(Boolean).join('\n')).join('\n\n'), ...(it.durationMs ? { duration_ms: it.durationMs } : {}) });
        }
        return tool({ time, name: it.kind ?? 'Extension', summary: oneLine(it.query ?? ''), input: JSON.stringify(it, null, 2), format: 'json', ...(it.durationMs ? { duration_ms: it.durationMs } : {}) });
      case 'ImageView': return tool({ time, name: 'ViewImage', summary: String(it.path ?? '').replace(/^file:\/\//, ''), input: String(it.path ?? '').replace(/^file:\/\//, ''), format: 'text' });
      case 'SubAgentActivity': {
        if (it.kind === 'started') {
          const e = tool({ time, name: 'Agent', summary: it.agent_path ?? '', input: '', format: 'text' });
          const child = depth < MAX_DEPTH && codexThread(root, it.agent_thread_id);
          if (child) {
            const t = codex(readJsonl(readFileSync(child, 'utf8')), { file: child, depth: depth + 1 });
            e.agent = { type: it.agent_path, model: it.model ?? t.session.model, totals: t.totals, events: t.events };
            const task = t.events.find((x) => x.kind === 'user');
            if (task) { e.input = task.text; e.format = 'markdown'; }
            const last = [...t.events].reverse().find((x) => x.kind === 'assistant');
            if (last) e.result = last.text;
          } else e.agent = { type: it.agent_path, model: it.model ?? undefined, events: [] };
          if (it.reasoning_effort) e.agent.effort = it.reasoning_effort;
          return;
        }
        events.push({ kind: 'system', time, name: 'Sub-agent', text: `${it.agent_path ?? 'A sub-agent'} ${it.kind === 'completed' ? 'finished' : 'was messaged'}.` });
        return;
      }
      case 'CollabAgentToolCall': return tool({ time, name: `agents.${it.tool}`, summary: (it.receiver_agents ?? []).join(', '), input: JSON.stringify({ receivers: it.receiver_agents, states: it.agents_states }, null, 2), format: 'json' });
      case 'ContextCompaction': events.push({ kind: 'system', time, name: 'Compaction', text: 'The context was compacted.' }); return;
      default: return undefined;
    }
  }

  // The response items (the older formats): messages, reasoning, and calls matched to their output by call_id.
  function responseItem(p, time) {
    switch (p.type) {
      case 'message':
        if (p.role === 'user') return user(time, codexText(p.content));
        if (p.role === 'assistant') { const text = codexText(p.content).trim(); if (text) push({ kind: 'assistant', time, text }); }
        return;
      case 'reasoning': { const text = (p.summary ?? []).map((s) => s?.text).filter(Boolean).join('\n\n'); if (text) push({ kind: 'thinking', time, text }); return; }
      case 'function_call': case 'custom_tool_call': case 'local_shell_call': {
        let args = p.arguments ?? p.input ?? p.action;
        if (typeof args === 'string' && p.type === 'function_call') { try { args = JSON.parse(args); } catch { /* keep the text */ } }
        const command = args?.command ?? (p.type === 'local_shell_call' ? p.action?.command : undefined);
        const e = command != null
          ? { time, name: 'Shell', summary: oneLine(shellCommand(command)), input: shellCommand(command), format: 'shell' }
          : { time, name: p.name ?? p.type, summary: oneLine(typeof args === 'string' ? args : Object.values(args ?? {}).find((v) => typeof v === 'string') ?? ''), input: typeof args === 'string' ? args : JSON.stringify(args ?? {}, null, 2), format: typeof args === 'string' ? 'text' : 'json' };
        calls.set(p.call_id ?? p.id, tool(e));
        return;
      }
      case 'function_call_output': case 'custom_tool_call_output': case 'local_shell_call_output': {
        const call = calls.get(p.call_id);
        if (!call) return;
        let out = p.output;
        if (typeof out === 'string') { try { const j = JSON.parse(out); if (j && typeof j === 'object' && 'output' in j) out = j; } catch { /* plain text */ } }
        if (out && typeof out === 'object' && !Array.isArray(out) && 'output' in out) {
          call.result = String(out.output ?? '');
          const code = out.metadata?.exit_code;
          if (code != null) { call.exit_code = code; if (code) call.error = true; }
          if (out.metadata?.duration_seconds != null) call.duration_ms = Math.round(out.metadata.duration_seconds * 1000);
        } else call.result = typeof out === 'string' ? out : codexText(out);
        if (call.duration_ms == null) { const took = ms(call.time, time); if (took != null) call.duration_ms = took; }
        return;
      }
      default: return undefined;
    }
  }

  for (const l of lines) {
    const time = l.timestamp, p = l.payload ?? l;
    if (time) { meta.started ??= time; meta.ended = time; }
    if (l.type === 'session_meta') {
      meta.session ??= p.id; meta.cwd ??= p.cwd; meta.version ??= p.cli_version; meta.originator ??= p.originator; meta.branch ??= p.git?.branch;
      if (p.timestamp) meta.started = p.timestamp;
    } else if (l.type === 'turn_context') { meta.cwd ??= p.cwd; meta.model ??= p.model; }
    else if (l.type === 'compacted') { if (!byItems) events.push({ kind: 'system', time, name: 'Compaction', text: 'The context was compacted.' }); }
    else if (l.type === 'event_msg') {
      if (p.type === 'thread_settings_applied') meta.model ??= p.thread_settings?.model;
      else if (p.type === 'token_count' && p.info) {
        // Usage of the response just finished: on the last thing it produced.
        const last = codexTokens(p.info.last_token_usage);
        const on = [...sinceTokens].reverse().find((e) => e.kind !== 'tool' || !e.tokens) ?? sinceTokens.at(-1);
        if (on && last) on.tokens = last;
        sinceTokens = [];
        if (p.info.total_token_usage) total = codexTokens(p.info.total_token_usage);
      } else if (p.type === 'turn_aborted') events.push({ kind: 'note', time, text: 'Interrupted by the person.' });
      else if (p.type === 'item_completed' && byItems) item(p.item ?? {}, time);
    } else if (!byItems && (l.type === 'response_item' || (!l.payload && l.type))) responseItem(p, time);
    else if (!l.type && l.id && l.instructions !== undefined) meta.session ??= l.id; // the first format's header
  }
  if (total) Object.assign(totals, total);
  else for (const e of events) addTokens(totals, e.tokens);
  const agentsOf = events.filter((e) => e.agent);
  if (agentsOf.length) totals.subagents = agentsOf.length;
  return {
    title: depth ? undefined : codexTitle(root, meta.session), firstPrompt,
    session: { agent: `Codex${meta.version ? ` ${meta.version}` : ''}`, model: meta.model, project: typeof meta.cwd === 'string' ? meta.cwd.replace(/^file:\/\//, '') : undefined, branch: meta.branch, started: meta.started, ended: meta.ended, id: meta.session, source: 'codex' },
    totals, events,
  };
}

// ---- Both -------------------------------------------------------------------------------

/** The full trace's content: the home folder written ~, file paths in the project shortened, and a title. */
function finish(t, { title, home }) {
  const tilde = (s) => (home && typeof s === 'string' ? s.split(home).join('~') : s);
  const project = t.session.project;
  const inProject = (s) => (project && typeof s === 'string' ? s.split(`${project}/`).join('') : s);
  const walk = (events) => {
    for (const e of events) {
      if (e.summary != null) e.summary = inProject(e.summary);
      for (const k of ['text', 'summary', 'input', 'result']) if (e[k] != null) e[k] = tilde(e[k]);
      if (e.agent) { if (e.agent.description) e.agent.description = tilde(e.agent.description); walk(e.agent.events ?? []); }
    }
  };
  walk(t.events);
  // A message's model is worth saying only where it isn't the session's.
  const sameModel = (events, model) => { for (const e of events) { if (e.model === model) delete e.model; if (e.agent) sameModel(e.agent.events ?? [], e.agent.model ?? model); } };
  sameModel(t.events, t.session.model);
  const firstPrompt = tilde(t.firstPrompt);
  const named = tilde(title ?? t.title) ?? oneLine(firstPrompt ?? 'Agent session', 120);
  const session = Object.fromEntries(Object.entries({ ...t.session, project: tilde(project) }).filter(([, v]) => v != null && v !== ''));
  return {
    title: oneLine(named, 200),
    ...(firstPrompt && named !== firstPrompt ? { subtitle: oneLine(firstPrompt, 300) } : {}),
    session,
    totals: { ...t.totals, ...(t.cost != null ? { cost_usd: Math.round(t.cost * 100) / 100 } : {}) },
    events: t.events,
  };
}

// ---- Packing a full trace into a page and its files -------------------------------------

const EXT = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp' };
const FIELDS = ['text', 'input', 'result'];

/**
 * Split a full trace (traceFromFile, or content written by hand) into the page's content and
 * the files kept beside it: { content, files: [{ path, text } | { path, base64 }] }. Every
 * event stays in the content, each long field cut to `preview` characters and kept whole in
 * a details file; a sub-agent's events go in a file of their own. A trace small enough needs
 * no files at all.
 */
export function packTrace(full, { preview = PREVIEW } = {}) {
  const schema = typeNamed('trace').schema;
  const eventProps = schema.properties.events.items.properties;
  for (let fieldMax = 1_000_000; ; fieldMax = Math.floor(fieldMax / 4)) {
    const packed = packOnce(full, { fieldMax, eventProps });
    const bytes = packed.files.reduce((n, f) => n + (f.text != null ? Buffer.byteLength(f.text) : f.events ? Buffer.byteLength(JSON.stringify(f.events)) : f.base64.length), 0);
    if (bytes <= FILES_BUDGET || fieldMax < 5000) return fitIndex(packed, preview, schema);
  }
}

function packOnce(full, { fieldMax, eventProps }) {
  const files = [], details = [];
  let chunk = {}, chunkBytes = 0, nextId = 0, nextImage = 0, imageBytes = 0;
  const flush = () => { if (chunkBytes) { details.push(chunk); chunk = {}; chunkBytes = 0; } };
  const keepWhole = (id, whole) => {
    const size = Buffer.byteLength(JSON.stringify(whole));
    if (chunkBytes && chunkBytes + size > CHUNK_BYTES) flush();
    chunk[id] = whole; chunkBytes += size;
    return details.length; // the file it will be in
  };
  const pack = (events, prefix) => events.map((source) => {
    const e = { ...source, id: source.id ?? `${prefix}${(nextId++).toString(36)}` };
    delete e.agent; delete e.images;
    for (const k of Object.keys(e)) if (e[k] === undefined || e[k] === null) delete e[k];
    // Long fields: whole in a details file (to a limit), the page shows the start.
    const whole = {};
    for (const k of FIELDS) {
      if (typeof e[k] !== 'string') continue;
      let v = e[k];
      const max = Math.min(fieldMax, eventProps[k]?.maxLength ?? Infinity);
      if (v.length > fieldMax) { v = clip(v, fieldMax); e.truncated = true; }
      if (v.length > LONG) whole[k] = v;
      e[k] = v.length > max ? clip(v, max - 100) : v;
    }
    if (Object.keys(whole).length) e.detail = keepWhole(e.id, whole);
    // Pictures: files of their own, linked by path.
    if (source.images?.length) {
      e.images = [];
      for (const img of source.images) {
        if (imageBytes + img.data.length > 4 * 1024 * 1024) { e.images.push({ missing: true }); continue; }
        const path = `images/${(nextImage++).toString(36)}.${EXT[img.media_type] ?? 'png'}`;
        files.push({ path, base64: img.data }); imageBytes += img.data.length;
        e.images.push({ src: path });
      }
    }
    // A sub-agent: its timeline in a file of its own, opened from the call that started it.
    if (source.agent) {
      const a = source.agent, path = `agents/${e.id}.json`;
      const events = pack(a.events ?? [], `${e.id}.`);
      files.push({ path, events });
      e.agent = Object.fromEntries(Object.entries({ type: a.type, description: a.description, model: a.model, effort: a.effort, file: events.length ? path : undefined, count: events.length, totals: a.totals })
        .filter(([, v]) => v != null && v !== ''));
    }
    return e;
  });
  const events = pack(full.events ?? [], 'e');
  flush();
  details.forEach((d, i) => files.push({ path: `details/${i}.json`, text: JSON.stringify(d) }));
  return { content: { ...full, events }, files };
}

/** Fit the page's content in 1 MB: shorter previews first, then (a very long session) only its latest events. */
function fitIndex({ content, files }, preview, schema) {
  const size = (c) => Buffer.byteLength(scriptJson(c));
  const withPreview = (events, n) => events.map((e) => {
    if (e.detail == null) return e;
    const c = { ...e, more: true };
    const said = e.kind === 'user' || e.kind === 'assistant';
    for (const k of FIELDS) {
      if (typeof c[k] !== 'string' || c[k].length <= n || (said && k === 'text' && n >= PREVIEW)) continue;
      // At the last, a tool call or thinking shows its one-line summary until opened.
      if (n === 0 && !said) delete c[k];
      else c[k] = clip(c[k], Math.max(n, said ? 80 : 0));
    }
    return c;
  });
  // Small enough to show whole: no details files needed.
  if (!files.some((f) => f.events) && !content.events.some((e) => e.truncated)) {
    const inline = { ...content, events: content.events.map(({ detail, ...e }) => e) };
    if (size(inline) <= MAX_CONTENT_BYTES / 4) return { content: inline, files: files.filter((f) => !f.path.startsWith('details/')) };
  }
  let n = preview, out;
  for (;;) {
    out = { ...content, events: withPreview(content.events, n) };
    if (size(out) <= MAX_CONTENT_BYTES || n === 0) break;
    n = n > 100 ? Math.floor(n / 2) : 0;
  }
  const maxItems = schema.properties.events.maxItems;
  if (out.events.length > maxItems || size(out) > MAX_CONTENT_BYTES) {
    const events = out.events;
    const omission = (count) => ({ kind: 'note', text: `The first ${count} events are left out: the whole session is too long for one page.` });
    out.events = [omission(events.length)];
    let bytes = size(out), first = events.length;
    while (first > 0 && events.length - first + 1 < maxItems) {
      const next = Buffer.byteLength(scriptJson(events[first - 1])) + 1;
      if (bytes + next > MAX_CONTENT_BYTES) break;
      bytes += next; first--;
    }
    out.events = [omission(first), ...events.slice(first)];
  }
  // A sub-agent's file has the same previews as the page.
  const done = files.map((f) => (f.events ? { path: f.path, text: JSON.stringify({ events: withPreview(f.events, Math.min(n, PREVIEW)) }) } : f));
  return { content: out, files: done };
}
