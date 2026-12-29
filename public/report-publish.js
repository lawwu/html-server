// The sole write path for datasets. It lives in trusted site UI, outside the
// exported report. An original File is never a request body.
import { singleAction } from './async-state.js';
import { openingAddress } from './page-address.js';
import { browserSignIn } from './signin.js';
import { reportFile, findingClaim } from './report-file.js';
import { icon } from './report-view.js';

const encodePath = (name) => name.split('/').map(encodeURIComponent).join('/');
const size = (bytes) => (bytes / 1024 / 1024).toFixed(1) + ' MiB';

function download(body, name) {
  const link = document.createElement('a');
  link.href = URL.createObjectURL(body);
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 30000);
}

// Show the very same document that would be sent to the server. As with
// gallery previews it gets scripts, but no access to the site's origin.
async function preview(root, body, includeRows) {
  const dialog = document.createElement('dialog');
  dialog.className = 'report-preview';
  dialog.setAttribute('aria-label', 'Report preview');
  dialog.innerHTML = `<div class="workbar"><button>${icon('prev')}Back to publishing</button>
    <strong>Report preview</strong><span class="muted"></span></div>
    <iframe title="Report preview" sandbox="allow-scripts" referrerpolicy="no-referrer"></iframe>`;
  dialog.querySelector('.muted').textContent = `${includeRows ? 'Rows included' : 'Summary only'} · ${Math.ceil(body.size / 1024).toLocaleString('en-US')} KB`;
  dialog.querySelector('iframe').srcdoc = await body.text();
  dialog.querySelector('button').onclick = () => dialog.close();
  dialog.onclose = () => dialog.remove();
  root.append(dialog);
  dialog.showModal();
}

export function openPublication(root, { run, finding, count, filename, folder, maxBytes, onUploaded }) {
  const auth = browserSignIn();
  const signedAs = auth.token;
  const popup = document.createElement('dialog');
  popup.className = 'popup publish-report';
  popup.setAttribute('aria-label', 'Publish report');
  popup.innerHTML = `<form method="dialog" autocomplete="off">
    <div class="dialog-title"><h2>Publish report</h2><button type="button" class="cancel icon" aria-label="Cancel">${icon('close')}</button></div>
    <div class="disclosure">
      <strong class="scope"></strong>
      <p>Includes column names, counts, text lengths, numeric and date statistics, distributions and correlations. Exact values such as the minimum and maximum can be sensitive.</p>
      <label class="checkbox"><input type="checkbox" name="raw">Include raw data</label>
      <small class="consequence"></small>
    </div>
    <div class="finding-option"><label class="checkbox"><input type="checkbox" name="evidence">Include finding as evidence</label>
      <small></small></div>
    <div class="destination"><label>Report name<input name="filename" required maxlength="100" spellcheck="false"></label>
      <label>Folder<input name="folder" placeholder="Top level" spellcheck="false"></label></div>
    <label>Version note<input name="note" placeholder="Optional"></label>
    <div><label class="checkbox"><input type="checkbox" name="private" checked>Private</label>
      <small class="audience"></small></div>
    <label class="signin">Sign-in token<input name="token" type="password" autocomplete="off" placeholder="Required to publish"></label>
    <label class="checkbox existing" hidden><input type="checkbox" name="confirm"><span></span></label>
    <p role="status" class="message"></p>
    <div class="actions"><button type="button" class="preview-file" aria-label="Preview report">Preview</button>
      <button type="button" class="link save">Download HTML</button><button type="submit" class="primary">Publish summary</button></div>
  </form>`;
  root.append(popup);
  const el = (selector) => popup.querySelector(selector);
  const form = el('form'), input = form.elements, submit = el('[type="submit"]');
  const signin = el('.signin'), message = el('.message'), existing = el('.existing');
  let prior = null;
  const claim = findingClaim(finding);
  el('.finding-option small').textContent = claim.title + ' · ' + claim.value + ' · ' + claim.sampleSize.toLocaleString('en-US') + ' observations';
  input.filename.value = filename;
  input.folder.value = folder;
  input.token.value = signedAs;
  signin.hidden = auth.signedIn;

  const writing = singleAction((busy) => {
    form.setAttribute('aria-busy', String(busy));
    for (const control of form.elements) control.disabled = busy;
  });
  function say(text, error = false) {
    message.textContent = text;
    message.classList.toggle('problem', error);
  }
  function explain() {
    const raw = input.raw.checked;
    const n = `${count.toLocaleString('en-US')} ${count === 1 ? 'row' : 'rows'}`;
    el('.scope').textContent = `${raw ? 'Report with rows' : 'Summary only'} · ${n} in the current selection`;
    el('.consequence').textContent = raw
      ? `Anyone with access can read, search and extract all ${n} from this version, including every column.`
      : 'Row data and text values stay out of the report. Readers can explore the summary without filtering rows.';
    el('.disclosure').classList.toggle('raw', raw);
    submit.textContent = raw ? 'Publish with rows' : 'Publish summary';
    el('.audience').textContent = input.private.checked
      ? 'The owner, invited collaborators and anyone with a valid share link can read this report.'
      : 'Public. Anyone who can browse this server can read this report.';
  }
  function forgetPrior() {
    prior = null;
    existing.hidden = true;
    input.confirm.checked = false;
  }
  form.oninput = (e) => {
    if (e.target !== input.confirm) { forgetPrior(); say(''); }
    explain();
  };

  async function save(action) {
    if (writing.pending || !popup.open) return;
    // Capture intent before any asynchronous work. The server enforces the
    // version precondition even if the destination changes during export.
    const name = input.filename.value.trim(), dir = input.folder.value.trim().replace(/^\/+|\/+$/g, '');
    const includeRows = input.raw.checked, token = input.token.value.trim(), note = input.note.value.trim();
    const visibility = input.private.checked ? 'private' : 'public';
    const slug = [dir, name].filter(Boolean).join('/');
    if (!/\.html?$/i.test(name) || name.includes('/') || slug.length > 500
      || !slug.split('/').every((part) => /^[\p{L}\p{N}][\p{L}\p{N}\p{M}._-]{0,99}$/u.test(part))) {
      return say('Give the report an .html name. Use letters, digits, dots, dashes or underscores in names and folders.', true);
    }
    if (action === 'publish' && !token && !auth.session) {
      signin.hidden = false;
      input.token.focus();
      return say('Sign in to publish, or download the HTML locally.', true);
    }
    const selected = input.evidence.checked ? finding : null;
    const confirmed = input.confirm.checked ? prior : null;
    await writing.run(async () => {
      try {
        say('Preparing report…');
        const body = await reportFile(name, await run('snapshot', { includeRows }), selected);
        if (action === 'preview') {
          await preview(root, body, includeRows);
          return say('');
        }
        if (action === 'download') {
          download(body, name);
          return say('HTML prepared locally. Nothing was published.');
        }
        if (body.size > maxBytes) return say(`The report is ${size(body.size)}. This server accepts ${size(maxBytes)}. Filter to fewer rows, publish a summary or download locally.`, true);
        if (signedAs !== auth.token) throw new Error('Sign-in changed. Reopen Publish report to continue.');
        // Let the server resolve existing permissions and folder defaults.
        // A new private report must never change an existing page's visibility.
        const q = new URLSearchParams();
        if (visibility === 'private') q.set('new_visibility', visibility);
        let plan = confirmed;
        if (!plan) {
          const check = await auth.request('/api/upload-plan' + (q.size ? '?' + q : ''), {
            token, method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ files: [{ kind: 'page', path: slug }] }),
          });
          const result = await check.json();
          if (!check.ok) throw Object.assign(new Error(result.error || check.statusText), { status: check.status });
          plan = result.results[0];
          if (plan.error) throw new Error(plan.error);
          if (!plan.check || plan.path !== slug) throw new Error('Could not verify the report destination.');
          if (plan.visibility !== visibility) {
            return say(plan.base ? `That report is ${plan.visibility}. Keep its visibility or choose a new name.`
              : `This folder defaults to ${plan.visibility} access. Keep the report private or choose a different folder.`, true);
          }
          if (plan.base) {
            prior = plan;
            existing.hidden = false;
            el('.existing span').textContent = `Add version ${plan.next_version} to ${slug} (${visibility}). Existing versions and share links will remain available.`
              + (visibility === 'private' ? ' Invited collaborators will see the new version.' : '');
            return say('Confirm the new version or choose another name.');
          }
        }
        q.set('base', plan.base);
        q.set('summary', '1');
        if (note) q.set('note', note);
        if (signedAs !== auth.token) throw new Error('Sign-in changed. Reopen Publish report to continue.');
        say('Publishing…');
        const r = await auth.request(`/api/artifacts/${encodePath(plan.path)}?${q}`, {
          method: 'PUT', body, token, headers: { 'X-Upload-Plan': plan.check },
        });
        const data = await r.json();
        if (!r.ok) throw Object.assign(new Error(data.error || r.statusText), { status: r.status });
        if (token && signedAs === auth.token) auth.save(token);
        const link = document.createElement('a');
        link.textContent = 'Open report';
        link.className = 'button primary';
        link.href = openingAddress(data, { session: auth.session });
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
        popup.innerHTML = '<h2>Report published</h2><p></p><div class="actions"><button>Done</button></div>';
        el('p').textContent = `${data.slug} · v${data.latest_version} · ${data.visibility} · ${includeRows ? 'Rows included' : 'Summary only'}`;
        el('.actions').append(link);
        el('button').onclick = () => popup.close();
        link.focus();
        onUploaded();
      } catch (e) {
        forgetPrior();
        if (e.status === 401) signin.hidden = false;
        say(e.status === 401 ? 'That token isn’t valid here. Paste your sign-in token and try again.' : e.message, true);
      }
    });
  }
  popup.oncancel = (e) => { if (writing.pending) e.preventDefault(); };
  popup.onclose = () => popup.remove();
  el('.cancel').onclick = () => { if (!writing.pending) popup.close(); };
  el('.preview-file').onclick = () => save('preview');
  el('.save').onclick = () => save('download');
  form.onsubmit = (e) => { e.preventDefault(); save('publish'); };
  explain();
  popup.showModal();
}
