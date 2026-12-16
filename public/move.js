// This module runs only in trusted site UI, never inside uploaded content.
import { browserSignIn } from './signin.js';
import { singleAction } from './async-state.js';
export async function openMove(pages, onMoved) {
  const auth = browserSignIn();
  if (document.querySelector('dialog.move-dialog')) return;
  const dialog = document.createElement('dialog');
  dialog.className = 'move-dialog';
  dialog.setAttribute('aria-labelledby', 'move-title');
  dialog.innerHTML = `<form><div class="dialog-fields"><h2 id="move-title">Move ${pages.length === 1 ? 'artifact' : 'artifacts'}</h2>
    <label>Folder <input name="folder" list="move-folders" placeholder="Leave empty for the top level"></label>
    <datalist id="move-folders"></datalist>
    ${pages.length === 1 ? '<label>File name <input name="filename" required></label>' : ''}
    <label class="move-signin">Sign-in token <input name="token" type="password" autocomplete="off"></label>
    <p class="meta">History and share links stay intact. Old addresses will redirect.</p>
    <ul class="move-preview"></ul><p class="move-error" role="status"></p>
    </div>
    <div class="move-buttons"><button type="button" data-cancel>Cancel</button><button type="submit">Move</button></div>
    </form>`;
  const form = dialog.querySelector('form');
  const folder = form.elements.folder, filename = form.elements.filename;
  const tokenInput = form.elements.token, error = dialog.querySelector('.move-error');
  const writing = singleAction((pending) => {
    form.setAttribute('aria-busy', String(pending));
    form.querySelectorAll('input, button').forEach((el) => { el.disabled = pending; });
    form.querySelector('[type="submit"]').textContent = pending ? 'Moving…' : 'Move';
  });
  tokenInput.value = auth.token;
  dialog.querySelector('.move-signin').hidden = auth.signedIn;
  if (pages.length === 1) {
    folder.value = pages[0].split('/').slice(0, -1).join('/');
    filename.value = pages[0].split('/').at(-1);
  }
  const moves = () => pages.map((from) => ({ from, to: [folder.value.trim().replace(/^\/+|\/+$/g, ''), filename ? filename.value.trim() : from.split('/').at(-1)].filter(Boolean).join('/') }));
  const preview = () => {
    dialog.querySelector('.move-preview').replaceChildren(...moves().map(({ from, to }) => {
      const li = document.createElement('li'); li.textContent = `${from} → /${to}`; return li;
    }));
  };
  form.addEventListener('input', preview);
  dialog.querySelector('[data-cancel]').onclick = () => { if (!writing.pending) dialog.close(); };
  dialog.addEventListener('cancel', (e) => { if (writing.pending) e.preventDefault(); });
  dialog.addEventListener('close', () => dialog.remove());
  document.body.append(dialog); preview(); dialog.showModal(); folder.focus();
  form.onsubmit = async (e) => {
    e.preventDefault();
    await writing.run(async () => {
      error.textContent = '';
      let needsSignIn = false;
      try {
        const token = tokenInput.value.trim();
        const r = await auth.request('/api/moves', { method: 'POST', token, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ moves: moves() }) });
        const data = await r.json();
        if (!r.ok) {
          if (r.status === 401) { dialog.querySelector('.move-signin').hidden = false; needsSignIn = true; }
          throw new Error(data.error || 'Move failed');
        }
        if (token) auth.save(token);
        dialog.close(); onMoved(data.results);
      } catch (err) { error.textContent = err.message; }
      return needsSignIn;
    }).then((needsSignIn) => { if (needsSignIn) tokenInput.focus(); });
  };
  try {
    const r = await auth.request('/api/folders', { token: tokenInput.value });
    if (r.ok) for (const name of await r.json()) {
      const opt = document.createElement('option'); opt.value = name; dialog.querySelector('datalist').append(opt);
    }
  } catch { /* choosing a new path still works */ }

}
