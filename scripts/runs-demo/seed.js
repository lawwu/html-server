// All inputs, accounts, agent traces and results here are fictional. The same
// four pairings let readers change just the prompt or just the skill.
import { setTimeout as delay } from 'node:timers/promises';
import { experiment, inbox, poster } from './examples.js';

const pairings = [
  { skill: 1, prompt: 1, author: 'demo' },
  { skill: 2, prompt: 1, author: 'maya' },
  { skill: 1, prompt: 2, author: 'noah' },
  { skill: 2, prompt: 2, author: 'demo' },
];

function publish(store, owner, kind, page) {
  const header = ['---', 'kind: ' + kind, 'title: ' + JSON.stringify(page.title),
    ...(kind === 'skill' ? ['name: ' + page.name] : []),
    'description: ' + JSON.stringify(page.description), 'tags: [demo, ' + page.tag + ']', '---', ''];
  for (const [i, [note, instructions]] of page.versions.entries()) {
    const source = [...header, instructions, ''].join('\n');
    store.putVersion(owner.id, page.path, source, { kind, note, base: i });
  }
}

function trace(format, events) {
  if (format === 'json') return { name: 'steps.json', content: JSON.stringify({ events }, null, 2) + '\n' };
  if (format === 'txt') return { name: 'session.txt', content: events.map(({ tool, ...data }, i) =>
    `[${i + 1}] ${tool}\n${JSON.stringify(data, null, 2)}`).join('\n\n') + '\n' };
  return { name: 'trace.jsonl', content: events.map((e) => JSON.stringify(e)).join('\n') + '\n' };
}

export async function seed(store) {
  const token = store.createUser('demo');
  const owner = store.userForToken(token);
  const users = { demo: owner, maya: store.userForToken(store.createUser('maya')), noah: store.userForToken(store.createUser('noah')) };
  for (const project of [poster, inbox, experiment]) {
    publish(store, owner, 'prompt', project.prompt);
    publish(store, owner, 'skill', project.skill);
    store.addComment(users.maya.id, project.skill.path, project.review, 1);
    if (project === experiment) {
      store.runs.add(owner.id, project.skill.path, {
        version: 1, title: 'Dry run with missing rows', agent: 'Demo agent', note: 'Private example. No output was saved.',
        trace: trace('jsonl', [{ tool: 'Read sample', rows: 2 }, { tool: 'Stop', error: 'Missing the mobile control group.' }]),
      });
    }
    for (const { skill, prompt, author } of pairings) {
      // Keep newest-first ordering deterministic even on a very fast disk.
      await delay(2);
      const result = project.render(skill, prompt);
      const outputs = [{ name: project.filename, content: result.html }, result.file];
      const events = [
        { tool: 'Load instructions', simulated: true, prompt: project.prompt.path, prompt_version: prompt, skill: project.skill.path, skill_version: skill },
        ...result.events,
        { tool: 'Save outputs', files: outputs.map((f) => f.name), result: result.title },
      ];
      let output_page;
      if (result.report && author === 'demo') {
        const page = store.putVersion(owner.id, 'results/onboarding.html', result.report, { note: result.title });
        output_page = { name: page.slug, version: page.latest_version };
      }
      store.runs.add(users[author].id, project.skill.path, {
        version: skill, prompt: { name: project.prompt.path, version: prompt }, output_page,
        title: result.title, note: result.note, agent: project.agent, model: 'Simulation',
        visibility: 'shared', share_trace: true, trace: trace(project.format, events), outputs,
      });
    }
  }
  // A separate, unposted example for the visitor to contribute.
  const trial = experiment.render(2, 2, 84);
  const samples = [
    { name: 'after-the-fix.html', content: trial.html }, trial.file,
    trace('jsonl', [{ tool: 'Load follow-up sample', simulated: true, mobile_tickets: 84 }, ...trial.events,
      { tool: 'Save outputs', files: ['after-the-fix.html', trial.file.name], result: trial.title }]),
  ];
  return { token, samples };
}
