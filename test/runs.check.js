// Real contributors in separate browser contexts, talking to a disposable server.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { chromium } from 'playwright';
import { backend } from './fixture.js';
import { fixture } from './page-fixture.js';

async function setup(t) {
  const { base, tokens, request, get, invite } = await fixture(t, backend);
  const browser = await chromium.launch({ headless: true, ...(process.env.PLAYWRIGHT_EXECUTABLE_PATH ? { executablePath: process.env.PLAYWRIGHT_EXECUTABLE_PATH } : {}) });
  const errors = [];
  t.after(async () => { await browser.close(); assert.deepEqual(errors, []); });
  async function tab(user, width = 1400) {
    const context = await browser.newContext({ viewport: { width, height: 940 } });
    const page = await context.newPage();
    page.setDefaultTimeout(5500);
    page.on('pageerror', (error) => errors.push(error.message));
    if (user) await page.addInitScript((token) => { if (window === top) localStorage.setItem('artifact_token', token); }, tokens[user]);
    return page;
  }
  return { base, get, request, invite, tokens, tab };
}

const button = (scope, name) => scope.getByRole('button', { name, exact: true });
const link = (scope, name) => scope.getByRole('link', { name, exact: true });

test('create a prompt, edit the source and select a previous version', async (t) => {
  const { base, get, tab } = await setup(t);
  const p = await tab('owner');
  await p.goto(base + '/');
  await link(p, 'Prompts').click();
  await button(p, 'New prompt').click();
  const form = p.getByRole('dialog');
  await form.getByLabel('Page path').fill('ship.md');
  await form.getByLabel('Title').fill('Launch decision');
  await form.getByLabel('Prompt text').fill('Review the results <img src=x onerror="window.bad=true">');
  await form.getByLabel('Private').uncheck();
  await button(form, 'Create prompt').click();
  await p.getByRole('heading', { name: 'Launch decision' }).waitFor();
  assert.equal((await get(null, '/api/artifacts/ship.md')).kind, 'prompt');
  await link(p, 'Prompt').click();
  await button(p, 'New version').click();
  await form.getByLabel('Prompt text').fill('Review the results and cite every claim.');
  await form.getByLabel('Version note').fill('Require citations');
  await button(form, 'Publish v2').click();
  await p.waitForURL((url) => url.searchParams.get('v') === '2');
  await p.locator('#run-version').waitFor();
  assert.equal(await p.locator('#run-version').inputValue(), '2');
  await link(p, 'History').click();
  await p.getByText('Require citations', { exact: true }).first().waitFor();
  await p.locator('#run-version').selectOption('1');
  await p.waitForURL((url) => url.searchParams.get('v') === '1');
  await link(p, 'Prompt').click();
  await p.getByText(/Review the results <img/).waitFor();
  assert.equal(await p.evaluate(() => window.bad), undefined);
  assert.equal(await p.locator('#run-version').inputValue(), '1');
});

test('a live gallery refresh opens a newly promoted private note as a skill', async (t) => {
  const { base, request, invite, tab } = await setup(t);
  const api = '/api/artifacts/recipe.md';
  await request('owner', 'PUT', api + '?visibility=private', '# Recipe', 201);
  await invite('viewer', 'viewer', 'recipe.md');
  const p = await tab('viewer');
  await p.goto(base + '/?scope=shared');
  const card = p.locator('.card[data-slug="recipe.md"]');
  const thumbnail = card.locator('.thumb');
  assert.equal(await thumbnail.getAttribute('href'), '/review/recipe.md');
  await request('owner', 'PUT', api + '?kind=skill&base=1', '# Recipe\nFollow these steps.');
  await p.locator('#q').fill('Recipe');
  await card.locator('.page-kind').waitFor();
  assert.equal(await thumbnail.getAttribute('href'), '/review/recipe.md/runs');
  assert.equal(await card.getAttribute('data-kind'), 'skill');
  await thumbnail.click();
  await p.getByText('No runs for v2 yet').waitFor();
});

test('contribute against an older skill, inspect the trace privately and control exactly what guests see', async (t) => {
  const { base, tab, request, get } = await setup(t);
  const skill = '/api/artifacts/report/SKILL.md';
  await request('owner', 'PUT', skill, '# Experiment report', 201);
  await request('owner', 'PUT', skill, '# Experiment report\nInclude confidence intervals.');
  await request('other', 'PUT', '/api/artifacts/launch.prompt.md', 'Should we ship?', 201);
  const p = await tab('other'), guest = await tab(null, 375);
  await p.goto(base + '/report/SKILL.md?v=1');
  await button(p, '+ Add run').click();
  const form = p.getByRole('dialog');
  await form.getByLabel('Run title').fill('Onboarding results');
  await form.getByLabel('Agent', { exact: true }).fill('Codex');
  await form.getByLabel('Output files').setInputFiles([
    { name: 'result.html', mimeType: 'text/html', buffer: Buffer.from('<h1>Hold</h1><script>parent.bad=true</script><img src="/outside-preview">') },
    { name: 'values.csv', mimeType: 'text/csv', buffer: Buffer.from('id,value\nA,1\nB,2') },
  ]);
  await form.getByLabel('Trace file').setInputFiles({ name: 'events.jsonl', mimeType: 'text/plain', buffer: Buffer.from('{"tool":"read","path":"sensitive.csv"}\n{"tool":"write"}\n') });
  await form.getByText('Link pages').click();
  await form.getByLabel('Prompt page').selectOption('launch.prompt.md');
  await form.getByLabel('Prompt version').selectOption('1');
  await button(form, 'Save run').click();
  await p.getByRole('heading', { name: 'Onboarding results' }).waitFor();
  const [run] = await get('other', skill + '/runs');
  assert.deepEqual([run.visibility, run.skill.version, run.prompt.version], ['private', 1, 1]);
  assert.equal(new URL(p.url()).searchParams.get('run'), run.id);
  assert.deepEqual(await get('owner', skill + '/runs'), []);
  await p.frameLocator('.run-preview iframe').getByText('Hold').waitFor();
  assert.equal(await p.evaluate(() => window.bad), undefined);
  await button(p, 'View trace').click();
  await p.getByText(/sensitive.csv/).first().waitFor();
  assert.deepEqual(await p.locator('.trace-events summary').allTextContents(), ['read', 'write']);
  await button(p, 'Raw trace').click();
  assert.equal(await p.locator('.run-trace pre').textContent(), '{"tool":"read","path":"sensitive.csv"}\n{"tool":"write"}\n');
  await button(p, 'Sharing').click();
  await form.getByLabel('Share with page readers').check();
  assert.equal(await form.getByLabel('Share trace').isChecked(), false);
  await button(form, 'Save changes').click();
  await p.getByText('Shared', { exact: true }).first().waitFor();
  const requests = [], blocked = [];
  guest.on('request', (r) => requests.push(r.url()));
  guest.on('requestfailed', (r) => blocked.push([r.url(), r.failure().errorText]));
  await guest.goto(base + run.url);
  await guest.getByRole('heading', { name: 'Onboarding results' }).waitFor();
  await guest.frameLocator('.run-preview iframe').getByText('Hold').waitFor();
  assert.equal(await button(guest, 'View trace').count(), 0);
  assert.equal(await guest.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
  assert.ok(!requests.some((url) => url.includes('/trace')));
  for (const url of requests.filter((url) => url.includes('outside-preview'))) {
    assert.match(blocked.find(([u]) => u === url)?.[1] ?? 'allowed', /csp/i);
  }
  await button(p, 'Sharing').click();
  await form.getByLabel('Share trace').check();
  await button(form, 'Save changes').click();
  await p.getByText('Shared trace', { exact: true }).waitFor();
  await guest.reload();
  await button(guest, 'View trace').click();
  await guest.getByText(/sensitive.csv/).first().waitFor();
  await p.goto(base + '/report/SKILL.md?v=2');
  await p.getByText('No runs for v2 yet').waitFor();
});

test('compare outputs of two prompt versions and inspect the exact source change', async (t) => {
  const { base, tab, request } = await setup(t);
  const page = '/api/artifacts/launch.prompt.md';
  const ids = [];
  for (const [version, instruction, text] of [[1, 'Decide.', 'Ship it.'], [2, 'Decide. Check the guardrails.', 'Hold for review.']]) {
    await request('owner', 'PUT', page, instruction, version === 1 ? 201 : 200);
    ids.push((await request('other', 'POST', page + '/runs', { version, visibility: 'shared',
      title: `Decision ${version}`, outputs: [{ name: 'result.txt', content: text }] }, 201)).id);
  }
  const p = await tab(null);
  await p.goto(base + '/pages/launch.prompt.md');
  await link(p, 'Compare runs').click();
  await p.getByText('Hold for review.').waitFor();
  await p.getByText('Ship it.').waitFor();
  await p.getByText(/^\+Decide\. Check the guardrails\./m).waitFor();
  assert.equal(await p.getByLabel('Left run').inputValue(), ids[0]);
  assert.equal(await p.getByLabel('Right run').inputValue(), ids[1]);
  await p.reload();
  await p.getByText('Ship it.').waitFor();
  await p.setViewportSize({ width: 375, height: 820 });
  assert.equal(await p.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
});

test('comparison keeps the selected version even when all its runs are beyond the first 50', async (t) => {
  const { base, tab, request } = await setup(t);
  const api = '/api/artifacts/language.prompt.md';
  const add = (version, title) => request('other', 'POST', api + '/runs', {
    version, title, visibility: 'shared', outputs: [{ name: 'result.txt', content: title }],
  }, 201);
  await request('owner', 'PUT', api, 'Translate.', 201);
  const original = await add(1, 'Original');
  await request('owner', 'PUT', api, 'Translate to French.');
  for (let i = 0; i < 51; i++) await add(2, 'French ' + i);
  const p = await tab(null);
  await p.goto(base + '/pages/language.prompt.md?v=1&tab=compare');
  assert.equal(await p.getByLabel('Right run').inputValue(), original.id);
  await p.locator('#run-version').selectOption('2');
  await p.waitForURL((url) => url.searchParams.get('v') === '2' && url.searchParams.get('tab') === 'compare');
  const left = p.getByLabel('Left run');
  assert.equal(await left.inputValue(), original.id);
  await button(p, 'Load older runs').click();
  await button(p, 'Load older runs').waitFor({ state: 'detached' });
  assert.equal(await left.locator('option').count(), 52);
  assert.equal(await left.inputValue(), original.id);
});

test('an output links back to the run only for its exact version and authorized readers', async (t) => {
  const { base, tab, invite, request } = await setup(t);
  const name = 'draft.prompt.md';
  const draft = await request('owner', 'PUT', '/api/artifacts/' + name + '?visibility=private', 'Write a report', 201);
  await invite('viewer', 'viewer', name);
  await request('owner', 'PUT', '/api/artifacts/report.html', '<h1>Yesterday</h1>', 201);
  await request('owner', 'PUT', '/api/artifacts/report.html', '<h1>Today</h1>');
  const run = await request('owner', 'POST', '/api/artifacts/' + name + '/runs', {
    version: 1, visibility: 'shared', output_page: { name: 'report.html', version: 1 },
  }, 201);
  const member = await tab('viewer');
  await member.goto(base + '/pages/report.html?v=1');
  const origin = member.getByRole('link', { name: 'draft.prompt.md v1' });
  await origin.waitFor();
  assert.equal(await origin.getAttribute('href'), run.url);
  await origin.click();
  await member.locator('#run-page').waitFor();
  assert.equal(await button(member, '+ Add run').count(), 0);
  await member.frameLocator('.run-preview iframe').getByText('Yesterday').waitFor();
  await member.goto(base + '/review/report.html?v=1');
  await origin.waitFor();
  await member.locator('#ver').selectOption('2');
  await member.waitForLoadState('networkidle');
  assert.equal(await origin.count(), 0);
  const guest = await tab(null);
  await guest.goto(base + '/pages/report.html?v=1', { waitUntil: 'networkidle' });
  assert.doesNotMatch(await guest.locator('main').innerText(), /draft.prompt.md/);
  await guest.goto(base + draft.share_url);
  assert.equal(await guest.locator('#run-page').count(), 0);
});

test('browser upload, paste, download and conflict handling preserve the selected source and output', async (t) => {
  const { base, tab, get, request } = await setup(t);
  const name = 'readout.md', api = '/api/artifacts/' + name, source = '# Readout\nSummarize the findings.\n';
  const p = await tab('owner');
  await p.goto(base + '/?kind=skill');
  await button(p, 'Upload').click();
  const form = p.getByRole('dialog');
  await form.locator('input[type=file][multiple][accept]').setInputFiles({ name, mimeType: 'text/markdown', buffer: Buffer.from(source) });
  assert.equal(await form.getByLabel('Page type for readout.md').inputValue(), 'skill');
  await button(form, 'Upload').click();
  await form.getByRole('link', { name: 'Open readout.md' }).waitFor();
  await p.goto(base + '/pages/' + name);
  await p.getByText('No runs for v1 yet').waitFor();
  const download = p.waitForEvent('download');
  await link(p, 'SKILL.md').click();
  await button(p, 'Download SKILL.md').click();
  const file = await download;
  assert.equal(file.suggestedFilename(), 'SKILL.md');
  const parts = await Array.fromAsync(await file.createReadStream());
  assert.equal(Buffer.concat(parts).toString('utf8'), source);
  await button(p, 'New version').click();
  await form.getByLabel('SKILL.md').fill('My draft');
  await request('owner', 'PUT', api, '# Someone else edited');
  await button(form, 'Publish v2').click();
  await form.getByText(/started from v1/).waitFor();
  assert.equal(await form.getByLabel('SKILL.md').inputValue(), 'My draft');
  await button(form, 'Cancel').click();
  await button(p, '+ Add run').click();
  await form.getByText('Paste output text').click();
  await form.getByLabel('Output text').fill('<script>window.bad = true</script>');
  await form.getByText('Paste a trace').click();
  await form.getByLabel('Trace text').fill('Read input\nWrote output');
  await button(form, 'Save run').click();
  await p.locator('.run-detail').waitFor();
  assert.equal(await p.locator('.run-preview pre').textContent(), '<script>window.bad = true</script>');
  await button(p, 'View trace').click();
  await p.getByText(/Read input/).waitFor();
  assert.equal(await p.locator('.run-trace pre').innerText(), 'Read input\nWrote output');
  assert.equal((await get('owner', api + '/runs?version=1')).length, 1);
  assert.deepEqual(await get('owner', api + '/runs?version=2'), []);
  await button(p, 'Delete run').click();
  await button(form, 'Delete permanently').click();
  await p.getByText('No runs for v1 yet').waitFor();
  assert.deepEqual(await get('owner', api + '/runs'), []);
});

test('an unsigned visitor can sign in while linking a private output to a public prompt', async (t) => {
  const { base, request, tokens, tab, get } = await setup(t);
  const prompt = '/api/artifacts/write.prompt.md';
  await request('owner', 'PUT', prompt, 'Write a report.', 201);
  await request('other', 'PUT', '/api/artifacts/out.html?visibility=private', '<h1>Original</h1>', 201);
  await request('other', 'PUT', '/api/artifacts/out.html', '<h1>Edited</h1>');
  const p = await tab(null, 375);
  await p.goto(base + '/pages/write.prompt.md');
  await button(p, '+ Add run').click();
  const form = p.getByRole('dialog');
  await form.getByText('Link pages').click();
  await form.getByText(/Enter a valid sign-in token/).waitFor();
  await form.getByLabel('Sign-in token').fill(tokens.other);
  await form.getByText('Link pages').click();
  await form.getByText('Link pages').click();
  await form.getByLabel('Output page').selectOption('out.html');
  await form.getByLabel('Output version').selectOption('1');
  await form.getByLabel('Share with page readers').check();
  await button(form, 'Save run').click();
  await p.frameLocator('.run-preview iframe').getByText('Original').waitFor();
  const [run] = await get('other', prompt + '/runs');
  assert.equal(run.output_page.version, 1);
  assert.deepEqual(await get(null, prompt + '/runs'), []);
  assert.equal(await p.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
});

test('switching accounts clears the open run and its private trace', async (t) => {
  const { base, request, tab, tokens } = await setup(t);
  const api = '/api/artifacts/inspect.prompt.md';
  await request('owner', 'PUT', api, 'Review the work.', 201);
  const run = await request('owner', 'POST', api + '/runs', {
    version: 1, title: 'Private example', trace: { name: 'notes.txt', content: 'private steps' },
  }, 201);
  const page = await tab(null);
  await page.goto(base + '/');
  await page.evaluate((token) => localStorage.setItem('artifact_token', token), tokens.owner);
  await page.goto(base + run.url + '&trace=1');
  await page.getByText('private steps', { exact: true }).waitFor();
  const other = await page.context().newPage();
  await other.goto(base + '/');
  await other.evaluate((token) => localStorage.setItem('artifact_token', token), tokens.other);
  await page.getByText(/Page or run unavailable/).waitFor();
  assert.doesNotMatch(await page.locator('body').innerText(), /private steps|Private example/);
});

test('enable a reviewed skill, promote it for readers and roll back without changing personal pins', async (t) => {
  const { base, request, get, tab } = await setup(t);
  const path = '/growth/SKILL.md', api = '/api/artifacts' + path;
  const body = '---\nname: check-launch\ndescription: Check rollout decisions.\n---\nCompare activation.';
  await request('owner', 'PUT', api, body, 201);
  await request('owner', 'PUT', api, body + '\nCheck support volume.');
  const p = await tab('owner');
  const dialog = p.getByRole('dialog');
  await p.addInitScript(() => { navigator.clipboard.writeText = async value => { window.copied = value; }; });
  await p.goto(base + path + '?v=1');
  await button(p, 'Enable in Claude').click();
  assert.equal(await dialog.locator('pre').textContent(), body);
  await button(dialog, 'Enable v1').click();
  await p.getByText('/html-server:check-launch', { exact: true }).waitFor();
  await button(p, 'Copy run prompt').click();
  const copied = await p.evaluate(() => window.copied);
  assert.match(copied, /^\/html-server:check-launch /);
  assert.ok(copied.includes((await get('owner', '/api/skills'))[0].uri));
  assert.match(copied, /private run/);
  await button(p, 'Promote v1').click();
  await button(dialog, 'Promote v1').click();
  await p.getByText('Promoted v1', { exact: true }).waitFor();
  const reader = await tab('other', 375);
  await reader.goto(base + path);
  await button(reader, 'Enable in Claude').waitFor();
  assert.equal(await reader.locator('#run-version').inputValue(), '1');
  assert.equal(await button(reader, 'Promote v1').count(), 0);
  assert.equal(await button(reader, 'Disable').count(), 0);
  await reader.locator('#run-version').selectOption('2');
  await button(reader, 'Enable in Claude').click();
  await reader.getByRole('dialog').getByText(/Check support volume/).waitFor();
  await button(reader, 'Enable v2').click();
  await reader.getByText('Enabled v2', { exact: true }).waitFor();
  await p.locator('#run-version').selectOption('2');
  await button(p, 'Promote v2').click();
  await button(dialog, 'Promote v2').click();
  await p.getByText('Promoted v2', { exact: true }).waitFor();
  await button(p, 'Roll back to v1').click();
  await button(dialog, 'Roll back to v1').click();
  await p.getByText('Promoted v1', { exact: true }).waitFor();
  await button(p, 'Switch to v2').click();
  await button(dialog, 'Enable v2').click();
  await p.getByText('Enabled v2', { exact: true }).waitFor();
  await button(p, 'Disable').click();
  await button(dialog, 'Disable v2').click();
  await button(p, 'Enable in Claude').waitFor();
  assert.deepEqual(await get('owner', '/api/skills'), []);
  assert.equal((await get('other', '/api/skills'))[0].frontmatter.name, 'check-launch');
  assert.equal((await get('owner', api)).latest_version, 2);
  await reader.reload();
  await reader.getByText('Promoted v1', { exact: true }).waitFor();
  assert.equal(await reader.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
});

test('promotion always targets the right-hand output of a skill comparison', async t => {
  const { base, request, get, tab } = await setup(t);
  const path = '/releases/SKILL.md', api = '/api/artifacts' + path;
  const versions = ['Hold', 'Ship', 'More data'];
  const runs = [];
  for (const [i, decision] of versions.entries()) {
    await request('owner', 'PUT', api, `---\nname: launch\ndescription: Check a rollout.\n---\n${decision}`, i ? 200 : 201);
    if (i < 2) runs.push(await request('owner', 'POST', api + '/runs', {
      version: i + 1, title: decision, outputs: [{ name: 'decision.txt', content: decision }],
    }, 201));
  }
  const page = await tab('owner');
  await page.goto(base + path + '?v=3&tab=compare');
  await page.getByText('No runs for v3 yet').waitFor();
  await page.locator('#run-version').selectOption('1');
  assert.equal(await page.getByLabel('Right run').inputValue(), runs[0].id);
  await page.getByLabel('Right run').selectOption(runs[1].id);
  await page.waitForURL(url => url.searchParams.get('v') === '2');
  await page.getByText('Source changes · v1 → v2').waitFor();
  await button(page, 'Promote v2').click();
  assert.match(await page.getByRole('dialog').locator('pre').innerText(), /Ship/);
  await button(page.getByRole('dialog'), 'Promote v2').click();
  await page.getByText('Promoted v2', { exact: true }).waitFor();
  assert.equal((await get('owner', api)).claude.promoted_version, 2);
  assert.equal(await page.getByLabel('Right run').inputValue(), runs[1].id);
});

test('built-in skills can be inspected before use and are already available on saved runs', async t => {
  const { base, tab, request, get } = await setup(t);
  const p = await tab('owner', 375);
  await p.goto(base + '/?kind=skill');
  const section = p.getByRole('region', { name: 'Built-in Claude skills' });
  await section.getByText('/html-server:address-feedback', { exact: true }).click();
  assert.match(await section.locator('pre:visible').innerText(), /get_open_feedback/);
  await section.getByText('/html-server:publish-analysis', { exact: true }).click();
  const source = await section.locator('details[open] pre').filter({ hasText: 'name: publish-analysis' }).textContent();
  assert.match(source, /get_evidence_guide/);
  assert.equal(await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await link(section, 'MCP setup').click();
  await p.locator('#skills-over-mcp').waitFor();
  assert.equal(await p.locator('#skills-over-mcp').count(), 1);
  await request('owner', 'PUT', '/api/artifacts/analysis.html?visibility=private', '<p>Hold</p>', 201);
  const { versions } = await get('owner', '/api/artifacts/analysis.html');
  const run = await request('owner', 'POST', '/api/skills/runs', {
    skill_uri: 'skill://html-server/builtin/v1/publish-analysis/SKILL.md',
    builtin_sha256: createHash('sha256').update(source).digest('hex'),
    output_page: { name: 'analysis.html', version: 1, sha256: versions[0].sha256 },
  }, 201);
  await p.goto(base + '/' + run.skill.slug);
  const controls = p.locator('#skill-controls');
  await controls.getByText('Built in').waitFor();
  assert.equal(await button(controls, 'Copy Claude command /html-server:publish-analysis').innerText(), '/html-server:publish-analysis');
  assert.equal(await button(controls, 'Enable in Claude').count(), 0);
  assert.equal(await button(controls, 'Promote v1').count(), 0);
});
