// The Share dialog, from the page bar and Review: who can open this page, then the link to send them. The
// owner changes the audience, invites people to a private page and resets the share link
// here, and opens Limited links from here. This module runs only in trusted site UI, never inside uploaded content.
import { ask } from './ask.js';
import { singleAction } from './async-state.js';
import { openShareLinks } from './share-links.js';
import { suggestions } from './suggest.js';

const ROLES = { viewer: 'Can read', commenter: 'Can comment', editor: 'Can edit' };
const roleOptions = () => Object.entries(ROLES).map(([value, label]) => new Option(label, value));
const element = (tag, text, className) => Object.assign(document.createElement(tag), { textContent: text, ...(className ? { className } : {}) });

function audience(page) {
  if (page.visibility === 'public') return ['Public', 'Everyone who can reach this site can read this page.'];
  if (page.visibility === 'team') return [`Team · ${page.team}`, 'Only the people below can open this page.'];
  return ['Private', 'Only the people below can open this page.'];
}

/** Everyone with access, as [name, detail, what they can do, `resets` for a link to reset or the invited person's `role`], and a note on what this viewer can't see. */
async function readers(page, api) {
  const path = `/api/artifacts/${encodeURIComponent(page.slug)}`;
  const mine = page.role === 'owner', isPrivate = page.visibility === 'private';
  // A private page's team gets no access from it. Others may not see who is in a public page's team.
  const team = !isPrivate && page.team;
  const [people, links, members, teams] = await Promise.all([
    mine && isPrivate ? api(`${path}/collaborators`) : [],
    mine ? api(`${path}/links`) : [],
    team ? api(`/api/teams/${encodeURIComponent(team)}`).then((t) => t.members, () => null) : [],
    mine ? api('/api/teams').then((all) => all.filter((t) => t.role).map((t) => t.name)) : [],
  ]);
  const rows = [[page.owner, mine ? 'You' : '', 'Owner']];
  for (const { name, role } of people) rows.push([name, '', ROLES[role], { role }]);
  if (!mine && isPrivate && page.role) rows.push(['You', 'Invited by the owner', ROLES[page.role]]);
  if (members) for (const { name } of members) { if (name !== page.owner) rows.push([name, `In ${team}`, 'Can edit']); }
  else rows.push([`Members of ${team}`, '', 'Can edit']);
  if (page.visibility === 'team') rows.push(['Site admins', '', 'Can read']);
  if (page.visibility === 'public') {
    if (page.open_editing) rows.push(['Anyone signed in', 'Open editing is on for this site', 'Can edit']);
    rows.push(['Everyone', '', 'Can read']);
  } else if (page.share_url) rows.push(['Anyone with the share link', 'Copy link copies it. No invitation needed', 'Can read', { resets: mine }]);
  const active = links.filter((l) => l.active).length;
  if (active) rows.push(['Anyone with a limited link', `${active} active`, 'Can read']);
  // A page may still be the team's after its owner left it.
  if (mine && page.visibility === 'team' && !teams.includes(page.team)) teams.push(page.team);
  return { rows, teams, invited: people.length, limited: active, note: !mine && isPrivate ? `Only ${page.owner} can see who else has access.` : '' };
}

/** What to ask before the audience becomes `to` (and `team`): who gains or loses the page, and what stops working. */
function question(page, to, team, invited) {
  const order = ['public', 'team', 'private'];
  // As the server decides it: fewer readers than before means a new share link.
  const fewer = order.indexOf(to) > order.indexOf(page.visibility) || (to === 'team' && page.visibility === 'team');
  const name = (visibility, t) => ({ public: 'Public', private: 'Private' }[visibility] ?? `Team · ${t}`);
  return {
    title: to === 'team' ? `Share this page with ${team}?` : `Make this page ${to}?`,
    from: name(page.visibility, page.team), to: name(to, team),
    points: [
      to === 'public' ? 'Everyone who can reach this site will be able to read it, with its earlier versions.'
        : to === 'team' ? `Members of ${team} will be able to read and edit it, and site admins to read it.`
          : 'Only you and people you invite will be able to open it.',
      fewer ? 'Its share link and any limited links will stop working.' : '',
      page.visibility === 'private' && invited ? 'The roles you gave people by name are paused until it is private again.' : '',
    ].filter(Boolean),
    action: to === 'team' ? 'Share with team' : `Make ${to}`,
  };
}

/** `copy(page)`: copy the link for the page as just read, resolving to whether it was copied.
 * `changed()`: the audience or the share link is new, so what the caller knows of the page is old. */
export function openShare({ slug, title, version, api, copy, changed }) {
  if (document.querySelector('dialog.share-dialog')) return;
  const dialog = document.createElement('dialog');
  dialog.className = 'move-dialog share-dialog';
  dialog.setAttribute('aria-labelledby', 'share-title');
  dialog.innerHTML = `<form method="dialog"><div class="dialog-fields">
    <h2 id="share-title"></h2>
    <h3 id="share-audience">Who can access</h3><select aria-labelledby="share-audience" hidden></select><p class="meta" data-audience>Loading…</p>
    <div class="share-invite" hidden><div class="share-user"><input name="user" autocomplete="off" autocapitalize="none" spellcheck="false" aria-label="Username to invite" placeholder="Invite by username"></div>
      <select name="role" aria-label="Role"></select><button value="invite">Invite</button></div>
    <p class="meta" data-invited hidden>Invited people find this page in <strong>Shared with me</strong>. <button type="button">Copy link for invited people</button></p>
    <ul data-people aria-labelledby="share-audience"></ul><p class="meta" data-note hidden></p>
    </div>
    <div class="move-buttons"><p class="meta" role="status"></p><button type="button" data-links hidden>Limited links…</button>
    <button>Done</button><button type="button" class="primary" data-copy disabled>Copy link</button></div></form>`;
  const $ = (selector) => dialog.querySelector(selector);
  $('h2').textContent = `Share “${title}”`;
  const status = $('[role=status]'), select = $('select'), invite = $('.share-invite');
  const { user, role: newRole } = $('form').elements;
  newRole.append(...roleOptions());
  let page, now;
  const write = singleAction((pending) => {
    for (const el of dialog.querySelectorAll('select, input, button')) el.disabled = pending || (el.matches('[data-copy]') && !page);
  });
  /** Send one change, then read the page again: what is on show is always what the server says. */
  const change = (path, done, opts = { method: 'POST' }) => write.run(async () => {
    status.textContent = 'Saving…';
    let result, saved = true;
    try { result = done(await api(`/api/artifacts/${encodeURIComponent(page.slug)}/${path}`, opts)); } catch (e) { result = e.message; saved = false; }
    await Promise.all([load(), changed()]);
    if (page) status.textContent = result;
    return saved;
  });
  const setRole = (name, role) => change('collaborators',
    (r) => `${r.name} is invited: ${ROLES[r.role].toLowerCase()}.`, { method: 'PUT', body: JSON.stringify({ name, role }) });
  // Enter in the username presses Invite, the form's first submit button. Done closes the dialog.
  $('form').onsubmit = async (e) => {
    if (e.submitter?.value !== 'invite') return;
    e.preventDefault();
    const name = user.value.trim();
    if (!name) { status.textContent = 'Enter the username of someone with an account here.'; user.focus(); return; }
    if (await setRole(name, newRole.value)) user.value = '';
    user.focus();
  };
  suggestions(user, { label: 'People to invite', find: (text, signal) =>
    api(`/api/artifacts/${encodeURIComponent(page.slug)}/invitees?q=${encodeURIComponent(text)}`, { signal }) });
  /** An invited person's role, to change, and Remove. */
  function invited(name, role) {
    const roles = document.createElement('select'), remove = Object.assign(element('button', 'Remove'), { type: 'button' });
    roles.append(...roleOptions());
    roles.value = role;
    roles.setAttribute('aria-label', 'Role for ' + name);
    remove.setAttribute('aria-label', 'Remove ' + name);
    roles.onchange = async () => {
      await setRole(name, roles.value);
      [...dialog.querySelectorAll('li select')].find((el) => el.getAttribute('aria-label') === 'Role for ' + name)?.focus(); // the list is new
    };
    remove.onclick = async () => {
      await change(`collaborators?name=${encodeURIComponent(name)}`, (r) => `Removed ${r.revoked}. Links to this page still work.`, { method: 'DELETE' });
      user.focus();
    };
    return [roles, remove];
  }
  const choice = (p) => (p.visibility === 'team' ? `team:${p.team}` : p.visibility);
  select.onchange = async () => {
    const [to, team] = select.value.split(/:(.*)/s);
    if (!await ask(question(page, to, team, now.invited))) { select.value = choice(page); return; }
    await change(`visibility?to=${to}${team ? `&team=${encodeURIComponent(team)}` : ''}`,
      () => to === 'team' ? `Shared with ${team}.` : `This page is now ${to}.`);
    select.focus();
  };
  async function reset() {
    const { limited } = now;
    const sure = await ask({ title: 'Reset the share link?', action: 'Reset link', points: [
      'The old link will stop working for everyone who has it.',
      limited ? `So will ${limited} limited ${limited === 1 ? 'link' : 'links'}.` : '',
      'Copy link will copy the new one.',
    ].filter(Boolean) });
    if (!sure) return;
    await change('share', () => 'Share link reset. Copy link copies the new one.');
    $('[data-copy]').focus();
  }
  async function load() {
    try {
      const next = await api(`/api/artifacts/${encodeURIComponent(slug)}?summary=1`);
      const found = await readers(next, api);
      const { rows, note, teams } = found;
      page = next;
      now = found;
      const [name, text] = audience(page);
      select.hidden = !page.can_move;
      select.replaceChildren(new Option('Private', 'private'), ...teams.map((t) => new Option(`Team · ${t}`, `team:${t}`)), new Option('Public', 'public'));
      select.value = choice(page);
      $('[data-audience]').replaceChildren(...(page.can_move ? [text] : [element('strong', name + '.'), ` ${text}`]));
      $('[data-people]').replaceChildren(...rows.map(([who, detail, can, { resets, role } = {}]) => {
        const item = element('li', ''), label = element('span', who);
        if (detail) label.append(element('small', detail));
        item.append(label);
        if (role) { item.append(...invited(who, role)); return item; }
        if (resets) {
          const button = Object.assign(element('button', 'Reset'), { type: 'button', onclick: reset });
          button.setAttribute('aria-label', 'Reset share link');
          item.append(button);
        }
        item.append(element('span', can, 'share-can'));
        return item;
      }));
      $('[data-note]').textContent = note;
      $('[data-note]').hidden = !note;
      invite.hidden = $('[data-invited]').hidden = !page.can_manage_collaborators;
      $('[data-links]').hidden = !page.can_move;
      $('[data-copy]').disabled = false;
      status.textContent = '';
    } catch (e) {
      // Never leave an out-of-date list on show as if it were current.
      page = null;
      select.hidden = invite.hidden = $('[data-invited]').hidden = true;
      $('[data-people]').replaceChildren();
      $('[data-audience]').textContent = '';
      $('[data-copy]').disabled = true;
      status.textContent = `Could not load who has access: ${e.message}`;
    }
  }
  // Limited links opens over this dialog, which is read again once the owner is done there.
  $('[data-links]').onclick = () => {
    openShareLinks({ slug: page.slug, title: page.title, version, api });
    document.querySelector('dialog.link-dialog')?.addEventListener('close', load, { once: true });
  };
  // Review's address holds no share link, and asks someone who isn't signed in to do so.
  $('[data-invited] button').onclick = async () => {
    const url = `${location.origin}/review/${page.slug.split('/').map(encodeURIComponent).join('/')}`;
    try { await navigator.clipboard.writeText(url); status.textContent = 'Link copied. It opens only for invited people, signed in.'; } catch { prompt('Copy this link', url); }
  };
  $('[data-copy]').onclick = async () => {
    if (!await copy(page)) return;
    status.textContent = page.visibility === 'public' ? 'Link copied.'
      : page.share_url ? 'Share link copied. Anyone who has it can read this page.'
        : 'Link copied. It opens only for people with access.';
  };
  // Switching accounts closes this dialog, and a question it asked goes with it.
  dialog.addEventListener('close', () => { dialog.remove(); document.querySelector('dialog.ask-dialog')?.close(); });
  document.body.append(dialog);
  dialog.showModal();
  load().then(() => { if (dialog.open) $('[data-copy]').focus(); });
}
