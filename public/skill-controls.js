// Trusted controls for a particular immutable skill version. A recommendation
// is visible to page readers, while a Claude pin belongs to this account alone.
import { copyText } from './clipboard.js';
import { artifact, json, readText } from './run-api.js';
import { openForm } from './run-forms.js';

function element(tag, text, className) {
  const node = document.createElement(tag);
  if (text) node.textContent = text;
  if (className) node.className = className;
  return node;
}

function copyButton(label, text, command = false) {
  const button = element('button', '', command ? 'skill-command' : '');
  const caption = element(command ? 'code' : 'span', label);
  button.append(caption);
  button.type = 'button';
  if (command) {
    button.title = 'Copy Claude command';
    button.setAttribute('aria-label', button.title + ' ' + label);
  }
  button.onclick = async () => {
    button.disabled = true;
    caption.textContent = await copyText(text) ? 'Copied' : 'Copy failed';
    setTimeout(() => { caption.textContent = label; button.disabled = false; }, 1500);
  };
  return button;
}

export function skillControls(section, page, selected, address) {
  const { enabled_version: enabled, enabled_name: name, promoted_version: promoted, previous_version: previous } = page.claude;
  const path = artifact(page.slug), version = selected.n;
  const link = (text, href) => Object.assign(element('a', text), { href });
  const row = () => {
    const box = element('div', '', 'run-row');
    const info = element('div', '', 'run-actions'), actions = element('div', '', 'run-actions');
    box.append(info, actions);
    section.append(box);
    return { info, actions };
  };

  function change(label, target, personal, confirm, explanation) {
    const b = element('button', label);
    b.type = 'button';
    b.setAttribute('aria-haspopup', 'dialog');
    b.onclick = async () => {
      const current = personal ? enabled : promoted;
      const endpoint = path + (personal ? '/claude' : '/promotion');
      const snapshot = page.versions.find(v => v.n === target);
      b.disabled = true;
      try {
        if (snapshot?.size > 1_000_000) throw new Error('Claude accepts a SKILL.md up to 1 MB.');
        const source = target && await readText(`${path}/versions/${target}`);
        const form = openForm(confirm + '?', `<p data-explanation></p>
          ${target ? '<p class="run-hint" data-source></p><pre class="run-source skill-preview" tabindex="0"></pre>' : ''}
          ${target && personal ? '<p class="run-hint">Use the same account in Claude Code. Reconnect HTML Server in /mcp to refresh your commands.</p>' : ''}`,
        confirm, async (_, token) => {
          if (target) {
            const body = { version: target, sha256: snapshot.sha256, base_version: current ?? 0 };
            await json(endpoint, { token, method: 'PUT', body: JSON.stringify(body) });
          } else await json(endpoint + '?base=' + current, { token, method: 'DELETE' });
          // Keep the reviewed version on screen, even after changing the default.
          const here = new URL(location.href);
          here.searchParams.set('v', version);
          return here.href;
        });
        form.querySelector('[data-explanation]').textContent = explanation;
        if (target) {
          form.querySelector('[data-source]').textContent = `${page.slug} · v${target} · ${snapshot.author}`;
          form.querySelector('pre').textContent = source;
        }
      } catch (error) { document.getElementById('run-status').textContent = error.message; }
      finally { b.disabled = false; }
    };
    return b;
  }

  section.hidden = false;
  const personal = row();
  personal.info.append(element('strong', 'Claude Code'));
  if (selected.builtin) {
    const command = '/html-server:' + selected.builtin;
    personal.info.append(element('span', 'Built in', 'run-access'), copyButton(command, command, true));
  }
  if (enabled) {
    const command = '/html-server:' + name;
    personal.info.append(link(`Enabled v${enabled}`, address(enabled, 'source')), copyButton(command, command, true));
    if (page.can_comment && page.claude.enabled_uri) {
      const prompt = `${command} If publishing my own result with this skill (v${enabled}), pass skill_uri "${page.claude.enabled_uri}" to publish_page or patch_page to record a private run without a trace. `;
      personal.info.append(copyButton('Copy run prompt', prompt));
    }
  }
  personal.info.append(link('MCP setup', '/docs/mcp#skills-over-mcp'));
  if (!selected.builtin && enabled !== version) {
    const access = page.can_comment ? 'When the agent records a result, the run starts private.' : 'Recording a run requires comment access.';
    personal.actions.append(change(enabled ? `Switch to v${version}` : 'Enable in Claude', version, true, `Enable v${version}`,
      `Only enable instructions you trust. Claude can use this version with your tools. ${enabled ? `It replaces v${enabled} on your account. ` : ''}Later edits and promotions leave your choice in place. ${access}`));
  }
  if (enabled) personal.actions.append(change('Disable', null, true, `Disable v${enabled}`,
    'Remove this skill from your MCP connection. Existing runs and other accounts keep their settings. Reconnect Claude Code to refresh its commands.'));

  if (!promoted && (page.role !== 'owner' || selected.builtin)) return;
  const team = row();
  if (promoted) {
    team.info.append(link(`Promoted v${promoted}`, address(promoted)), element('span', 'Default for readers', 'run-hint'));
  } else team.info.append(element('strong', 'Team default'), element('span', 'Latest version', 'run-hint'));
  if (page.role !== 'owner') return;
  const explain = n => `Readers opening this skill without a version will see v${n}. Each person chooses which version Claude uses. Your source history and runs stay intact.`;
  if (promoted !== version && !selected.builtin && version !== previous) {
    const label = `Promote v${version}`;
    team.actions.append(change(label, version, false, label, explain(version)));
  }
  if (previous) {
    const label = `Roll back to v${previous}`;
    team.actions.append(change(label, previous, false, label, explain(previous)));
  }
  if (promoted) team.actions.append(change('Clear promotion', null, false, 'Clear promotion',
    'Readers will see the latest version by default. Everyone keeps their own Claude pin.'));
}
