// Owner-only controls. A review URL contains the page name and no bearer capability.
import { singleAction } from './async-state.js';

const roles = {
  viewer: 'Can read the page, all versions and comments.',
  commenter: 'Can read, comment, reply and mark versions reviewed.',
  editor: 'Can comment, publish, restore versions and change tags. Only you can manage access.',
};

export function manageAccess(slug, api) {
  if (document.querySelector('dialog.access')) return;
  const path = `/api/artifacts/${encodeURIComponent(slug)}/collaborators`;
  const url = location.origin + '/review/' + slug.split('/').map(encodeURIComponent).join('/');
  const dialog = document.createElement('dialog');
  dialog.className = 'access';
  dialog.setAttribute('aria-labelledby', 'access-title');
  dialog.innerHTML = `<h2 id="access-title">Manage access</h2>
    <p class="meta"></p>
    <form>
      <label>Username<input type="text" name="user" autocomplete="off" required placeholder="Existing username" autofocus></label>
      <label>Role<select name="role"><option value="viewer">Viewer</option><option value="commenter">Commenter</option><option value="editor">Editor</option></select></label>
      <button>Invite</button>
    </form>
    <p class="meta role-help" aria-live="polite"></p>
    <ul aria-label="Collaborators"></ul>
    <p class="meta">Invited users will see this page in <strong>Shared with me</strong>. Removing a user leaves the share link working.</p>
    <p role="status"></p>
    <div class="access-actions"><button data-copy>Copy review link</button><button data-done>Done</button></div>`;
  const form = dialog.querySelector('form'), list = dialog.querySelector('ul'), status = dialog.querySelector('[role=status]');
  const { user, role } = form.elements;
  dialog.querySelector('.meta').textContent = slug;
  role.onchange = () => { dialog.querySelector('.role-help').textContent = roles[role.value]; };
  role.onchange();
  const write = singleAction((pending) => {
    for (const el of dialog.querySelectorAll('input, select, button')) el.disabled = pending;
  });
  const update = (name, value) => write.run(async () => {
    status.textContent = 'Saving…';
    try {
      const result = value
        ? await api(path, { method: 'PUT', body: JSON.stringify({ name, role: value }) })
        : await api(path + '?name=' + encodeURIComponent(name), { method: 'DELETE' });
      if (value) {
        if (user.value.trim().toLowerCase() === result.name) user.value = '';
        status.textContent = `${result.name} is now ${value === 'editor' ? 'an' : 'a'} ${value}.`;
      } else status.textContent = `Removed ${result.revoked}.`;
      await refresh();
    } catch (e) {
      status.textContent = e.message;
      await refresh();
    }
  });
  function row({ name, role: value }) {
    const item = document.createElement('li'), label = document.createElement('span');
    label.textContent = name;
    const select = role.cloneNode(true);
    select.removeAttribute('name');
    select.setAttribute('aria-label', 'Role for ' + name);
    select.value = value;
    select.onchange = () => update(name, select.value);
    const button = document.createElement('button');
    button.textContent = 'Remove';
    button.setAttribute('aria-label', 'Remove ' + name);
    button.onclick = () => update(name);
    item.append(label, select, button);
    return item;
  }
  async function refresh() {
    try {
      const people = await api(path);
      list.replaceChildren(...people.map(row));
      if (!people.length) list.replaceChildren(Object.assign(document.createElement('li'), { textContent: 'No collaborators yet.' }));
    } catch (e) { list.replaceChildren(); status.textContent = e.message; }
  }
  form.onsubmit = (e) => { e.preventDefault(); update(user.value.trim(), role.value); };
  dialog.querySelector('[data-copy]').onclick = async () => {
    try {
      await navigator.clipboard.writeText(url);
      status.textContent = 'Review link copied. Recipients need to sign in.';
    } catch { status.textContent = url; }
  };
  dialog.querySelector('[data-done]').onclick = () => dialog.close();
  dialog.oncancel = (e) => { if (write.pending) e.preventDefault(); };
  dialog.onclose = () => dialog.remove();
  document.body.append(dialog);
  dialog.showModal();
  write.run(refresh).then(() => user.focus());
}
