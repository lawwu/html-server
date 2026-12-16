// The page bar's Limited links dialog: links to this page that stop working by themselves
// (after a time or so many views), may ask a password, and may stay on one version. For the
// page's owner. This module runs only in trusted site UI, never inside uploaded content.
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const when = (t) => new Date(t * 1000).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' });

/** `api(path, opts)`: the caller's signed-in request; `version`: the one on show. */
export async function openShareLinks({ slug, title, version, api }) {
  if (document.querySelector('dialog.link-dialog')) return;
  const S = slug.split('/').map(encodeURIComponent).join('/');
  const dialog = document.createElement('dialog');
  dialog.className = 'move-dialog link-dialog';
  dialog.setAttribute('aria-labelledby', 'link-title');
  dialog.innerHTML = `<form><h2 id="link-title">Limited links</h2>
    <p class="meta">A link to “${esc(title)}” that stops working by itself. Until then, anyone who has it reads the page, private or not.</p>
    <label>Stops working after <select name="expires">
      <option value="1h">1 hour</option><option value="1d">1 day</option><option value="7d" selected>7 days</option><option value="30d">30 days</option><option value="">No time limit</option></select></label>
    <label>Views allowed <input name="views" type="number" min="1" step="1" inputmode="numeric" placeholder="Any number"></label>
    <label>Password <input name="password" type="text" autocomplete="off" minlength="4" maxlength="200" placeholder="None"></label>
    <label class="link-check"><input name="pin" type="checkbox"> Show v${Number(version)} only, whatever is published later</label>
    <p class="move-error" role="status"></p>
    <div class="move-buttons"><button type="button" data-cancel>Close</button><button type="submit">Make link</button></div>
    <p class="link-made" hidden><label>New link <input name="made" readonly></label> <button type="button" data-copy>Copy</button></p>
    <h3>Links to this page</h3><ul class="link-list"><li class="meta">Loading…</li></ul></form>`;
  const form = dialog.querySelector('form'), error = dialog.querySelector('.move-error'), list = dialog.querySelector('.link-list');
  const made = dialog.querySelector('.link-made');
  const describe = (l) => [
    l.active ? null : 'ran out',
    l.expires_at == null ? 'no time limit' : `${l.expires_at * 1000 > Date.now() ? 'until' : 'expired'} ${when(l.expires_at)}`,
    `${l.views}${l.max_views != null ? ` of ${l.max_views}` : ''} ${l.views === 1 && l.max_views == null ? 'view' : 'views'}`,
    l.has_password ? 'password' : null, l.version != null ? `v${l.version} only` : null, l.note || null,
  ].filter(Boolean).join(' · ');
  async function load() {
    try {
      const links = await api(`/api/artifacts/${S}/links`);
      list.innerHTML = links.length ? links.map((l) => `<li${l.active ? '' : ' class="done"'}><code>${esc(l.url.replace(/^(.*\/v\/.{6}).*$/, '$1…'))}</code> <span class="meta">${esc(describe(l))}</span>
        ${l.active ? `<button type="button" data-copy-url="${esc(l.url)}">Copy</button> ` : ''}<button type="button" data-revoke="${l.id}">${l.active ? 'Revoke' : 'Remove'}</button></li>`).join('')
        : '<li class="meta">None yet.</li>';
    } catch (e) { list.innerHTML = `<li class="meta">${esc(e.message)}</li>`; }
  }
  const copy = async (text, button) => {
    try { await navigator.clipboard.writeText(text); button.textContent = 'Copied'; setTimeout(() => { button.textContent = 'Copy'; }, 2000); } catch { prompt('Copy this link', text); }
  };
  let busy = false;
  const run = async (fn) => {
    if (busy) return;
    busy = true; error.textContent = '';
    form.setAttribute('aria-busy', 'true');
    try { await fn(); } catch (e) { error.textContent = e.message; } finally { busy = false; form.setAttribute('aria-busy', 'false'); }
  };
  form.onsubmit = (e) => {
    e.preventDefault();
    const f = form.elements;
    const body = {
      ...(f.expires.value ? { expires_in: f.expires.value } : {}), ...(f.views.value ? { max_views: Number(f.views.value) } : {}),
      ...(f.password.value ? { password: f.password.value } : {}), ...(f.pin.checked ? { version: Number(version) } : {}),
    };
    run(async () => {
      if (!Object.keys(body).length) throw new Error("Choose a limit: without one, use the page's own share link (Copy link).");
      const link = await api(`/api/artifacts/${S}/links`, { method: 'POST', body: JSON.stringify(body) });
      f.made.value = link.url; made.hidden = false;
      f.password.value = ''; f.views.value = '';
      f.made.select();
      await load();
    });
  };
  dialog.addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    if (b.dataset.copy != null) copy(form.elements.made.value, b);
    else if (b.dataset.copyUrl) copy(b.dataset.copyUrl, b);
    else if (b.dataset.revoke) run(async () => { await api(`/api/links/${Number(b.dataset.revoke)}`, { method: 'DELETE' }); made.hidden = true; await load(); });
    else if (b.dataset.cancel != null) dialog.close();
  });
  dialog.addEventListener('close', () => dialog.remove());
  document.body.append(dialog);
  dialog.showModal();
  await load();
}
