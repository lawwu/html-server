import { test } from 'node:test';
import assert from 'node:assert/strict';
import { traceFromTranscript } from '../src/trace.js';
import { renderTyped, typeNamed, validateContent, typedContent } from '../src/types.js';

const line = (o) => JSON.stringify(o);
const at = (s) => `2026-12-01T16:00:${String(s).padStart(2, '0')}Z`;
const usage = { input_tokens: 5, output_tokens: 100, cache_read_input_tokens: 1000, cache_creation_input_tokens: 200 };
const assistant = (id, s, block) => line({ type: 'assistant', timestamp: at(s), sessionId: 'abc', cwd: '/home/me/app', gitBranch: 'fix/x', version: '2.1.0',
  message: { id, model: 'claude-opus-5-5', role: 'assistant', content: [block], usage } });
const user = (s, content, extra = {}) => line({ type: 'user', timestamp: at(s), cwd: '/home/me/app', message: { role: 'user', content }, ...extra });

const TRANSCRIPT = [
  line({ type: 'file-history-snapshot', snapshot: {} }),
  user(1, 'Fix the test in /home/me/app/test.js<system-reminder>secret harness text</system-reminder>'),
  user(1, 'hidden', { isMeta: true }),
  assistant('m1', 2, { type: 'thinking', thinking: 'Look at the test.' }),
  assistant('m1', 2, { type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'npm test', description: 'Run the tests' } }),
  user(5, [{ type: 'tool_result', tool_use_id: 't1', content: 'x'.repeat(9000), is_error: true }]),
  assistant('m2', 6, { type: 'tool_use', id: 't2', name: 'Edit', input: { file_path: '/home/me/app/test.js', old_string: 'a', new_string: 'b' } }),
  user(7, [{ type: 'tool_result', tool_use_id: 't2', content: [{ type: 'text', text: 'updated' }] }]),
  line({ type: 'assistant', isSidechain: true, timestamp: at(8), message: { id: 's', content: [{ type: 'text', text: 'a subagent' }] } }),
  assistant('m3', 9, { type: 'text', text: 'Fixed **it**.' }),
  user(10, '[Request interrupted by user]'),
  line({ type: 'custom-title', customTitle: 'Fix the test' }),
  line({ type: 'cost-state', totalCostUSD: 0.4567 }),
  '{"torn',
].join('\n');

test('a Claude Code transcript becomes trace content', () => {
  const c = traceFromTranscript(TRANSCRIPT, { home: '/home/me' });
  assert.equal(c.title, 'Fix the test');
  assert.doesNotMatch(JSON.stringify(c), /\/home\/me/);
  assert.deepEqual(c.session, { agent: 'Claude Code 2.1.0', model: 'claude-opus-5-5', project: '~/app', branch: 'fix/x', started: at(1), ended: at(10), id: 'abc' });
  assert.deepEqual(c.totals, { input: 15, output: 300, cache_read: 3000, cache_write: 600, tool_calls: 2, turns: 1, cost_usd: 0.46 });
  assert.deepEqual(c.events.map((e) => e.kind), ['user', 'thinking', 'tool', 'tool', 'assistant', 'note']);
  const [ask, , bash, edit, reply] = c.events;
  assert.equal(ask.text, 'Fix the test in ~/app/test.js'); // the reminder is gone, the home folder is ~
  assert.deepEqual([bash.name, bash.summary, bash.input, bash.format, bash.error, bash.duration_ms, bash.truncated], ['Bash', 'Run the tests', 'npm test', 'shell', true, 3000, true]);
  assert.ok(bash.result.length < 4100 && bash.result.endsWith('(5,000 more characters)'));
  assert.deepEqual([edit.summary, edit.input, edit.format, edit.result], ['test.js', '- a\n+ b', 'diff', 'updated']);
  assert.equal(reply.text, 'Fixed **it**.');
  assert.deepEqual(bash.tokens, { input: 5, output: 100, cache_read: 1000, cache_write: 200 }); // a message's usage once, on its last block
  assert.equal(c.events[1].tokens, undefined);
  // It follows the type's schema, and the page carries it as data, not markup.
  validateContent(c, typeNamed('trace').schema);
  const page = renderTyped('trace', { ...c, title: '<b>x</b>' }).toString('utf8');
  assert.ok(page.includes('<title>&lt;b&gt;x&lt;/b&gt;</title>'));
  assert.deepEqual(typedContent(Buffer.from(page)).content.events, c.events);
});

test('a session too long for a page is shortened to fit', () => {
  const big = [user(1, 'go')];
  for (let i = 0; i < 400; i++) {
    big.push(assistant(`m${i}`, 2, { type: 'tool_use', id: `t${i}`, name: 'Read', input: { file_path: `/f${i}` } }));
    big.push(user(3, [{ type: 'tool_result', tool_use_id: `t${i}`, content: 'y'.repeat(20000) }]));
  }
  const c = traceFromTranscript(big.join('\n'), { home: '/nowhere' });
  assert.ok(Buffer.byteLength(JSON.stringify(c)) < 1024 * 1024);
  assert.equal(c.events.length, 401);
  validateContent(c, typeNamed('trace').schema);
  assert.equal(typeNamed('trace').example.events.length > 5, true);
  validateContent(typeNamed('trace').example, typeNamed('trace').schema);
});

test('HTML-heavy transcripts and long sessions publish within the trace schema', () => {
  const html = Array.from({ length: 8 }, () => user(1, '<'.repeat(57000))).join('\n');
  const many = Array.from({ length: 5001 }, (_, i) => user(1, String(i))).join('\n');
  for (const transcript of [html, many]) {
    const content = traceFromTranscript(transcript);
    const published = typedContent(renderTyped('trace', content)).content;
    assert.match(published.events[0].text, /events are left out/);
    assert.equal(published.events.at(-1).kind, 'user');
  }
  assert.equal(traceFromTranscript(user(1, '/home/me/a'), { home: '/home/me' }).title, '~/a');
});
