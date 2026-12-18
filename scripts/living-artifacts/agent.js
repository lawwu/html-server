// Standalone example client. No Store imports or owner credentials. The only
// server interface is html-server mcp, started exactly as an AI app starts it.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { name, spec, update } from './report.js';

if (!process.env.HTML_SERVER_TOKEN?.startsWith('hm_') || !process.env.HTML_SERVER_URL) {
  throw new Error('Use the demo’s maintenance key and HTML Server URL');
}
const child = spawn(process.execPath, [fileURLToPath(new URL('../../src/cli.js', import.meta.url)), 'mcp'], { stdio: ['pipe', 'pipe', 'inherit'] });
const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
const exited = once(child, 'exit');
let next = 0;

async function rpc(method, params) {
  const id = ++next;
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  const line = await lines.next();
  if (line.done) throw new Error('MCP disconnected');
  const response = JSON.parse(line.value);
  if (response.id !== id || response.error) throw new Error(response.error?.message || 'Unexpected MCP response');
  if (response.result.isError) throw new Error(response.result.content[0].text);
  return response.result;
}

async function tool(name, args) {
  const result = await rpc('tools/call', { name, arguments: args });
  return result.structuredContent;
}

async function prepare() {
  await rpc('initialize', { protocolVersion: '2025-06-18', clientInfo: { name: 'experiment-demo', version: '1' }, capabilities: {} });
  child.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
  const { tools } = await rpc('tools/list');
  if (tools.some((t) => !['list_stale_pages', 'get_maintenance', 'propose_update'].includes(t.name))) throw new Error('Expected a restricted key');
  let offset = 0, page;
  do {
    const batch = await tool('list_stale_pages', { offset });
    page = batch.pages.find((p) => p.name === name);
    offset = batch.next_offset;
  } while (!page && offset != null);
  if (!page || page.pending) throw new Error('No update needed, or a review is already pending');
  const plan = await tool('get_maintenance', { name });
  // This example knows one recipe. A spec is data, never a command, script or
  // path to execute. Stop on new requirements instead of claiming we met them.
  if (plan.pending || plan.next_source_offset != null || !isDeepStrictEqual(plan.spec, spec)) {
    throw new Error('Review the changed instructions, pending review or incomplete source');
  }
  const revision = update(plan.source);
  return tool('propose_update', {
    name, base_version: plan.base_version, spec_revision: plan.spec_revision, ...revision,
  });
}

try {
  console.log(JSON.stringify(await prepare()));
} finally {
  child.stdin.end();
  await exited;
}
