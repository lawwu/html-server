// MCP Skills over stdio. Never infer use from discovery or a resource read:
// hosts may be inspecting instructions for approval, or serving them from cache.
import { api, token, withClient } from './client.js';
import { builtins, skillFileUri, skillHandle } from './skills.js';

const unknown = () => Object.assign(new Error('Unknown skill or resource'), { code: -32602 });

async function listSkills() {
  const skills = builtins().map(b => b.entry);
  if (!token()) return skills;
  try {
    const pins = await api('GET', '/api/skills', { auth: 'required' });
    return skills.concat(pins);
  } catch (error) {
    // The bundled workflows still work with servers predating skill pins.
    if ([401, 403, 404].includes(error.status)) return skills;
    throw error;
  }
}

async function lookup(uri, source) {
  if (typeof uri !== 'string') throw unknown();
  const builtin = builtins().find(b => b.entry.uri === uri);
  if (builtin) return source ? { uri, text: builtin.text, mimeType: 'text/markdown' } : builtin.entry;
  const key = skillHandle(uri);
  if (!key || !token()) throw unknown();
  let result;
  try {
    result = await api('GET', '/api/skills/' + key + (source ? '/source' : ''), { auth: 'required' });
  } catch (error) {
    if ([401, 403, 404].includes(error.status)) throw unknown();
    throw error;
  }
  if (result?.uri !== uri) throw unknown();
  return result;
}

export const skillUriArg = {
  type: 'string',
  description: 'Exact skill:// URI of the HTML Server skill actually used. Links your finished output to a private run, without a trace. Omit if unused or recording declined.',
};

export async function recordRun(input) {
  const builtin = builtins().find(b => b.entry.uri === skillFileUri(input.skill_uri));
  const body = JSON.stringify({ ...input, builtin_sha256: builtin?.entry.resources[0].digest.slice(7) });
  return api('POST', '/api/skills/runs', { auth: 'required', json: true, body });
}

export async function recordPublished(skill_uri, name, version, sha256) {
  if (skill_uri === undefined) return {};
  const output_page = { name, version, sha256 };
  try {
    const run = await recordRun({ skill_uri, output_page });
    return { run };
  } catch (e) {
    // This is deliberately separate from the already committed page. A
    // caller seeing a generic write failure could otherwise publish twice.
    return { run_error: `Published successfully. Run recording failed: ${e.message}. Verify list_runs before retrying add_run. Do not republish.`,
      run_input: { skill_uri, output_page } };
  }
}

export function skillRequest(method, params) {
  return withClient('mcp/' + method.replace('/', '_'), async () => {
    if (params?.cursor != null) throw Object.assign(new Error('Unknown cursor'), { code: -32602 });
    switch (method) {
      case 'resources/list': return { resources: [] };
      case 'resources/templates/list': return { resourceTemplates: [] };
      case 'skills/list': return { skills: await listSkills() };
      case 'skills/get': return { skill: await lookup(params?.uri, false) };
      case 'resources/read': return { contents: [await lookup(params?.uri, true)] };
    }
  });
}
