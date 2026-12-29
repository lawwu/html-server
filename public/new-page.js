// The New dialog: a page started here rather than uploaded. Each kind of page says how one
// begins; the server's NEW_PAGES (src/pages.js) lists the ones on offer. Trusted site UI only.
import { singleAction } from './async-state.js';
import { editingAddress, openingAddress } from './page-address.js';
import { browserSignIn } from './signin.js';

/** kind → (title) => { ext, body, query, at, edit }: what is sent to PUT /api/artifacts/<name><at>, and
 * whether to go on to its editor, where that isn't the page itself. */
const START = {
  sheet: (title) => ({ ext: '.html', at: '/content', query: {}, body: JSON.stringify({ type: 'sheet', content: { title, sheets: [{ name: 'Sheet1' }] } }) }),
  document: (title) => ({ ext: '.md', query: { kind: 'document' }, body: `# ${title.replace(/([\\`*_[\]<>#~|])/g, '\\$1')}\n` }),
  slides: (title) => ({ ext: '.html', query: {}, at: '/content', edit: true, body: JSON.stringify({ type: 'slides', content: { title, slides: [{ title: '' }] } }) }),
};

/** A page's name from its title: "Q3 plan: draft" → "q3-plan-draft". */
export const nameFrom = (title) => title.normalize('NFC').toLowerCase().replace(/['’]/g, '').replace(/[^\p{L}\p{N}\p{M}]+/gu, '-').replace(/^[^\p{L}\p{N}]+|-+$/gu, '').slice(0, 80).replace(/-+$/, '') || 'untitled';

export function openNew({ kinds, folder = '' }) {
  if (document.querySelector('dialog.new-dialog')) return;
  const auth = browserSignIn();
  const dialog = document.createElement('dialog');
  dialog.className = 'move-dialog new-dialog';
  dialog.setAttribute('aria-labelledby', 'new-title');
  dialog.innerHTML = `<form><div class="dialog-fields"><h2 id="new-title"></h2>
    <fieldset class="new-kinds"><legend class="sr-only">What to make</legend></fieldset>
    <label>Title <input name="title" required maxlength="200" autocomplete="off" placeholder="Untitled"></label>
    <label class="move-signin">Sign-in token <input name="token" type="password" autocomplete="off"></label>
    <label class="new-private"><input type="checkbox" name="private" checked><span><strong>Private</strong> · Only you, people you invite and anyone with its share link can open it.</span></label>
    <p class="move-error" role="alert"></p></div>
    <div class="move-buttons"><button type="button" data-cancel>Cancel</button><button type="submit">Create</button></div></form>`;
  const form = dialog.querySelector('form'), f = form.elements, error = dialog.querySelector('.move-error');
  const only = kinds.length === 1;
  dialog.querySelector('h2').textContent = only ? `New ${kinds[0].label.toLowerCase()}` : 'New page';
  dialog.querySelector('.new-kinds').hidden = only;
  dialog.querySelector('.new-kinds').append(...kinds.map(({ kind, label, about }, i) => {
    const row = document.createElement('label');
    const words = Object.assign(document.createElement('span'), { textContent: ` · ${about}` });
    words.prepend(Object.assign(document.createElement('strong'), { textContent: label }));
    row.append(Object.assign(document.createElement('input'), { type: 'radio', name: 'kind', value: kind, defaultChecked: !i }), words);
    return row;
  }));
  const signin = dialog.querySelector('.move-signin');
  signin.hidden = auth.signedIn;
  const writing = singleAction((pending) => { for (const el of form.querySelectorAll('input, button')) el.disabled = pending; });
  dialog.querySelector('[data-cancel]').onclick = () => dialog.close();
  dialog.addEventListener('close', () => dialog.remove());
  form.onsubmit = (e) => {
    e.preventDefault();
    const title = f.title.value.trim(), kind = form.querySelector('[name="kind"]:checked').value, visibility = f.private.checked ? 'private' : 'public', token = f.token.value.trim();
    if (!title) return;
    writing.run(async () => {
      error.textContent = '';
      const { ext, body, query, at = '', edit } = START[kind](title);
      const name = (folder ? `${folder}/` : '') + nameFrom(title);
      for (let n = 1; ; n++) {
        const path = `${name}${n > 1 ? `-${n}` : ''}${ext}`;
        let r, data;
        try {
          r = await auth.request(`/api/artifacts/${encodeURIComponent(path)}${at}?${new URLSearchParams({ ...query, base: 0, visibility, summary: 1 })}`, { method: 'PUT', body, ...(signin.hidden ? {} : { token }) });
          data = await r.json().catch(() => null);
        } catch (err) { error.textContent = `Not created: ${err.message}`; return; }
        if (r.ok) {
          if (!signin.hidden) auth.save(token);
          location.assign(edit ? editingAddress(data.slug, kind) : openingAddress(data, { session: auth.session }));
          return;
        }
        // The name is taken: this is a new page, so it gets the next one.
        if (r.status === 409 && n < 50) continue;
        if (r.status === 401 && !auth.session) signin.hidden = false;
        error.textContent = r.status === 401 ? 'Sign in to create a page: that token was not accepted.' : data?.error || r.statusText;
        return;
      }
    });
  };
  document.body.append(dialog);
  dialog.showModal();
  f.title.focus();
}

/** The New button, where the page has one. */
export function bindNew() {
  const button = document.getElementById('new-page');
  if (button) button.onclick = () => openNew({ kinds: JSON.parse(button.dataset.kinds), folder: button.dataset.folder });
}
bindNew();
