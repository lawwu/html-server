// Owner controls on Review. Nothing here runs inside uploaded content.
import { esc, when } from './comments.js';
import { singleAction } from './async-state.js';

export function proposalPanel({ pending: p, spec }) {
  const checks = p.checks.map(({ evidence }, i) => `<li><strong>${esc(spec.validation_criteria[i])}</strong>
    <p>${esc(evidence)}</p></li>`).join('');
  return `<h2>Proposed update</h2>
    <p class="meta">Based on v${p.base_version} · ${esc(when(p.submitted_at))}</p>
    <p class="proposal-summary">${esc(p.summary)}</p>
    <details open><summary>Agent checks (${p.checks.length})</summary><ul>${checks}</ul></details>
    <details><summary>Sources and instructions</summary>
      <p>${esc(spec.purpose)}</p><ul>${spec.data_sources.map((s) => `<li>${esc(s)}</li>`).join('')}</ul>
      <p class="instructions">${esc(spec.instructions)}</p>
      <p>Verify every ${spec.freshness_days} day${spec.freshness_days === 1 ? '' : 's'}.</p></details>
    ${p.blocked ? `<p class="err">${esc(p.blocked)}</p>` : ''}
    <div class="decision">${p.blocked ? '' : `<button data-decision="approve">Approve &amp; publish v${p.base_version + 1}</button>`}
      <button data-decision="reject">Reject</button></div>
    <p class="meta">Check the evidence and source before publishing. v${p.base_version} stays live until approval.</p>
    <p class="err" role="alert"></p>`;
}

export function proposalTabs(p, status) {
  const label = { overdue: 'Overdue', unverified: 'Unverified', fresh: 'Up to date' }[status];
  return `<nav class="proposal-tabs" aria-label="Compare proposed update">
    <button data-mode="page">Live v${p.base_version} · ${label}</button>
    <button data-mode="preview">Preview</button>
    <button data-mode="changes">Changes</button>
    <button data-mode="source">Source diff</button>
    <span class="meta" id="proposal-hint"></span>
    <a href="#proposal">Review update ↓</a>
  </nav>`;
}

export function openMaintenance(page, plan, api, reload) {
  const dialog = document.createElement('dialog');
  dialog.className = 'move-dialog maintenance-dialog';
  dialog.setAttribute('aria-labelledby', 'maintenance-title');
  const path = '/api/maintenance/pages/' + encodeURIComponent(page.slug);
  const spec = plan?.spec;
  dialog.innerHTML = `<form>
    <div class="dialog-fields">
      <h2 id="maintenance-title">Maintenance</h2>
      <p>Tell an external agent how to update <strong>${esc(page.title)}</strong>. You review each proposal before it goes live.</p>
      <p class="meta">Keep secrets out of these instructions. HTML Server never fetches sources, runs commands or schedules work.</p>
      ${page.synced ? '<p class="err">This page syncs from a folder. The next sync can replace an approved update.</p>' : ''}
      ${plan?.pending ? '<p class="meta">Approve or reject the pending update before changing this plan.</p>' : ''}
      <fieldset>
      <label>Purpose<textarea name="purpose" rows="2" required maxlength="1000" placeholder="What decision does this page support?"></textarea></label>
      <label>Data sources <span>One reference per line</span>
        <textarea name="data_sources" required rows="2" placeholder="Weekly experiment export"></textarea></label>
      <label>Update instructions
        <textarea name="instructions" required rows="3" maxlength="8000" placeholder="Which numbers, charts and conclusions should change?"></textarea></label>
      <label>Verify every <input name="freshness_days" type="number" min="1" max="3650" step="1" required> days</label>
      <label>Validation criteria <span>One check per line</span>
        <textarea name="validation_criteria" required rows="3" placeholder="Totals match the export"></textarea></label>
      </fieldset>
      ${plan ? `<details class="agent-access"><summary>Agent access</summary>
        <p class="meta">One key covers <strong>all your maintained pages, including private pages</strong>. It can read their current source and propose updates. Only you can approve.</p>
        <p class="meta">Set HTML_SERVER_URL to ${esc(location.origin)} and HTML_SERVER_TOKEN to this key in your MCP client. Start <code>html-server mcp</code>.</p>
        <button type="button" data-key="make"></button>
        <button type="button" data-key="revoke">Revoke key</button>
        <label hidden>Agent key · copy it now, shown once<input name="key" readonly autocomplete="off"></label>
        <p role="status"></p>
      </details>` : '<p class="meta">After saving, open Maintenance again for an agent key. An existing agent key will have access immediately.</p>'}
    </div>
    <div class="move-buttons"><span role="alert" class="move-error"></span>
      ${plan ? '<button type="button" data-remove>Remove plan</button>' : ''}
      <button type="button" data-close>Close</button>
      ${plan?.pending ? '' : '<button type="submit">Save plan</button>'}
    </div></form>`;
  const form = dialog.querySelector('form'), f = form.elements, error = dialog.querySelector('.move-error');
  for (const name of ['purpose', 'instructions', 'freshness_days', 'data_sources', 'validation_criteria']) {
    const value = spec?.[name] ?? (name === 'freshness_days' ? 7 : '');
    f[name].value = Array.isArray(value) ? value.join('\n') : value;
    f[name].readOnly = !!plan?.pending;
  }
  const action = singleAction((busy) => {
    for (const el of dialog.querySelectorAll('input,textarea,button')) el.disabled = busy;
    form.setAttribute('aria-busy', String(busy));
  });
  const run = (fn) => action.run(async () => {
    error.textContent = '';
    try { await fn(); } catch (e) { error.textContent = e.message; }
  });
  const lines = (s) => s.split(/\r?\n/).map((t) => t.trim()).filter(Boolean);
  const save = (url, opts) => run(async () => {
    await api(url, opts);
    if (!dialog.open) return;
    dialog.close();
    reload();
  });
  form.onsubmit = (event) => {
    event.preventDefault();
    if (plan?.pending) return;
    const spec = { purpose: f.purpose.value, data_sources: lines(f.data_sources.value),
      instructions: f.instructions.value, freshness_days: Number(f.freshness_days.value),
      validation_criteria: lines(f.validation_criteria.value) };
    save(path, { method: 'PUT', body: JSON.stringify({ spec, spec_revision: plan?.spec_revision }) });
  };
  if (plan) {
    dialog.querySelector('[data-remove]').onclick = () => {
      if (confirm('Remove maintenance and discard any pending proposal? Published versions stay in history.')) {
        save(path + '?revision=' + plan.spec_revision, { method: 'DELETE' });
      }
    };
    const keys = dialog.querySelector('.agent-access');
    const keyButtons = () => {
      keys.querySelector('[data-key=make]').textContent = plan.has_agent_key ? 'Replace agent key' : 'Create agent key';
      keys.querySelector('[data-key=revoke]').hidden = !plan.has_agent_key;
    };
    keyButtons();
    keys.onclick = (e) => {
      if (!e.target.dataset.key) return;
      const revoke = e.target.dataset.key === 'revoke';
      if (plan.has_agent_key && !confirm(`${revoke ? 'Revoke' : 'Replace'} your agent key for every maintained page? The old key will stop working immediately.`)) return;
      run(async () => {
        const result = await api('/api/maintenance/token', { method: revoke ? 'DELETE' : 'POST' });
        if (!dialog.open) return;
        plan.has_agent_key = !revoke;
        keyButtons();
        f.key.value = result.token ?? '';
        f.key.parentElement.hidden = revoke;
        keys.querySelector('[role=status]').textContent = revoke ? 'Key revoked.' : 'Copy the key to your agent’s secret store.';
      });
    };
    f.key.onclick = () => f.key.select();
  }
  dialog.querySelector('[data-close]').onclick = () => dialog.close();
  dialog.oncancel = (e) => { if (action.pending) e.preventDefault(); };
  dialog.onclose = () => dialog.remove();
  document.body.append(dialog);
  dialog.showModal();
}
