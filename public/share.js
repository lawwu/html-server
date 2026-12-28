// The Share dialog, from the page bar and Review: who can open this page, then the link to send them. It only
// reports access. Manage access and Limited links are where the owner changes it. This
// module runs only in trusted site UI, never inside uploaded content.
import { manageAccess } from './collaborators.js';
import { openShareLinks } from './share-links.js';

const ROLES = { viewer: 'Can read', commenter: 'Can comment', editor: 'Can edit' };
const element = (tag, text, className) => Object.assign(document.createElement(tag), { textContent: text, ...(className ? { className } : {}) });

function audience(page) {
  if (page.visibility === 'public') return ['Public', 'Everyone who can reach this site can read this page.'];
  if (page.visibility === 'team') return [`Team · ${page.team}`, 'Only the people below can open this page.'];
  return ['Private', 'Only the people below can open this page.'];
}

/** Everyone with access, as [name, detail, what they can do], and a note on what this viewer can't see. */
async function readers(page, api) {
  const path = `/api/artifacts/${encodeURIComponent(page.slug)}`;
  const mine = page.role === 'owner', isPrivate = page.visibility === 'private';
  // A private page's team gets no access from it. Others may not see who is in a public page's team.
  const team = !isPrivate && page.team;
  const [people, links, members] = await Promise.all([
    mine && isPrivate ? api(`${path}/collaborators`) : [],
    mine ? api(`${path}/links`) : [],
    team ? api(`/api/teams/${encodeURIComponent(team)}`).then((t) => t.members, () => null) : [],
  ]);
  const rows = [[page.owner, mine ? 'You' : '', 'Owner']];
  for (const { name, role } of people) rows.push([name, '', ROLES[role]]);
  if (!mine && isPrivate && page.role) rows.push(['You', 'Invited by the owner', ROLES[page.role]]);
  if (members) for (const { name } of members) { if (name !== page.owner) rows.push([name, `In ${team}`, 'Can edit']); }
  else rows.push([`Members of ${team}`, '', 'Can edit']);
  if (page.visibility === 'team') rows.push(['Site admins', '', 'Can read']);
  if (page.visibility === 'public') {
    if (page.open_editing) rows.push(['Anyone signed in', 'Open editing is on for this site', 'Can edit']);
    rows.push(['Everyone', '', 'Can read']);
  } else if (page.share_url) rows.push(['Anyone with the share link', 'Copy link copies it. No invitation needed', 'Can read']);
  const active = links.filter((l) => l.active).length;
  if (active) rows.push(['Anyone with a limited link', `${active} active`, 'Can read']);
  return { rows, note: !mine && isPrivate ? `Only ${page.owner} can see who else has access.` : '' };
}

/** `copy(page)`: copy the link for the page as just read, resolving to whether it was copied. */
export function openShare({ slug, title, version, api, copy }) {
  if (document.querySelector('dialog.share-dialog')) return;
  const dialog = document.createElement('dialog');
  dialog.className = 'move-dialog share-dialog';
  dialog.setAttribute('aria-labelledby', 'share-title');
  dialog.innerHTML = `<form method="dialog"><div class="dialog-fields">
    <h2 id="share-title"></h2>
    <h3 id="share-audience">Who can access</h3><p class="meta" data-audience>Loading…</p>
    <ul aria-labelledby="share-audience"></ul><p class="meta" data-note hidden></p>
    <p class="meta" role="status"></p></div>
    <div class="move-buttons"><button type="button" data-access hidden>Manage access</button><button type="button" data-links hidden>Limited links…</button>
    <button>Done</button><button type="button" class="primary" data-copy disabled>Copy link</button></div></form>`;
  const $ = (selector) => dialog.querySelector(selector);
  $('h2').textContent = `Share “${title}”`;
  const status = $('[role=status]');
  let page;
  async function load() {
    try {
      const next = await api(`/api/artifacts/${encodeURIComponent(slug)}?summary=1`);
      const { rows, note } = await readers(next, api);
      page = next;
      const [name, text] = audience(page);
      $('[data-audience]').replaceChildren(element('strong', name + '.'), ` ${text}`);
      $('ul').replaceChildren(...rows.map(([who, detail, can]) => {
        const item = element('li', ''), label = element('span', who);
        if (detail) label.append(element('small', detail));
        item.append(label, element('span', can, 'share-can'));
        return item;
      }));
      $('[data-note]').textContent = note;
      $('[data-note]').hidden = !note;
      $('[data-access]').hidden = !page.can_manage_collaborators;
      $('[data-links]').hidden = !page.can_move;
      $('[data-copy]').disabled = false;
      status.textContent = '';
    } catch (e) {
      // Never leave an out-of-date list on show as if it were current.
      page = null;
      $('ul').replaceChildren();
      $('[data-audience]').textContent = '';
      $('[data-copy]').disabled = true;
      status.textContent = `Could not load who has access: ${e.message}`;
    }
  }
  // Each opens over this dialog, which is read again once the owner is done there.
  const nested = (selector, open) => async () => {
    await open();
    document.querySelector(selector)?.addEventListener('close', load, { once: true });
  };
  $('[data-access]').onclick = nested('dialog.access', () => manageAccess(page.slug, api));
  $('[data-links]').onclick = nested('dialog.link-dialog', () => { openShareLinks({ slug: page.slug, title: page.title, version, api }); });
  $('[data-copy]').onclick = async () => {
    if (!await copy(page)) return;
    status.textContent = page.visibility === 'public' ? 'Link copied.'
      : page.share_url ? 'Share link copied. Anyone who has it can read this page.'
        : 'Link copied. It opens only for people with access.';
  };
  dialog.addEventListener('close', () => dialog.remove());
  document.body.append(dialog);
  dialog.showModal();
  load().then(() => { if (dialog.open) $('[data-copy]').focus(); });
}
