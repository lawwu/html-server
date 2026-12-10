import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { detectFormat, packTrace, readJsonl, traceFromFile, traceFromTranscript } from '../src/trace.js';
import { MAX_CONTENT_BYTES, renderTyped, typeNamed, validateContent, typedContent } from '../src/types.js';

const line = (o) => JSON.stringify(o);
const at = (s) => `2026-12-01T16:00:${String(s).padStart(2, '0')}Z`;
const usage = { input_tokens: 5, output_tokens: 100, cache_read_input_tokens: 1000, cache_creation_input_tokens: 200 };
const assistant = (id, s, block, extra = {}) => line({ type: 'assistant', timestamp: at(s), sessionId: 'abc', cwd: '/home/me/app', gitBranch: 'fix/x', version: '2.1.0',
  message: { id, model: 'claude-opus-5-5', role: 'assistant', content: [block], usage, ...extra } });
const user = (s, content, extra = {}) => line({ type: 'user', timestamp: at(s), cwd: '/home/me/app', message: { role: 'user', content }, ...extra });
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

const TRANSCRIPT = [
  line({ type: 'file-history-snapshot', snapshot: {} }),
  user(1, 'Fix the test in /home/me/app/test.js<system-reminder>secret harness text</system-reminder>'),
  user(1, 'hidden', { isMeta: true }),
  line({ type: 'attachment', timestamp: at(1), attachment: { type: 'session_context', context: { userEmail: 'me@example.com' } } }),
  assistant('m1', 2, { type: 'thinking', thinking: 'Look at the test.' }),
  assistant('m1', 2, { type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'npm test', description: 'Run the tests' } }),
  user(5, [{ type: 'tool_result', tool_use_id: 't1', content: 'x'.repeat(9000), is_error: true }]),
  assistant('m2', 6, { type: 'tool_use', id: 't2', name: 'Edit', input: { file_path: '/home/me/app/test.js', old_string: 'a', new_string: 'b' } }),
  user(7, [{ type: 'tool_result', tool_use_id: 't2', content: [{ type: 'text', text: 'updated' }] }],
    { toolUseResult: { filePath: '/home/me/app/test.js', structuredPatch: [{ oldStart: 3, oldLines: 1, newStart: 3, newLines: 1, lines: ['-a', '+b'] }] } }),
  line({ type: 'attachment', timestamp: at(7), attachment: { type: 'queued_command', prompt: 'also check the docs' } }),
  assistant('m4', 7, { type: 'tool_use', id: 't3', name: 'TodoWrite', input: { todos: [{ content: 'Fix it', status: 'completed' }, { content: 'Check docs', status: 'in_progress' }] } }),
  user(8, [{ type: 'tool_result', tool_use_id: 't3', content: [{ type: 'text', text: 'ok' }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: PNG } }] }]),
  line({ type: 'assistant', isSidechain: true, timestamp: at(8), message: { id: 's', content: [{ type: 'text', text: 'a subagent' }] } }),
  line({ type: 'system', subtype: 'compact_boundary', timestamp: at(8), compactMetadata: { trigger: 'auto', preTokens: 380000, postTokens: 12000 } }),
  assistant('m3', 9, { type: 'text', text: 'Fixed **it**.' }, { stop_reason: 'max_tokens', model: 'claude-sonnet-5-5' }),
  user(10, '[Request interrupted by user]'),
  line({ type: 'custom-title', customTitle: 'Fix the test' }),
  line({ type: 'cost-state', totalCostUSD: 0.4567 }),
  '{"torn',
].join('\n');

test('a Claude Code transcript becomes a full trace', () => {
  const c = traceFromTranscript(TRANSCRIPT, { home: '/home/me' });
  assert.equal(c.title, 'Fix the test');
  assert.doesNotMatch(JSON.stringify(c), /\/home\/me|me@example|secret harness/);
  assert.deepEqual(c.session, { agent: 'Claude Code 2.1.0', model: 'claude-opus-5-5', project: '~/app', branch: 'fix/x', started: at(1), ended: at(10), id: 'abc', source: 'claude-code' });
  assert.deepEqual(c.totals, { input: 20, output: 400, cache_read: 4000, cache_write: 800, tool_calls: 3, turns: 1, cost_usd: 0.46 });
  assert.deepEqual(c.events.map((e) => e.kind), ['user', 'thinking', 'tool', 'tool', 'user', 'tool', 'system', 'assistant', 'note']);
  const [ask, , bash, edit, later, todos, compacted, reply] = c.events;
  assert.equal(ask.text, 'Fix the test in ~/app/test.js'); // the reminder is gone, the home folder is ~
  assert.deepEqual([bash.name, bash.summary, bash.input, bash.format, bash.error, bash.duration_ms], ['Bash', 'Run the tests', 'npm test', 'shell', true, 3000]);
  assert.equal(bash.result.length, 9000); // whole: shortening is packTrace's
  // An edit shows the real patch, with its line numbers.
  assert.deepEqual([edit.summary, edit.input, edit.format, edit.result], ['test.js', '--- ~/app/test.js\n+++ ~/app/test.js\n@@ -3,1 +3,1 @@\n-a\n+b', 'patch', 'updated']);
  assert.deepEqual([later.text, later.mid_turn], ['also check the docs', true]);
  assert.deepEqual([todos.format, JSON.parse(todos.input), todos.summary, todos.images.length], ['todos', [{ text: 'Fix it', status: 'completed' }, { text: 'Check docs', status: 'in_progress' }], '1/2 done: Check docs', 1]);
  assert.match(compacted.text, /compacted \(auto\): 380,000 tokens before, 12,000 after/);
  assert.deepEqual([reply.text, reply.model, reply.stop_reason], ['Fixed **it**.', 'claude-sonnet-5-5', 'max_tokens']);
  assert.deepEqual(bash.tokens, { input: 5, output: 100, cache_read: 1000, cache_write: 200 }); // a message's usage once, on its last block
  assert.equal(c.events[1].tokens, undefined);
  assert.equal(bash.model, undefined); // the session's model isn't repeated
});

test('packing: every event on the page, long fields whole beside it, a small trace on its own', () => {
  const { content, files } = packTrace(traceFromTranscript(TRANSCRIPT, { home: '/home/me' }));
  assert.deepEqual(files.map((f) => f.path), ['images/0.png']); // small enough to keep whole on the page
  const todo = content.events.find((e) => e.format === 'todos');
  assert.deepEqual(todo.images, [{ src: 'images/0.png' }]);
  assert.equal(files[0].base64, PNG);
  assert.equal(content.events.find((e) => e.name === 'Bash').result.length, 9000);
  validateContent(content, typeNamed('trace').schema);
  const page = renderTyped('trace', { ...content, title: '<b>x</b>' }).toString('utf8');
  assert.ok(page.includes('<title>&lt;b&gt;x&lt;/b&gt;</title>'));
  assert.deepEqual(typedContent(Buffer.from(page)).content.events, content.events);

  // A long session: each long field cut on the page and whole in a details file, by event id.
  const big = [user(1, 'go')];
  for (let i = 0; i < 400; i++) {
    big.push(assistant(`m${i}`, 2, { type: 'tool_use', id: `t${i}`, name: 'Read', input: { file_path: `/f${i}` } }));
    big.push(user(3, [{ type: 'tool_result', tool_use_id: `t${i}`, content: `${i}:${'y'.repeat(20000)}` }]));
  }
  const packed = packTrace(traceFromTranscript(big.join('\n'), { home: '/nowhere' }));
  assert.ok(Buffer.byteLength(JSON.stringify(packed.content)) < MAX_CONTENT_BYTES);
  assert.equal(packed.content.events.length, 401);
  validateContent(packed.content, typeNamed('trace').schema);
  const details = Object.assign({}, ...packed.files.filter((f) => f.path.startsWith('details/')).map((f) => JSON.parse(f.text)));
  assert.ok(packed.files.every((f) => Buffer.byteLength(f.text ?? '') < 1024 * 1024)); // each file fits a Cloudflare row
  const read = packed.content.events.at(-1);
  assert.deepEqual([read.more, read.result.length < 2100, packed.files[read.detail].path], [true, true, `details/${read.detail}.json`]);
  assert.equal(details[read.id].result, `399:${'y'.repeat(20000)}`);
  assert.ok(packed.content.events.every((e, i) => !i || e.id));
});

test('a session too long for a page keeps every event, with only summaries, and the oldest go last', () => {
  const html = Array.from({ length: 8 }, () => user(1, '<'.repeat(57000))).join('\n');
  const many = Array.from({ length: 5001 }, (_, i) => user(1, String(i))).join('\n');
  for (const transcript of [html, many]) {
    const { content } = packTrace(traceFromTranscript(transcript));
    const published = typedContent(renderTyped('trace', content)).content;
    assert.equal(published.events.length, transcript === many ? 5001 : 8);
    assert.equal(published.events.at(-1).kind, 'user');
  }
  const huge = Array.from({ length: 20001 }, (_, i) => user(1, String(i))).join('\n');
  const { content } = packTrace(traceFromTranscript(huge));
  assert.match(content.events[0].text, /events are left out/);
  assert.equal(traceFromTranscript(user(1, '/home/me/a'), { home: '/home/me' }).title, '~/a');
  validateContent(typeNamed('trace').example, typeNamed('trace').schema);
});

// Codex's newest format: an item_completed event for each finished item.
const codexLine = (s, type, payload) => line({ timestamp: at(s), type, payload });
const item = (s, it) => codexLine(s, 'event_msg', { type: 'item_completed', item: it });
const CODEX = (child) => [
  codexLine(0, 'session_meta', { id: 'thread-1', timestamp: at(0), cwd: '/home/me/app', cli_version: '0.173.0', git: { branch: 'main' } }),
  codexLine(0, 'event_msg', { type: 'thread_settings_applied', thread_settings: { model: 'gpt-6' } }),
  codexLine(0, 'response_item', { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'You are Codex' }] }),
  item(1, { type: 'UserMessage', content: [{ type: 'text', text: 'Review the change' }] }),
  item(2, { type: 'Reasoning', summary_text: ['**Reading the diff**'], raw_content: [] }),
  item(2, { type: 'Reasoning', summary_text: [], raw_content: [] }),
  item(4, { type: 'CommandExecution', command: ['/bin/zsh', '-lc', 'git diff'], parsed_cmd: [{ cmd: 'git diff' }], aggregated_output: 'diff --git', exit_code: 1, duration: { secs: 1, nanos: 500000000 } }),
  codexLine(4, 'event_msg', { type: 'token_count', info: { last_token_usage: { input_tokens: 100, cached_input_tokens: 60, output_tokens: 20, reasoning_output_tokens: 5 }, total_token_usage: { input_tokens: 100, cached_input_tokens: 60, output_tokens: 20, reasoning_output_tokens: 5 } } }),
  item(5, { type: 'FileChange', changes: { '/home/me/app/a.js': { type: 'update', unified_diff: '@@ -1 +1 @@\n-a\n+b' } }, status: 'completed' }),
  item(6, { type: 'McpToolCall', server: 'gh', tool: 'pr_view', arguments: { number: 71 }, result: { content: [{ type: 'text', text: 'PR 71' }], isError: false }, duration: { secs: 0, nanos: 2e6 } }),
  item(7, { type: 'SubAgentActivity', kind: 'started', agent_thread_id: child, agent_path: '/root/standards', model: 'gpt-6', reasoning_effort: 'high' }),
  item(8, { type: 'Extension', kind: 'web.search', action: { queries: ['node test runner'] }, results: [{ title: 'Docs', url: 'https://nodejs.org', snippet: 'node:test' }] }),
  item(9, { type: 'AgentMessage', content: [{ type: 'Text', text: 'Looks good.' }], phase: 'final_answer' }),
  item(9, { type: 'ContextCompaction' }),
].join('\n');

test('a Codex session, in its newest format, with a sub-agent thread and its name', () => {
  const home = mkdtempSync(join(tmpdir(), 'codex-'));
  try {
    const day = join(home, '.codex', 'sessions', '2026', '12', '01');
    mkdirSync(day, { recursive: true });
    writeFileSync(join(home, '.codex', 'session_index.jsonl'), line({ id: 'thread-1', thread_name: 'Review PR 71' }) + '\n');
    writeFileSync(join(day, 'rollout-2026-12-01T16-00-07-thread-2.jsonl'), [
      item(7, { type: 'UserMessage', content: [{ type: 'text', text: 'Check the standards' }] }),
      item(8, { type: 'AgentMessage', content: [{ type: 'Text', text: 'Two problems.' }], phase: 'final_answer' }),
    ].join('\n'));
    const file = join(day, 'rollout-2026-12-01T16-00-00-thread-1.jsonl');
    writeFileSync(file, CODEX('thread-2'));
    assert.equal(detectFormat(readJsonl(CODEX('x'))), 'codex');
    const c = traceFromFile(file, { home: '/home/me' });
    assert.equal(c.title, 'Review PR 71');
    assert.deepEqual(c.session, { agent: 'Codex 0.173.0', model: 'gpt-6', project: '~/app', branch: 'main', started: at(0), ended: at(9), id: 'thread-1', source: 'codex' });
    assert.deepEqual(c.totals, { input: 40, output: 20, cache_read: 60, cache_write: 0, reasoning: 5, tool_calls: 5, turns: 1, subagents: 1 });
    assert.deepEqual(c.events.map((e) => e.name ?? e.kind), ['user', 'thinking', 'Shell', 'ApplyPatch', 'gh.pr_view', 'Agent', 'WebSearch', 'assistant', 'Compaction']);
    const [, thinking, shell, change, mcp, agent, search, answer] = c.events;
    assert.equal(thinking.text, '**Reading the diff**');
    assert.deepEqual([shell.input, shell.result, shell.exit_code, shell.error, shell.duration_ms, shell.time], ['git diff', 'diff --git', 1, true, 1500, '2026-12-01T16:00:02.500Z']);
    assert.deepEqual(shell.tokens, { input: 40, output: 20, cache_read: 60, cache_write: 0, reasoning: 5 });
    assert.deepEqual([change.format, change.input, change.summary], ['patch', '--- ~/app/a.js\n+++ ~/app/a.js\n@@ -1 +1 @@\n-a\n+b', 'a.js']);
    assert.deepEqual([mcp.result, mcp.duration_ms], ['PR 71', 2]);
    assert.deepEqual([agent.input, agent.result, agent.agent.type, agent.agent.effort, agent.agent.events.map((e) => e.kind)], ['Check the standards', 'Two problems.', '/root/standards', 'high', ['user', 'assistant']]);
    assert.match(search.result, /https:\/\/nodejs.org/);
    assert.equal(answer.final, true);
    // Packed: the sub-agent's timeline is a file of its own.
    const { content, files } = packTrace(c);
    const a = content.events.find((e) => e.agent);
    assert.deepEqual(a.agent, { type: '/root/standards', model: 'gpt-6', effort: 'high', file: `agents/${a.id}.json`, count: 2, totals: c.events[5].agent.totals });
    assert.deepEqual(JSON.parse(files.find((f) => f.path === a.agent.file).text).events.map((e) => e.text), ['Check the standards', 'Two problems.']);
    validateContent(content, typeNamed('trace').schema);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('Codex\'s older formats: the response items, wrapped or on their own', () => {
  const items = [
    { type: 'message', role: 'user', content: [{ type: 'input_text', text: '<environment_context>\n<cwd>/x</cwd>\n</environment_context>' }] },
    { type: 'message', role: 'user', content: [{ type: 'input_text', text: '# Context from my IDE setup:\n\n## Open tabs: a\n\n## My request for Codex:\nexplain this' }] },
    { type: 'reasoning', summary: [{ type: 'summary_text', text: 'Look around' }] },
    { type: 'function_call', name: 'shell', call_id: 'c1', arguments: JSON.stringify({ command: ['bash', '-lc', 'ls'] }) },
    { type: 'function_call_output', call_id: 'c1', output: JSON.stringify({ output: 'README.md', metadata: { exit_code: 0, duration_seconds: 0.2 } }) },
    { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'It is a library.' }] },
  ];
  const flat = [line({ id: 'old', timestamp: at(0), instructions: null }), ...items.map(line)].join('\n');
  const wrapped = items.map((p, i) => codexLine(i, 'response_item', p)).join('\n');
  for (const text of [flat, wrapped]) {
    const c = traceFromTranscript(text);
    assert.equal(c.session.source, 'codex');
    assert.equal(c.title, 'explain this');
    assert.deepEqual(c.events.map((e) => e.kind), ['user', 'thinking', 'tool', 'assistant']);
    assert.deepEqual([c.events[2].input, c.events[2].result, c.events[2].exit_code, c.events[2].duration_ms], ['ls', 'README.md', 0, 200]);
  }
});

test('Claude Code sub-agents beside a session are read with it, as timelines of their own', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cc-'));
  try {
    const session = join(dir, 's1.jsonl');
    writeFileSync(session, [
      user(1, 'Find the docs'),
      assistant('m1', 2, { type: 'tool_use', id: 'task1', name: 'Agent', input: { description: 'Fetch the page', prompt: 'Read https://example.com', subagent_type: 'web-fetch' } }),
      user(9, [{ type: 'tool_result', tool_use_id: 'task1', content: [{ type: 'text', text: 'It says hello.' }] }], { toolUseResult: { agentId: 'a1' } }),
    ].join('\n'));
    mkdirSync(join(dir, 's1', 'subagents'), { recursive: true });
    writeFileSync(join(dir, 's1', 'subagents', 'agent-a1.meta.json'), line({ agentType: 'web-fetch', description: 'Fetch the page', toolUseId: 'task1', model: 'claude-haiku-5-5' }));
    writeFileSync(join(dir, 's1', 'subagents', 'agent-a1.jsonl'), [
      user(3, 'Read https://example.com', { isSidechain: true }),
      assistant('x1', 4, { type: 'tool_use', id: 'f1', name: 'WebFetch', input: { url: 'https://example.com' } }, { model: 'claude-haiku-5-5' }),
      user(5, [{ type: 'tool_result', tool_use_id: 'f1', content: 'hello' }], { isSidechain: true }),
      assistant('x2', 6, { type: 'text', text: 'It says hello.' }, { model: 'claude-haiku-5-5' }),
    ].join('\n'));
    writeFileSync(join(dir, 's1', 'custom-title.json'), line({ customTitle: 'Docs hunt' }));
    const c = traceFromFile(session, { home: '/home/me' });
    assert.equal(c.title, 'Docs hunt');
    const call = c.events[1];
    assert.deepEqual([call.format, call.input, call.agent.type, call.agent.model, call.agent.events.map((e) => e.name ?? e.kind)], ['markdown', 'Read https://example.com', 'web-fetch', 'claude-haiku-5-5', ['user', 'WebFetch', 'assistant']]);
    assert.equal(c.totals.subagents, 1);
    assert.ok(c.totals.subagent_tokens > 0);
    assert.equal(call.agent.events[2].model, undefined); // the sub-agent's own model isn't repeated
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
