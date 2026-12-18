// Fixture IDs, ownership, links, edits, traffic and text are deterministic. Only
// timestamps (relative to today) and credentials/opaque IDs vary between runs.
import { pageUrl } from '../src/paths.js';

const topics = ['retention', 'payments', 'inventory', 'forecasts', 'delivery', 'pricing', 'onboarding', 'conversion', 'reliability', 'activation', 'support'];
const regions = ['London', 'São Paulo', 'Seattle', 'Tokyo', 'Montréal', 'Paris'];
const topic = i => topics[i % topics.length];
const kind = i => ['html', 'markdown', 'prompt', 'skill', 'notebook'][i % 20] ?? (i % 2 ? 'markdown' : 'html');
export const slug = i => {
  const ext = { html: 'html', notebook: 'ipynb' }[kind(i)] ?? 'md';
  const dir = i % 20 < 6 ? '' : `team-${Math.floor(i / 100) % 12}/sprint-${Math.floor(i / 25)}/`;
  return `${dir}${topic(i)}-${i}.${ext}`;
};

export function documentFor(i, rev) {
  const name = slug(i), t = topic(i), region = regions[i % regions.length];
  const title = `${t[0].toUpperCase() + t.slice(1)} analysis ${i} · ${region}`;
  const description = `Experiment ${i}, weekly report for ${region}. Follow-up ${rev}.`;
  const tags = [t, `team-${i % 12}`, i % 3 ? 'metrics' : 'research'];
  const links = i === 1 ? Array.from({ length: 44 }, (_, j) => 2 * j + 5)
    : [...new Set([i - 1, i - 3, Math.floor(i / 2), i - 17].filter(j => j >= 0))];
  const lines = Array.from({ length: i % 47 === 0 ? 90 : 5 + i % 13 }, (_, j) => {
    const n = 100 + ((i * 391 + j * 127) % 9000);
    return `In ${regions[(i + j) % regions.length]}, ${n} accounts completed the ${topic(i + j)} flow in cohort ${j + 1}. The median cost fell by ${n % 21} percent. Check the baseline against the previous week before recommending a rollout.`;
  });
  if (kind(i) === 'html') {
    return `<!doctype html><title>${title}</title><meta name="category" content="${t}"><meta name="description" content="${description}">
<h1>${title}</h1><h2>Results</h2>${lines.map(l => `<p>${l}</p>`).join('\n')}
<h2>Related</h2>${links.map(j => `<a href="${pageUrl(slug(j))}">${topic(j)}</a>`).join(' ')}
<script>const data=${JSON.stringify(lines.map((_, j) => [j, (i + j) % 60, rev]))}</script>`;
  }
  const md = `# ${title}\n\n## Results\n\n${lines.join('\n\n')}\n\n## Related\n\n` +
    links.map(j => `[[${slug(j)}|${topic(j)}]]`).join(' · ') + (i % 20 === 5 ? '\n\n![[trend.svg]]' : '');
  if (kind(i) === 'notebook') return JSON.stringify({ nbformat: 4, nbformat_minor: 5, metadata: { title, tags, description }, cells: [
    { cell_type: 'markdown', source: md }, { cell_type: 'code', execution_count: 1, source: 'print(len(events))',
      outputs: [{ output_type: 'stream', name: 'stdout', text: String(i + rev) }] },
  ] });
  return `---\ntitle: ${title}\ndescription: ${description}\ntags: [${tags.join(', ')}]\naliases: [Study ${i}]\n---\n${md}`;
}

export function seed(store, size) {
  const users = ['owner', 'reviewer', 'analyst', 'writer', 'admin'].map(name => {
    const token = store.createUser(name, name === 'admin');
    return { token, id: store.userForToken(token).id };
  });
  const [owner, reviewer, , , admin] = users;
  store.setTrackPeople('on');
  store.putAsset(owner.id, 'trend.svg', Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><path d="M0 10 L10 5"/></svg>'));
  const clock = Date.now, today = new Date();
  today.setHours(0, 0, 0, 0);
  const epoch = today.getTime() - 90 * 86400000;
  // Only during synchronous fixture creation. Never alter the request clock.
  try {
    for (let i = 0; i < size; i++) {
      const at = epoch + Math.floor(90 * 86400000 * i / size);
      const author = i % 20 < 7 || i % 4 === 0 ? owner.id : users[2 + (i % 2)].id;
      const visibility = i % 4 === 3 ? 'private' : 'public';
      const n = i % 10 === 0 ? 3 : i % 5 === 0 ? 2 : 1;
      const name = slug(i);
      for (let rev = 1; rev <= n; rev++) {
        Date.now = () => at - (n - rev) * 3600000;
        const options = {
          visibility, note: rev > 1 ? 'Updated baseline' : 'First draft',
          kind: ['prompt', 'skill'].includes(kind(i)) ? kind(i) : undefined,
        };
        const doc = documentFor(i, rev);
        if (name.includes('/')) store.syncVersion(author, name, doc, { source: '/team', path: name }, options);
        else store.putVersion(author, name, doc, options);
      }
      if (i % 8 === 3) store.setCollaborator(author, name, 'reviewer', i % 16 === 3 ? 'commenter' : 'viewer');
      if (i % 5 === 0) store.addComment(author, name, 'Can we break this down by market?', n);
      if (kind(i) === 'prompt') store.runs.add(author, name, {
        version: n, visibility: 'shared', outputs: [{ name: 'result.csv', content: 'market,value\nLondon,42' }],
        trace: { name: 'events.jsonl', content: '{"step":"summarize"}' },
      });
      if (i % 50 === 19) store.apply(author, name, 'trash');
      else if (i % 50 === 18) store.movePages(author, [{ from: name, to: `archive/${name}` }]);
      else if (i % 1000 === 0) store.pin(store.userForToken(admin.token), name, true);
    }
  } finally { Date.now = clock; }

  // Write historical traffic in one transaction. Use the actual page IDs, with
  // a long tail and a few heavily visited reports.
  const pages = store.all('SELECT id, latest_version, updated_at, owner_id FROM artifacts ORDER BY id');
  store.tx(() => {
    pages.forEach(({ id, latest_version: n, updated_at: at, owner_id: viewer }, i) => {
      const views = i % 50 ? i % 9 : 100;
      for (let j = 0; j < views; j++) {
        const t = at + (today / 1000 - at) * (j + 1) / (views + 1);
        store.run('INSERT INTO views (artifact_id, n, at, visitor, via, viewer_id) VALUES (?,?,?,?,?,?)',
          id, n, t, `v${i % 100}-${j % 18}`, j % 5 ? 'url' : 'share', j % 3 ? viewer : null);
      }
      store.run('INSERT INTO api_calls (at, client, name, method, route, status, user_id) VALUES (?,?,?,?,?,?,?)',
        at, 'cli', 'put', 'PUT', '/api/artifacts/<slug>', 201, viewer);
    });
  });
  return { owner: owner.token, reviewer: reviewer.token, admin: admin.token };
}

// A review with a long discussion. Seed only for the last browser case so
// it cannot affect timings of the standard HTTP workloads or graph pages.
export function discussion(store, token, threads) {
  const author = store.userForToken(token).id;
  const { id, latest_version: n } = store.readable(slug(0), author);
  const add = (body, parent = null) => store.one(
    'INSERT INTO comments (artifact_id,n,author_id,body,created_at,parent_id) VALUES (?,?,?,?,?,?) RETURNING id',
    id, n, author, body, Date.now() / 1000, parent).id;
  store.tx(() => {
    for (let i = 0; i < threads; i++) {
      const root = add(`Does the chart include cohort ${i + 1} in the denominator?`);
      add(`Yes, the count includes all ${i + 20} accounts in the period.`, root);
    }
  });
  const comments = store.one('SELECT COUNT(*) AS c FROM comments WHERE artifact_id = ? AND n = ?', id, n).c;
  return { token, threads, comments };
}
