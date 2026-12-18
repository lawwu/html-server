import { browserSignIn } from './signin.js';
import { singleAction } from './async-state.js';

const button = document.getElementById('remix');
if (button?.dataset.source) button.onclick = () => openRemix(button.dataset);

export async function openRemix({ source, name, origin, digest }) {
  const auth = browserSignIn();
  const dialog = document.createElement('dialog');
  dialog.className = 'move-dialog remix-dialog';
  dialog.setAttribute('aria-label', 'Remix HTML');
  dialog.innerHTML = [
    '<header><h2>Remix HTML</h2><button type="button" class="close">Close</button></header>',
    '<p class="meta"></p><form autocomplete="off" hidden>',
    '<label>New page name<input name="slug" required spellcheck="false"></label>',
    '<label>HTML<textarea name="html" required rows="13" spellcheck="false"></textarea></label>',
    '<label>Access token<input name="token" type="password" autocomplete="off"></label>',
    '<p class="meta">Preview runs scripts in a sandbox. External requests are possible. The original stays unchanged.</p>',
    '<div><button type="button" class="preview">Preview HTML</button> <button class="primary">Save private copy</button></div>',
    '</form><p role="status">Loading source…</p><section></section>',
  ].join('');
  const el = selector => dialog.querySelector(selector);
  const form = el('form'), { slug, html, token } = form.elements, preview = el('section');
  const say = text => { el('[role=status]').textContent = text; };
  const write = singleAction(busy => {
    for (const field of form.elements) field.disabled = busy;
    el('.close').disabled = busy;
  });
  el('.close').onclick = () => dialog.close();
  dialog.oncancel = e => { if (write.pending) e.preventDefault(); };
  dialog.onclose = () => dialog.remove();
  document.body.append(dialog);
  dialog.showModal();
  let original;
  try {
    const response = await auth.request(source, { cache: 'no-store', redirect: 'error' });
    if (!response.ok) throw new Error();
    original = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(await response.arrayBuffer());
    digest ||= response.headers.get('X-Source-SHA256');
  } catch {
    return say('Could not read the original HTML. Check your access and try again.');
  }
  if (!dialog.open) return;
  const note = 'Remixed from ' + origin + (digest ? ' · sha256:' + digest : '');
  el('.meta').textContent = note;
  slug.value = name.split('/').pop().replace(/\.html?$/i, '').slice(0, 88) + '-copy.html';
  html.value = original;
  const initial = html.value; // textarea normalizes line endings
  token.parentElement.hidden = auth.signedIn;
  const body = () => html.value === initial ? original : html.value;
  html.oninput = () => preview.replaceChildren();
  el('.preview').onclick = () => {
    const frame = document.createElement('iframe');
    frame.setAttribute('sandbox', 'allow-scripts');
    frame.referrerPolicy = 'no-referrer';
    frame.title = 'Remix preview';
    frame.srcdoc = body();
    preview.replaceChildren(frame);
    frame.scrollIntoView({ block: 'nearest' });
  };
  form.onsubmit = event => {
    event.preventDefault();
    const destination = slug.value.trim();
    if (!/\.html?$/i.test(destination) || destination.length > 500 ||
      !destination.split('/').every(p => /^[\p{L}\p{N}][\p{L}\p{N}\p{M}._-]{0,99}$/u.test(p))) {
      return say('Choose a new .html name. Use letters, digits, dots, dashes or underscores in each folder and filename.');
    }
    const path = destination.split('/').map(encodeURIComponent).join('/');
    const credential = token.value.trim() || auth.token;
    if (!auth.session && !credential) return say('Enter your access token to save a private copy.');
    write.run(async () => {
      say('Saving private copy…');
      try {
        const params = new URLSearchParams({ visibility: 'private', note, summary: '1' });
        const response = await auth.request('/api/publish/' + path + '?' + params, {
          method: 'POST', body: '{"kind":"page"}\n' + body(), token: credential, redirect: 'error',
        });
        if (response.status === 409) return say('This name is taken. Choose a new page name.');
        if (!response.ok) {
          if (response.status === 401 && !auth.session) token.parentElement.hidden = false;
          return say((await response.json()).error || 'Could not save the copy.');
        }
        if (credential) auth.save(credential);
        const link = document.createElement('a');
        link.textContent = 'Open private copy';
        link.href = '/review/' + path + '?v=1';
        preview.replaceChildren();
        form.remove();
        say('Saved ' + destination + '. ');
        el('[role=status]').append(link);
        link.focus();
      } catch { say('Could not confirm the save. Check your pages before retrying.'); }
    });
  };
  form.hidden = false;
  say('');
  slug.focus();
  slug.select();
}
