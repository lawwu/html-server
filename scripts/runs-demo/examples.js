// Small, self-contained HTML outputs work both in the sandbox and as downloads.
function document(title, style, body) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title>
<meta name="description" content="${title} · Simulated run with sample data">
<style>
*{box-sizing:border-box}body{margin:0;font:16px/1.4 system-ui,sans-serif;font-variant-numeric:tabular-nums}
main{max-width:1020px;margin:auto;padding:clamp(19px,4.5vw,44px)}
h1,p{margin:0}h1{letter-spacing:-.045em;font-size:clamp(31px,5.95vw,64px);line-height:1.1}
header,footer,.row{display:flex;gap:12px;justify-content:space-between;align-items:center}
header,footer{font:600 clamp(10px,1.85vw,15px)/1.4 ui-monospace,monospace;letter-spacing:.095em;text-transform:uppercase}
${style}
@media(max-height:395px){main{padding-block:21px}}
</style></head><body><main>${body}</main></body></html>`;
}

const signed = (x) => (x > 0 ? '+' : '') + Number(x.toFixed(2));

export const poster = {
  filename: 'luna-line.html', format: 'txt', agent: 'Design agent',
  skill: {
    path: 'print/SKILL.md', name: 'station-poster', title: 'Station poster', tag: 'design',
    description: 'Turn a timetable into a station sign. Compare a route-first layout with a late-night departure board.',
    versions: [
      ['Lead with the line name', '# Station poster\n\nCreate a self-contained HTML sign with a cream background, a bold blue route name and a sun. List every departure in chronological order with equal weight. Keep the times exactly as supplied.'],
      ['Put the final departure first', '# Station poster\n\nCreate a self-contained HTML sign for a dim station. Use a dark navy background, a yellow moon and high-contrast type. Make the final train time the largest text. Keep the line name and earlier times visible. Check all times against the timetable.'],
    ],
  },
  prompt: {
    path: 'night-train.prompt.md', title: 'Catch the last train', tag: 'design',
    description: 'Design a departure board for the fictional Luna Line, then add wayfinding for a first-time visitor.',
    versions: [
      ['Show the evening timetable', 'Make a Luna Line poster from the timetable. Show the trip from Union Square to North Pier and its evening departures.'],
      ['Include directions for first-time riders', 'Make a Luna Line poster from the timetable. Show the trip from Union Square to North Pier and its evening departures. Help a first-time visitor find platform 4 via the east stairs.'],
    ],
  },
  review: 'At closing time I want to spot the last departure from the other end of the platform.',
  render(skill, prompt) {
    const night = skill === 2, directions = prompt === 2;
    const times = ['21:18', '22:08', '22:58', '23:48'];
    const title = (night ? 'Last train at 23:48' : 'Luna Line timetable') + (directions ? ' · Platform 4' : '');
    const html = document(title, `body{background:${night ? '#102558' : '#fff0d8'};color:${night ? '#fffbf2' : '#143878'}}
      main{position:relative;overflow:hidden;isolation:isolate;min-height:100vh;display:flex;flex-direction:column;justify-content:space-between;gap:20px}
      header{justify-content:flex-start;gap:13px}header b{display:grid;place-items:center;border:2px solid;border-radius:50%;width:37px;height:37px;font-size:18px}
      .disc{position:absolute;right:4.5%;top:7%;width:24%;aspect-ratio:1;background:${night ? '#ffd46f' : '#ff7a44'};border-radius:50%;z-index:-1}
      .disc:after{content:"";position:absolute;inset:47% -8% -5%;background:repeating-linear-gradient(0deg,${night ? '#102558' : '#fff0d8'} 0 8px,transparent 8px 13px)}
      h1{font:850 clamp(52px,11.4vw,112px)/.98 Helvetica,Arial,sans-serif;letter-spacing:-.065em}
      p{margin-top:8px;font-size:clamp(16px,3vw,31px);font-weight:550;letter-spacing:-.025em}
      .departures{display:flex;justify-content:space-between;border-top:2px solid;padding-top:10px;font-size:clamp(20px,4.2vw,42px);font-weight:650;letter-spacing:-.03em}
      footer{font-size:clamp(12px,2.3vw,19px);letter-spacing:.04em}footer b{background:${night ? '#ffd46f' : '#143878'};color:${night ? '#102558' : '#fff0d8'};padding:5px 10px}
      @media(max-height:395px){main{gap:12px}h1{font-size:min(11vw,22vh)}p{font-size:min(3vw,24px)}.departures{font-size:min(4.2vw,33px)}}
      @media(max-width:540px){.disc{top:4%;width:21%}}`,
    `<header><b>L</b>${night ? 'Luna Line · Last train' : 'Evening service'}</header>
      <div class="disc"></div><div><h1>${night ? times.at(-1) : 'Luna Line'}</h1><p>Union Square → North Pier</p></div>
      <div class="departures">${times.slice(0, night ? -1 : times.length).map((t) => `<span>${t}</span>`).join('')}</div>
      ${directions ? '<footer><b>Platform 4</b> East stairs ↗</footer>' : ''}`);
    return {
      title, html,
      note: night ? 'The last train has its own line. Earlier departures stay below for riders with more time.'
        : 'All four trains have equal weight. The line name is the largest element.',
      file: { name: 'timetable.json', content: JSON.stringify({ line: 'Luna', from: 'Union Square', to: 'North Pier', times, platform: 4, entrance: 'East stairs' }, null, 2) + '\n' },
      events: [
        { tool: 'Read timetable', times, destination: 'North Pier' },
        { tool: 'Choose layout', heading: night ? times.at(-1) : 'Luna Line', palette: night ? 'midnight' : 'daylight' },
        ...(directions ? [{ tool: 'Add wayfinding', platform: 4, via: 'East stairs' }] : []),
        { tool: 'Check departure times', present: times.filter((t) => html.includes(t)), missing: times.filter((t) => !html.includes(t)) },
      ],
    };
  },
};

export const inbox = {
  filename: 'support-brief.html', format: 'json', agent: 'Support agent',
  skill: {
    path: 'inbox/SKILL.md', name: 'inbox-triage', title: 'Inbox triage', tag: 'support',
    description: 'Group a week of customer messages into a ranked list of fixes. See how follow-ups change the order.',
    versions: [
      ['Rank by ticket volume', '# Inbox triage\n\nGroup messages by the customer problem. Count every message, including follow-ups. Rank topics by count and report the top three.'],
      ['Count affected accounts once per topic', '# Inbox triage\n\nGroup messages by the customer problem. Count each account only once per topic, even if it sent follow-ups. Rank topics by count and report the top three.'],
    ],
  },
  prompt: {
    path: 'triage.prompt.md', title: 'What should we fix first?', tag: 'support',
    description: 'Turn ten support messages into a weekly brief for the team. Follow the top issue back to its source.',
    versions: [
      ['Summarize volume', 'Read the ten messages in the weekly inbox. Rank the issues and name the top problem for the product meeting.'],
      ['Add a quote and an actionable fix', 'Read the ten messages in the weekly inbox. Rank the issues. For the top problem, quote one customer with the message ID and suggest a specific fix.'],
    ],
  },
  review: 'The export thread includes five messages from one account. Could we rank by affected customers?',
  render(skill, prompt) {
    const unique = skill === 2, quote = prompt === 2;
    const messages = [
      ['T01', 'Acorn', 'CSV export', 'My download stops halfway.'],
      ['T02', 'Kite', 'Invitations', 'The link expired before our new hire started.'],
      ['T03', 'Acorn', 'CSV export', 'It stopped again.'],
      ['T04', 'Pine', 'Search', 'Search misses archived projects.'],
      ['T05', 'Acorn', 'CSV export', 'Any update on my export?'],
      ['T06', 'Dune', 'Invitations', 'Can I resend an expired invite?'],
      ['T07', 'Finch', 'Invitations', 'Our invite link expired over the weekend.'],
      ['T08', 'Acorn', 'CSV export', 'I tried another browser.'],
      ['T09', 'Pear', 'Search', 'How do I search the archive?'],
      ['T10', 'Acorn', 'CSV export', 'The export still fails.'],
    ];
    const groups = Map.groupBy(messages, (m) => m[2]);
    const ranked = Array.from(groups, ([name, group]) => ({
      name, count: unique ? new Set(group.map((m) => m[1])).size : group.length, ids: group.map((m) => m[0]),
    })).sort((a, b) => b.count - a.count);
    const first = ranked[0], unit = unique ? 'accounts' : 'messages';
    const [id, , , line] = groups.get(first.name)[0];
    const fix = unique ? 'Let admins resend expired invites in one click.' : 'Resume large downloads at the last completed row.';
    const title = quote ? (unique ? 'Resend expired invitations' : 'Resume interrupted exports')
      : `Fix ${first.name === 'CSV export' ? first.name : first.name.toLowerCase()} first`;
    const note = unique ? 'Three accounts hit expired invitations. All five export messages came from a single customer.'
      : 'Five of ten messages concern broken exports. This count includes four follow-ups on the same issue.';
    const html = document(title, `body{background:#22203e;color:#faf8fb}
      header{color:#ccc6e6}header b{color:#cdf88d}h1{margin:16px 0 19px;font-weight:500}
      .bars{display:grid;gap:11px}.bar{display:grid;grid-template-columns:112px 1fr 24px;align-items:center;gap:14px}
      .bar div{background:#3b3859;border-radius:3px;overflow:hidden}.bar i{display:block;height:13px;background:#aca2eb}
      .bar:first-child i{background:#cdf88d}.bar b{text-align:right}
      aside{margin-top:21px;padding-left:14px;border-left:3px solid #cdf88d;font-size:clamp(15px,2.25vw,19px)}
      aside p{color:#cdf88d;font-weight:600;margin-top:4px}footer{margin-top:26px;color:#c2badd}`,
    `<header><b>Inbox / 10 messages</b>By ${unit}</header><h1>${title}</h1>
      <div class="bars">${ranked.map((r) => `<div class="bar"><span>${r.name}</span><div><i style="width:${100 * r.count / first.count}%"></i></div><b>${r.count}</b></div>`).join('')}</div>
      ${quote ? `<aside>“${line}” &nbsp;·&nbsp; ${id}<p>${fix}</p></aside>` : '<footer>Sample inbox · Weekly product review</footer>'}`);
    return {
      title, note, html,
      file: { name: 'inbox.md', content: '# Weekly inbox\n\n' + messages.map((row) => '- ' + row.join(' · ')).join('\n') + '\n' },
      events: [
        { tool: 'Read inbox', messages: messages.length, accounts: new Set(messages.map((m) => m[1])).size },
        { tool: 'Group messages by topic', topics: [...groups.keys()] },
        ...(unique ? [{ tool: 'Deduplicate follow-ups', account: 'Acorn', kept: 'T01', excluded: ['T03', 'T05', 'T08', 'T10'] }] : []),
        { tool: 'Rank by ' + unit, ranked },
        ...(quote ? [{ tool: 'Verify quote', source: id, text: line, exact_match: true }] : []),
      ],
    };
  },
};

export const experiment = {
  filename: 'launch-decision.html', format: 'jsonl', agent: 'Analysis agent',
  skill: {
    path: 'experiments/SKILL.md', name: 'experiment-readout', title: 'Experiment readout', tag: 'analytics',
    description: 'Turn an A/B test into a launch decision. Check what happened to support requests alongside activation.',
    versions: [
      ['Decide from activation lift', '# Release rule\n\nCompare the new flow with control. Calculate relative activation lift from the two rates.\n\nShip when lift reaches 3%. Otherwise hold. Apply the rule at the level requested by the prompt.'],
      ['Block a rollout if support requests rise too far', '# Release rule\n\nCompare the new flow with control. Calculate relative activation lift from the two rates.\n\nShip when lift reaches 3%. Otherwise hold. Apply the rule at the level requested by the prompt.\n\n## Support guardrail\n\nCalculate the change in support requests per user in percentage points. Hold any rollout with an increase above 0.5 points, even if activation passed. Show both measures.'],
    ],
  },
  prompt: {
    path: 'onboarding.prompt.md', title: 'Should we ship onboarding?', tag: 'analytics',
    description: 'Use the same 20,000 signups to compare a single decision with separate calls for desktop and mobile.',
    versions: [
      ['One decision for everyone', 'Review the onboarding experiment in signup-results.csv. Pool both platforms and give the release manager a single launch decision. Include the sample size.'],
      ['Make a separate call for each platform', 'Review the onboarding experiment in signup-results.csv. Give the release manager separate launch decisions for desktop and mobile. Include the sample sizes and explain which change affects rollout.'],
    ],
  },
  review: 'Activation went up, but did the new flow create enough extra support work to block the rollout?',
  render(skill, prompt, mobileTickets = 166) {
    const guarded = skill === 2, split = prompt === 2;
    const input = [['Desktop', 6000, 3000, 3180, 120, 114], ['Mobile', 4000, 2000, 2080, 80, mobileTickets]];
    const totals = input[0].slice(1).map((x, i) => x + input[1][i + 1]);
    const rows = (split ? input : [['All signups', ...totals]]).map(([name, n, before, after, a, b]) => {
      const lift = +((after / before - 1) * 100).toFixed(2);
      const delta = +((b - a) / n * 100).toFixed(2);
      return { name, users: n * 2, lift, ...(guarded && { support_pp: delta }), ship: lift >= 3 && (!guarded || delta <= 0.5) };
    });
    const all = rows.every((r) => r.ship);
    const title = all ? (split ? 'Ship on both platforms' : 'Ship the new flow') : split ? 'Desktop only' : 'Hold the rollout';
    const note = !guarded ? 'Activation clears the 3% target. This rule leaves support requests out of the decision.'
      : all ? 'The mobile fix brings extra support requests down to 0.1 percentage points. Both platforms pass.'
        : split ? 'Mobile activation rose 4%, but support requests rose 2.15 percentage points. Desktop passes both checks.'
          : 'Activation rose 5.2%, but support requests rose 0.8 percentage points. The limit is 0.5.';
    const css = `body{background:#f7f9f6;color:#133b36}
      header{color:#486861}header b{color:#196a59}h1{margin:20px 0 18px}
      section{display:grid;grid-template-columns:repeat(${rows.length},1fr);gap:14px}
      article{border:1px solid #cddcd5;background:white;border-radius:12px;padding:clamp(12px,2.5vw,24px)}
      strong{font-size:clamp(16px,2.9vw,26px)}small{font-size:13px;color:#4d655e}
      .label{padding:3px 10px;border-radius:50px;font-weight:700;background:#d9f3df;color:#126647}
      .hold{background:#ffe2c7;color:#9b3919}.metric{margin-top:10px}b{font-weight:700}
      .alert{color:#a74116}.hint{font-size:15px;margin-top:15px;color:#45615b}
      table{border-collapse:collapse;width:100%;text-align:right;margin:1rem 0;font-size:clamp(12px,2vw,17px)}
      td,th{padding:.65rem .3rem;border-bottom:1px solid #cddcd5}th:first-child{text-align:left}
      @media(max-height:395px){h1{margin:12px 0;font-size:min(5.95vw,49px)}article{padding:15px}.metric{margin-top:7px}}
      @media(max-width:470px){section{grid-template-columns:1fr}article{padding:12px}h1{margin:12px 0}.row{gap:6px}.metric{margin-top:5px}}`;
    const body = `<header><b>Growth / Onboarding</b> A/B · ${mobileTickets === 166 ? 'Sample 01' : 'Follow-up'}</header>
      <h1>${title}</h1><section>${rows.map((r) => `<article><div class="row"><strong>${r.name}</strong>
      <span class="label ${r.ship ? '' : 'hold'}">${r.ship ? 'Ship' : 'Hold'}</span></div>
      <small>${r.users.toLocaleString('en-US')} signups</small>
      <div class="row metric">Activation lift <b>${signed(r.lift)}%</b></div>
      ${guarded ? `<div class="row metric">Support <b class="${r.support_pp > 0.5 ? 'alert' : ''}">${signed(r.support_pp)} pp</b></div>` : ''}
      </article>`).join('')}</section>
      <p class="hint">${guarded ? 'Require ≥3% activation lift and at most +0.5 pp in support requests.' : 'Release rule · At least 3% relative activation lift.'}</p>`;
    const data = input.flatMap(([name, n, a, b, c, d]) => [[name, 'Control', n, a, c], [name, 'New flow', n, b, d]]);
    const table = data.map(([name, ...cells]) => `<tr><th>${name}</th>${cells.map((x) => `<td>${x}</td>`).join('')}</tr>`).join('');
    return {
      title, note, html: document(title, css, body),
      report: document('Onboarding results', css, body + `<h2>Experiment data</h2><p>${note}</p>
        <table><thead><tr><th>Platform</th><th>Group</th><th>Users</th><th>Activated</th><th>Tickets</th></tr></thead><tbody>${table}</tbody></table>
        <p class="hint">Synthetic data · Activation lift compares rates. Support is the difference in ticket rates, in percentage points (pp).</p>`),
      file: { name: 'signup-results.csv', content: 'platform,arm,users,activated,tickets\n' + data.map((r) => r.join(',')).join('\n') + '\n' },
      events: [
        { tool: 'Read signup-results.csv', rows: data, signups: 20000 },
        { tool: 'Calculate activation lift', group_by: split ? 'platform' : 'all', lift_percent: rows.map((r) => r.lift) },
        ...(guarded ? [{ tool: 'Check support guardrail', limit_pp: 0.5, change_pp: rows.map((r) => r.support_pp) }] : []),
        { tool: 'Apply release rule', results: rows },
      ],
    };
  },
};
