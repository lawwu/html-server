// An agent's session, as content for the trace page type: what the person asked, what the
// agent said and thought, and each tool call with its input and result. traceFromTranscript
// reads a Claude Code transcript (the .jsonl under ~/.claude/projects/...) and keeps only
// what a reader needs, cut to fit a page: long tool output is shortened, the home folder is
// written ~, and anything the session kept for itself (API request copies, file snapshots,
// hook bookkeeping, subagents' own turns) is left out.
import { homedir } from 'node:os';
import { MAX_CONTENT_BYTES, scriptJson, typeNamed } from './types.js';

const TEXT_MAX = 60000; // the schema's maxLength for text and results

const clip = (s, n) => (s.length <= n ? s : `${s.slice(0, n)}\n… (${(s.length - n).toLocaleString('en-US')} more characters)`);
const ms = (a, b) => (a && b ? Math.max(0, Date.parse(b) - Date.parse(a)) : undefined);
const oneLine = (s, n = 160) => { const l = String(s ?? '').replace(/\s+/g, ' ').trim(); return l.length > n ? `${l.slice(0, n - 1)}…` : l; };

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

const blockText = (content) => (typeof content === 'string' ? content
  : Array.isArray(content) ? content.map((b) => (b.type === 'text' ? b.text : b.type === 'image' ? '[image]' : '')).filter(Boolean).join('\n') : '');

/** A tool call's input as a reader wants it: the command, the file and its change, or the JSON. */
function toolInput(name, input = {}) {
  const i = input ?? {};
  if (name === 'Bash' && typeof i.command === 'string') return { summary: i.description || oneLine(i.command), input: i.command, format: 'shell' };
  if ((name === 'Edit' || name === 'MultiEdit') && i.file_path) {
    const edits = name === 'MultiEdit' ? i.edits ?? [] : [i];
    const diff = edits.map((e) => [...String(e.old_string ?? '').split('\n').map((l) => `- ${l}`), ...String(e.new_string ?? '').split('\n').map((l) => `+ ${l}`)].join('\n')).join('\n…\n');
    return { summary: i.file_path, input: diff, format: 'diff' };
  }
  if (name === 'Write' && i.file_path) return { summary: i.file_path, input: String(i.content ?? ''), format: 'text' };
  if (name === 'Read' && i.file_path) return { summary: `${i.file_path}${i.offset ? `:${i.offset}` : ''}`, input: JSON.stringify(i, null, 2), format: 'json' };
  const first = i.description ?? i.pattern ?? i.query ?? i.url ?? i.file_path ?? i.path ?? i.prompt ?? i.command ?? i.action;
  return { summary: oneLine(first ?? Object.values(i).find((v) => typeof v === 'string') ?? ''), input: JSON.stringify(i, null, 2), format: 'json' };
}

const usageOf = (u) => u && ({
  input: u.input_tokens ?? 0, output: u.output_tokens ?? 0,
  cache_read: u.cache_read_input_tokens ?? 0, cache_write: u.cache_creation_input_tokens ?? 0,
});

/**
 * Trace content from a transcript's text (JSON Lines). Options: title, home (the folder
 * written ~; default this machine's), limit (characters kept of each tool result; default
 * 4000, lowered as needed to fit a page).
 */
export function traceFromTranscript(jsonl, { title, home = homedir(), limit = 4000 } = {}) {
  const lines = [];
  for (const raw of String(jsonl).split('\n')) {
    if (!raw.trim()) continue;
    try { lines.push(JSON.parse(raw)); } catch { /* a torn last line */ }
  }
  const events = [], tools = new Map(), usages = new Map();
  const meta = {}, totals = { input: 0, output: 0, cache_read: 0, cache_write: 0, tool_calls: 0, turns: 0 };
  let customTitle, cost, firstPrompt, lastAssistant;

  for (const l of lines) {
    if (l.type === 'custom-title' && l.customTitle) customTitle = l.customTitle;
    if (l.type === 'cost-state' && typeof l.totalCostUSD === 'number') cost = l.totalCostUSD;
    if (l.type === 'summary' && l.summary) events.push({ kind: 'note', text: `Earlier context summarised: ${l.summary}` });
    if (l.isSidechain || !l.message || (l.type !== 'user' && l.type !== 'assistant')) continue;
    meta.started ??= l.timestamp;
    if (l.timestamp) meta.ended = l.timestamp;
    meta.cwd ??= l.cwd; meta.branch ??= l.gitBranch; meta.agent_version ??= l.version; meta.session ??= l.sessionId;
    const { content } = l.message;

    if (l.type === 'user') {
      if (l.isMeta) continue;
      if (l.isCompactSummary) { events.push({ kind: 'note', time: l.timestamp, text: 'The conversation was compacted here: what came before was summarised for the agent.' }); continue; }
      const blocks = typeof content === 'string' ? [{ type: 'text', text: content }] : content ?? [];
      const said = [];
      for (const b of blocks) {
        if (b.type === 'tool_result') {
          const call = tools.get(b.tool_use_id);
          if (!call) continue;
          call.result = blockText(b.content);
          if (b.is_error) call.error = true;
          const took = ms(call.time, l.timestamp);
          if (took != null) call.duration_ms = took;
        } else if (b.type === 'text') said.push(userText(b.text));
        else if (b.type === 'image') said.push('[image]');
      }
      const text = said.filter(Boolean).join('\n\n');
      if (!text) continue;
      if (/^\[Request interrupted by user/.test(text)) { events.push({ kind: 'note', time: l.timestamp, text: 'Interrupted by the person.' }); continue; }
      // What the app said to the agent (a session's report, a CI event), not the person.
      const event = text.match(/^<([a-z][\w-]*)>([\s\S]*)<\/\1>$/);
      if (event) { events.push({ kind: 'note', time: l.timestamp, text: `${event[1]}: ${oneLine(event[2], 400)}` }); continue; }
      firstPrompt ??= text;
      totals.turns++;
      events.push({ kind: 'user', time: l.timestamp, text });
      continue;
    }

    // An assistant message is written one content block per line, each repeating its usage.
    const m = l.message;
    if (m.model && m.model !== '<synthetic>') meta.model ??= m.model;
    for (const b of Array.isArray(content) ? content : [{ type: 'text', text: String(content ?? '') }]) {
      let e;
      if (b.type === 'text' && b.text?.trim()) e = { kind: 'assistant', time: l.timestamp, text: b.text.trim() };
      else if (b.type === 'thinking' && b.thinking?.trim()) e = { kind: 'thinking', time: l.timestamp, text: b.thinking.trim(), ...(l.thinkingDurationMs >= 100 ? { duration_ms: l.thinkingDurationMs } : {}) };
      else if (b.type === 'tool_use') {
        const { summary, input, format } = toolInput(b.name, b.input);
        e = { kind: 'tool', time: l.timestamp, name: b.name, summary, input, format };
        tools.set(b.id, e);
        totals.tool_calls++;
      }
      if (!e) continue;
      events.push(e);
      lastAssistant = { e, id: m.id };
    }
    // Its usage, as of its last line, goes on its last event.
    if (m.id && m.usage) usages.set(m.id, { u: usageOf(m.usage), e: lastAssistant?.id === m.id ? lastAssistant.e : usages.get(m.id)?.e });
  }
  for (const { u, e } of usages.values()) {
    if (e) e.tokens = u;
    for (const k of ['input', 'output', 'cache_read', 'cache_write']) totals[k] += u[k];
  }

  // The home folder as ~, in everything shown.
  const tilde = (s) => (home && typeof s === 'string' ? s.split(home).join('~') : s);
  // A tool's one line names a file in the project by its path there.
  const inProject = (s) => (meta.cwd && typeof s === 'string' ? s.split(`${meta.cwd}/`).join('') : s);
  for (const e of events) {
    if (e.summary != null) e.summary = inProject(e.summary);
    for (const k of ['text', 'summary', 'input', 'result']) if (e[k] != null) e[k] = tilde(e[k]);
  }

  firstPrompt = tilde(firstPrompt);
  const named = tilde(title ?? customTitle) ?? oneLine(firstPrompt ?? 'Agent session', 120);
  const content = {
    title: oneLine(named, 200),
    ...(firstPrompt && named !== firstPrompt ? { subtitle: oneLine(firstPrompt, 300) } : {}),
    session: {
      agent: `Claude Code${meta.agent_version ? ` ${meta.agent_version}` : ''}`,
      ...(meta.model ? { model: meta.model } : {}),
      ...(meta.cwd ? { project: tilde(meta.cwd) } : {}),
      ...(meta.branch && meta.branch !== 'HEAD' ? { branch: meta.branch } : {}),
      ...(meta.started ? { started: meta.started } : {}),
      ...(meta.ended ? { ended: meta.ended } : {}),
      ...(meta.session ? { id: meta.session } : {}),
    },
    totals: { ...totals, ...(cost != null ? { cost_usd: Math.round(cost * 100) / 100 } : {}) },
    events,
  };
  return fit(content, limit);
}

/** Shorten tool output, then inputs and thinking, until the content fits in a page. */
function fit(content, limit) {
  const schema = typeNamed('trace').schema;
  const eventSchema = schema.properties.events;
  // Apply the same field limits as the renderer, including optional transcript metadata.
  function fitStrings(record, properties) {
    for (const [key, value] of Object.entries(record)) {
      const max = properties[key]?.maxLength;
      if (max && typeof value === 'string' && value.length > max) record[key] = value.slice(0, max - 1) + '…';
    }
  }
  fitStrings(content.session, schema.properties.session.properties);
  const size = () => Buffer.byteLength(scriptJson(content));
  const cut = (n, thinking = false) => {
    for (const e of content.events) {
      for (const k of ['result', 'input', ...(thinking && e.kind === 'thinking' ? ['text'] : [])]) {
        if (typeof e[k] === 'string' && e[k].length > n) { e[k] = clip(e[k], n); e.truncated = true; }
      }
    }
  };
  limit = Math.max(0, Math.min(limit, 64000));
  cut(limit);
  for (const e of content.events) if (e.text?.length > TEXT_MAX) { e.text = clip(e.text, TEXT_MAX - 100); e.truncated = true; }
  for (const e of content.events) fitStrings(e, eventSchema.items.properties);
  // Thinking is cut only once tool output is down to a few lines.
  for (let n = limit; size() > MAX_CONTENT_BYTES && n > 200; n = Math.floor(n / 2)) cut(n, n <= 1000);
  // Still too big: keep the most recent events, saying so.
  if (content.events.length > eventSchema.maxItems || size() > MAX_CONTENT_BYTES) {
    const events = content.events;
    const omission = (count) => ({ kind: 'note', text: `The first ${count} events are left out: the whole session is too long for one page.` });
    // Reserve the longest possible omission notice and keep the largest suffix that fits.
    content.events = [omission(events.length)];
    let bytes = size(), first = events.length;
    while (first > 0 && events.length - first + 1 < eventSchema.maxItems) {
      const next = Buffer.byteLength(scriptJson(events[first - 1])) + 1;
      if (bytes + next > MAX_CONTENT_BYTES) break;
      bytes += next;
      first--;
    }
    content.events = [omission(first), ...events.slice(first)];
  }
  return content;
}
