// Upload from the browser: the home page's Upload button, or files dropped on it. The same
// requests as `html-server put` (PUT /api/artifacts/<name>) and, for images and PDFs, as
// `curl -T diagram.png …/api/assets/`, signed in with the token this site's other forms
// save. This module runs only in trusted site UI, never inside uploaded content.
import { browserSignIn, readingPath } from './signin.js';
import { latestRequest, singleAction } from './async-state.js';
import { DATA_ACCEPT, DATA_FILE } from './dataset.js';
const PAGE_RE = /\.(html?|md|markdown|ipynb)$/i; // config.js PAGE_EXT_RE
const ASSET_RE = /\.(png|jpe?g|gif|webp|avif|svg|pdf)$/i; // config.js ASSET_TYPES
const encodePath = (p) => p.split('/').map(encodeURIComponent).join('/');

/** A file name the server takes (config.js SLUG_RE): spaces become dashes, other characters go. */
export function cleanName(name) {
  const clean = name.trim().replace(/\s+/g, '-').replace(/[^\p{L}\p{N}\p{M}._-]/gu, '').replace(/^[^\p{L}\p{N}]+/u, '');
  if (!clean) return 'page.html';
  const ext = clean.match(/\.[\p{L}\p{N}]{1,10}$/u)?.[0] || ''; // a long name keeps its extension
  return clean.length <= 100 ? clean : clean.slice(0, 100 - ext.length) + ext;
}

const kindOf = (name) => (PAGE_RE.test(name) ? 'page' : ASSET_RE.test(name) ? 'asset' : null);
const size = (n) => (n < 1024 ? `${n} B` : n < 1024 * 1024 ? `${Math.round(n / 1024)} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`);

function sharing({ private: privatePage, team, teamOnly }) {
  const q = new URLSearchParams();
  if (privatePage) q.set('visibility', 'private');
  else {
    if (team) q.set('team', team === 'none' ? '' : team);
    if (teamOnly) q.set('visibility', 'team');
  }
  return q;
}

function audience(plan) {
  if (plan.visibility === 'private') return 'Private';
  if (plan.visibility === 'team') return `Team · ${plan.team || plan.teams.join(', ')}`;
  return plan.team ? `Public · edited by ${plan.team}` : 'Public';
}

function describe(plan) {
  const action = plan.kind === 'asset' ? (plan.replace ? 'Replace file' : 'New file')
    : plan.base ? `Update v${plan.base} → v${plan.next_version}` : 'New artifact';
  return `${plan.kind === 'asset' ? '/assets/' : ''}${plan.path} · ${action} · ${audience(plan)}`;
}

let current = null; // Drops join the queue only while the dialog is open.

/** The empty library and folder listings accept exactly the same uploads and drops. */
export function bindUpload(onUploaded, pageKind) {
  const button = document.getElementById('upload');
  if (!button) return;
  const { folder = '', maxBytes, maxFiles } = button.dataset;
  const reserved = new Set(button.dataset.reserved?.split(' '));
  const open = (files = [], analyze = false) => openUpload({ files, analyze, folder, pageKind, reserved, maxBytes: Number(maxBytes), maxFiles: Number(maxFiles), onUploaded });
  button.addEventListener('click', () => open());
  document.getElementById('analyze')?.addEventListener('click', () => open([], true));
  acceptDrops(open);
  return open;
}

/**
 * Open the upload dialog, with `files` (a FileList or File[]) already in it if given.
 * `folder` is where pages go unless changed; `onUploaded` runs after a batch that
 * published anything, with the dialog so callers can wait for it to close.
 */
export function openUpload({ files = [], analyze = false, folder = '', pageKind, reserved = new Set(), maxBytes, maxFiles, onUploaded = () => {} } = {}) {
  if (current?.dialog.open) return current.add(files);
  const explore = async (datasets) => {
    const { openAnalysis } = await import('./analysis.js');
    openAnalysis({ files: datasets, folder, maxBytes, onUploaded, cleanName });
  };
  // Pure dataset drops never start a server-side destination check.
  if (analyze || (files.length && [...files].every((f) => DATA_FILE.test(f.name)))) return explore([...files]);
  const auth = browserSignIn();
  const dialog = document.createElement('dialog');
  dialog.className = 'move-dialog upload-dialog';
  dialog.setAttribute('aria-labelledby', 'upload-title');
  dialog.innerHTML = `<form><div class="upload-fields"><h2 id="upload-title">Upload</h2>
    <div class="drop-zone">
      <p><svg class="glyph" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3v12m5-7l-5-5l-5 5m14 7v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/></svg> Drop files here</p>
      <div><button type="button" data-choose>Choose files</button><button type="button" data-choose-folder>Publish a folder</button></div>
      <p class="meta">Upload HTML, Markdown or a notebook. Choose Prompt or Skill for Markdown files. SKILL.md and PROMPT.md are recognized automatically. Upload the same name to add a version. Notes can embed images and PDFs by file name. CSV, JSON and Parquet files open in the local data explorer.</p>
    </div>
    <div class="upload-cli">
      <div>Or use the CLI <a href="/docs#command-line" target="_blank" rel="noopener">Setup guide <svg class="glyph" viewBox="0 0 24 24" aria-hidden="true"><path d="M6 18 18 6M6 6h12v12"/></svg></a></div>
      <div class="cli-command"><samp aria-hidden="true">$</samp><code id="upload-command"></code>
        <button type="button" class="copy-source" data-copy-text="upload-command" aria-label="Copy CLI command" aria-describedby="upload-command"><span aria-live="polite">Copy</span></button>
      </div>
    </div>
    <input type="file" multiple hidden accept=".html,.htm,.md,.markdown,.ipynb,.png,.jpg,.jpeg,.gif,.webp,.avif,.svg,.pdf,${DATA_ACCEPT}">
    <input type="file" webkitdirectory multiple hidden aria-label="Static site folder">
    <ul class="upload-list" aria-label="Files to upload" aria-live="polite"></ul>
    <p class="meta" data-asset-warning hidden>Files show their current audience. Pages that embed them can give more people access.</p>
    <div class="upload-settings">
    <label>Folder for artifacts <input name="folder" list="upload-folders" placeholder="Top level" autocomplete="off"></label>
    <datalist id="upload-folders"></datalist>
    <label>Version note <input name="note" placeholder="What changed? (optional)" autocomplete="off"></label>
    </div>
    <label class="upload-private"><input type="checkbox" name="private"><span><strong>Private</strong> · The owner, invited collaborators and people with a valid share link can read it.</span></label>
    <div class="upload-team" hidden><label>Team <select name="team"><option value="">Use page or folder default</option></select></label>
      <label><input type="checkbox" name="teamOnly" disabled> Only the team and admins can read it. Its members can add versions either way.</label></div>
    <label class="move-signin">Sign-in token <input name="token" type="password" autocomplete="off"></label>
    </div><div class="upload-actions"><p class="upload-status" role="status"></p>
    <button type="button" data-retry hidden>Check destinations again</button>
    <div class="move-buttons"><button type="button" data-cancel>Close</button><button type="submit">Upload</button></div></div>
    </form>`;
  const form = dialog.querySelector('form');
  const list = dialog.querySelector('.upload-list');
  const cli = dialog.querySelector('.upload-cli');
  const picker = dialog.querySelector('input[type="file"]');
  const submit = form.querySelector('[type="submit"]');
  const status = dialog.querySelector('.upload-status');
  const signin = dialog.querySelector('.move-signin');
  const tokenInput = form.elements.token;
  const retry = dialog.querySelector('[data-retry]');
  const planning = latestRequest();
  let planTimer, planned;
  const rows = []; // queued -> uploading -> done | failed; failed -> uploading; unsupported -> skip

  // The teams the person is in: a page given to one is its members' to edit.
  const teamBox = dialog.querySelector('.upload-team');
  let teamsFor = null;
  const foldersRead = latestRequest();
  async function loadFolders() {
    const request = foldersRead.start();
    try {
      const r = await auth.request('/api/folders', { token: tokenInput.value, signal: request.signal });
      const names = r.ok ? await r.json() : [];
      if (request.current) dialog.querySelector('datalist').replaceChildren(...names.map((value) => new Option(value, value)));
    } catch { /* typing a new folder still works */ }
    finally { request.finish(); }
  }
  const teamsRead = latestRequest(); // a lookup for a token since replaced never fills the choices
  async function loadTeams() {
    const token = tokenInput.value.trim(), who = auth.session ? 'session' : token || null;
    if (who === teamsFor) return;
    teamsFor = who;
    const request = teamsRead.start();
    let teams = [];
    try {
      if (who) { const r = await auth.request('/api/teams', { token, signal: request.signal }); if (r.ok) teams = (await r.json()).filter((t) => t.role); }
    } catch { /* no teams offered */ }
    if (!request.current) return;
    request.finish();
    const select = form.elements.team, chosen = select.value;
    select.replaceChildren(new Option('Use page or folder default', ''), new Option('No team', 'none'), ...teams.map((t) => new Option(t.name, t.name)));
    select.value = chosen === 'none' || teams.some((t) => t.name === chosen) ? chosen : '';
    teamBox.dataset.teams = teams.length;
    sync();
    if (!writing.pending && chosen !== select.value) refresh();
  }
  const access = () => {
    const team = form.elements.team.value, alone = form.elements.private.checked;
    form.elements.team.disabled = alone || writing.pending;
    form.elements.teamOnly.disabled = alone || team === 'none' || writing.pending;
    if (alone || team === 'none') form.elements.teamOnly.checked = false;
  };
  form.elements.team.onchange = form.elements.private.onchange = form.elements.teamOnly.onchange = () => { access(); refresh(); };
  form.elements.folder.oninput = () => refresh(100);

  form.elements.folder.value = folder;
  let signedAs = auth.token, switched = false;
  tokenInput.value = signedAs;
  signin.hidden = auth.signedIn;
  function resetChoices() {
    teamsRead.cancel();
    foldersRead.cancel();
    dialog.querySelector('datalist').replaceChildren();
    teamsFor = null;
    teamBox.dataset.teams = '0';
    form.elements.team.value = '';
    form.elements.teamOnly.checked = false;
  }
  tokenInput.addEventListener('input', () => { resetChoices(); refresh(180); });
  tokenInput.addEventListener('change', () => { loadTeams(); loadFolders(); });

  const say = (text, isError = false) => { status.textContent = text; status.classList.toggle('err', isError); };
  const pending = () => rows.filter((r) => r.state === 'queued' || r.state === 'failed');
  // This is an alternative to choosing files, not a command to repeat a queued
  // browser upload. Only interpolate shell-safe folder segments (config.js SLUG_RE).
  function showCommand() {
    cli.hidden = rows.length > 0;
    if (cli.hidden) return;
    const { folder } = options();
    const parts = folder.split('/');
    const valid = !folder || (folder.length + '/index.html'.length <= 500 && !reserved.has(parts[0].toLowerCase())
      && parts.every((part) => /^[\p{L}\p{N}][\p{L}\p{N}\p{M}._-]{0,99}$/u.test(part)));
    cli.querySelector('button').hidden = !valid;
    cli.querySelector('samp').hidden = !valid;
    cli.querySelector('code').textContent = valid
      ? 'html-server put index.html' + (folder ? ' --folder ' + folder : '')
      : 'Check the folder name to copy a command.';
  }
  const sync = () => {
    const busy = writing.pending;
    form.setAttribute('aria-busy', String(busy));
    form.querySelectorAll('input, button, .upload-kind').forEach((el) => { el.disabled = busy; });
    const n = pending().length;
    submit.disabled = busy || planning.pending || !n || (!!(tokenInput.value.trim() || auth.session) && pending().some((r) => !r.plan));
    submit.textContent = busy ? 'Uploading…' : n > 1 ? `Upload ${n} files` : 'Upload';
    const pages = rows.some((r) => r.kind === 'page' || r.kind === 'bundle');
    dialog.querySelector('.upload-private').hidden = !pages;
    dialog.querySelector('[data-asset-warning]').hidden = !rows.some((r) => r.kind === 'asset');
    teamBox.hidden = !pages || !Number(teamBox.dataset.teams);
    access();
    showCommand();
  };
  const writing = singleAction(sync);
  const accountChanged = () => switched || signedAs !== auth.token;
  function changeAccount() {
    if (!accountChanged()) return;
    // A request already sent may commit. Stop before sending the next file.
    for (const row of rows) if (row.state === 'done') row.out.textContent = 'Uploaded under the previous account.';
    if (writing.pending) { switched = true; return; }
    switched = false;
    signedAs = tokenInput.value = auth.token;
    signin.hidden = auth.signedIn;
    resetChoices();
    loadTeams();
    loadFolders();
    refresh();
    say('Sign-in changed. Check the remaining files and sharing before uploading.', true);
  }
  const unsubscribe = auth.subscribe(changeAccount);

  // Refresh immediately on a new file or sharing choice. Invalidate immediately
  // while typing too, but wait for a pause before asking about each name.
  function options() {
    return { token: tokenInput.value.trim(), folder: form.elements.folder.value.trim().replace(/^\/+|\/+$/g, ''),
      private: form.elements.private.checked, team: form.elements.team.value, teamOnly: form.elements.teamOnly.checked };
  }
  const target = (row, folder) => ({
    kind: row.kind,
    path: (row.kind !== 'asset' && folder ? folder + '/' : '') + row.name.value.trim(),
  });

  function refresh(delay = 0, changed = false) {
    clearTimeout(planTimer);
    planning.cancel();
    if (writing.pending) return;
    planned = null;
    const batch = pending(), opts = options(), signed = auth.session || opts.token;
    if (!changed) say('');
    retry.hidden = true;
    for (const row of batch) {
      row.plan = null;
      row.out.textContent = '';
      row.preview.textContent = signed ? 'Checking destination…' : 'Sign in to check destination and sharing.';
    }
    if (!batch.length || !signed) return sync();
    const request = planning.start();
    sync();
    planTimer = setTimeout(async () => {
      try {
        const files = batch.map((row) => target(row, opts.folder));
        const q = sharing(opts);
        const results = [];
        for (let i = 0; i < files.length; i += 100) {
          const r = await auth.request('/api/upload-plan' + (q.size ? '?' + q : ''), {
            token: opts.token, method: 'POST', headers: { 'Content-Type': 'application/json' },
            signal: request.signal, body: JSON.stringify({ files: files.slice(i, i + 100) }),
          });
          const data = await r.json().catch(() => ({}));
          if (!request.current) return;
          if (r.status === 401) signin.hidden = false;
          if (!r.ok) throw new Error(data.error || r.statusText);
          results.push(...data.results);
        }
        const paths = new Set(), duplicates = new Set();
        const key = (plan) => (plan.kind === 'asset' ? 'asset:' : 'page:') + plan.path;
        for (const plan of results) {
          if (plan.error) continue;
          if (paths.has(key(plan))) duplicates.add(key(plan));
          paths.add(key(plan));
        }
        results.forEach((plan, i) => {
          const row = batch[i];
          const error = plan.error || (duplicates.has(key(plan)) && 'Two files have this destination. Rename or remove one.');
          row.preview.textContent = error ? '' : describe(plan);
          if (error || (changed && row.changed)) {
            row.out.className = 'upload-out err';
            row.out.textContent = error || 'Destination changed. Review the new version and sharing before uploading again.';
          }
          row.plan = error ? null : plan;
          row.changed = false;
        });
        planned = opts;
        if (changed) list.querySelector('.upload-out.err:not(:empty)')?.scrollIntoView({ block: 'nearest' });
      } catch (e) {
        if (!request.current) return;
        for (const row of batch) row.preview.textContent = '';
        say('Could not check destinations. ' + e.message, true);
        retry.hidden = false;
      } finally { if (request.current) { request.finish(); sync(); } }
    }, delay);
  }
  retry.onclick = () => refresh();

  function add(files) {
    const datasets = [];
    for (const file of files) {
      if (!file.members && DATA_FILE.test(file.name)) { datasets.push(file); continue; }
      const kind = file.members ? 'bundle' : kindOf(file.name);
      const li = document.createElement('li');
      const row = { file, kind, li, state: kind ? 'queued' : 'skip' };
      const what = document.createElement('span');
      what.className = 'meta';
      what.textContent = kind === 'bundle' ? `static site · ${file.members.length} files · ${size(file.size)}` : kind ? `${kind === 'page' ? 'artifact' : 'image or PDF'} · ${size(file.size)}` : `${file.name}: unsupported file type`;
      if (kind) {
        row.name = Object.assign(document.createElement('input'), { value: cleanName(file.name), autocomplete: 'off', spellcheck: false });
        row.name.setAttribute('aria-label', `Name for ${file.name}`);
        if (kind === 'page' && /\.(md|markdown)$/i.test(file.name)) {
          row.type = document.createElement('select');
          row.type.className = 'upload-kind';
          row.type.setAttribute('aria-label', `Page type for ${file.name}`);
          for (const [value, label] of [['', 'Automatic'], ['markdown', 'Note'], ['document', 'Document'], ['prompt', 'Prompt'], ['skill', 'Skill']]) {
            row.type.add(new Option(label, value, false, pageKind === value));
          }
          what.replaceChildren(row.type);
        }
        row.name.oninput = () => refresh(100);
        row.preview = Object.assign(document.createElement('span'), { className: 'upload-plan' });
        const remove = Object.assign(document.createElement('button'), { type: 'button', textContent: '×', className: 'ghost' });
        remove.setAttribute('aria-label', `Remove ${file.name}`);
        remove.onclick = () => { if (!writing.pending) { rows.splice(rows.indexOf(row), 1); li.remove(); refresh(); } };
        row.remove = remove;
        li.append(row.name, what, remove, row.preview);
      } else {
        li.className = 'skip';
        li.append(what);
      }
      row.out = Object.assign(document.createElement('span'), { className: 'upload-out' });
      li.append(row.out);
      rows.push(row);
      list.append(li);
    }
    if (writing.pending) sync();
    else refresh();
    if (datasets.length) {
      if (!rows.length) dialog.close();
      explore(datasets);
    }
  }

  async function send({ row, plan }, options) {
    const { token, note } = options;
    let path, body = row.file;
    if (row.kind !== 'asset') {
      const q = sharing(options);
      if (row.type?.value) q.set('kind', row.type.value);
      q.set('summary', '1');
      if (note) q.set('note', note);
      if (row.kind === 'bundle') {
        const files = [];
        for (const file of row.file.members) {
          const base64 = await new Promise((resolve, reject) => {
            const reader = new FileReader();
            reader.onload = () => resolve(reader.result.split(',')[1]);
            reader.onerror = () => reject(reader.error);
            reader.readAsDataURL(file);
          });
          files.push({ path: file.webkitRelativePath.split('/').slice(1).join('/'), base64 });
        }
        body = JSON.stringify({ files });
      }
      path = `/api/${row.kind === 'bundle' ? 'bundles' : 'artifacts'}/${encodePath(plan.path)}?${q}`;
    } else {
      path = `/api/assets/${encodeURIComponent(plan.path)}`;
    }
    if (accountChanged()) throw new Error('Sign-in changed.');
    const r = await auth.request(path, { method: 'PUT', body, token, headers: { 'X-Upload-Plan': plan.check } });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) throw Object.assign(new Error(data.error || `${r.status} ${r.statusText}`), { status: r.status });
    return data;
  }

  function done(row, data) {
    row.state = 'done';
    row.name.readOnly = true;
    if (row.type) row.type.replaceWith(row.type.selectedOptions[0].textContent);
    row.remove.remove();
    row.preview.remove();
    const link = Object.assign(document.createElement('a'), { textContent: 'open', target: '_blank', rel: 'noopener' });
    row.out.className = 'upload-out ok';
    if (row.kind !== 'asset') {
      const version = `?v=${data.latest_version}`;
      link.href = readingPath(data, auth.session) + version;
      link.textContent = 'Open';
      link.setAttribute('aria-label', `Open ${data.slug}`);
      const review = Object.assign(document.createElement('a'), { textContent: 'Review', target: '_blank', rel: 'noopener',
        href: `/review/${encodePath(data.slug)}${version}` });
      row.out.replaceChildren(`${data.slug} · v${data.latest_version} · ${audience(data)} · `, link, ' · ', review);
    } else {
      link.href = data.url;
      link.setAttribute('aria-label', `Open ${data.name}`);
      row.out.replaceChildren(`${data.name} uploaded · `, link);
    }
  }

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (writing.pending || !pending().length) return;
    if (accountChanged()) return changeAccount();
    const token = tokenInput.value.trim();
    if (!token && !auth.session) {
      signin.hidden = false;
      say('Paste your sign-in token first.', true);
      tokenInput.focus();
      signin.scrollIntoView({ block: 'nearest' });
      return;
    }
    if (planning.pending) return;
    const opts = options();
    if (!planned || Object.keys(opts).some((k) => opts[k] !== planned[k])) return refresh();
    if (pending().some((row) => !row.plan)) return;
    // Check files before publishing the pages that may grant access to them.
    // Newly dropped files join the next batch.
    const batch = pending().map((row) => ({ row, plan: row.plan }))
      .sort((a, b) => Number(b.plan.kind === 'asset') - Number(a.plan.kind === 'asset'));
    opts.note = form.elements.note.value.trim();
    let ok = 0, failed = 0, needsSignIn = false;
    await writing.run(async () => {
      say('Uploading…');
      for (const entry of batch) {
        if (accountChanged()) break;
        const { row } = entry;
        row.state = 'uploading';
        row.out.className = 'upload-out';
        row.out.textContent = 'uploading…';
        try {
          done(row, await send(entry, opts));
          ok++;
          if (token && !accountChanged() && signedAs !== token) { signedAs = token; auth.save(token); }
        } catch (err) {
          failed++;
          row.state = 'failed';
          row.changed = [403, 404, 409].includes(err.status);
          row.out.className = 'upload-out err';
          row.out.textContent = err.message;
          if (err.status === 401) {
            needsSignIn = true;
            break;
          }
        }
      }
    });
    if (accountChanged()) {
      changeAccount();
      if (ok) onUploaded(dialog);
      return;
    }
    if (needsSignIn) signin.hidden = false;
    else if (ok) signin.hidden = true;
    say(needsSignIn ? `Uploaded ${ok}. That token isn’t valid here. Paste yours and upload again.`
      : pending().some((row) => row.changed) ? `Uploaded ${ok}. Review changed destinations before uploading again.`
        : failed ? `Uploaded ${ok} of ${ok + failed}. Fix what's marked and upload again.` : `Uploaded ${ok}.`, !!failed);
    if (pending().some((row) => !row.plan || row.changed)) refresh(0, true);
    if (ok) onUploaded(dialog); // also refresh after a partial batch stopped by authentication
    (needsSignIn ? tokenInput : pending().length ? submit : dialog.querySelector('[data-cancel]')).focus();
  });

  dialog.querySelector('[data-choose]').onclick = () => picker.click();
  const directory = dialog.querySelector('[webkitdirectory]');
  dialog.querySelector('[data-choose-folder]').onclick = () => directory.click();
  directory.onchange = () => {
    const members = Array.from(directory.files).filter((f) => f.webkitRelativePath.split('/').slice(1).every((part) => !part.startsWith('.') && part !== 'node_modules'));
    directory.value = '';
    const bytes = members.reduce((total, f) => total + f.size, 0);
    if (members.length > maxFiles || 4 * Math.ceil(bytes / 3) > maxBytes) return say('This folder exceeds the server’s file count or upload size limit.', true);
    if (!members.some((f) => f.webkitRelativePath.split('/').slice(1).join('/') === 'index.html')) return say('Choose a folder with index.html at its root.', true);
    add([{ name: members[0].webkitRelativePath.split('/')[0] + '.html', members, size: bytes }]);
  };
  picker.onchange = () => { add(picker.files); picker.value = ''; };
  dialog.querySelector('[data-cancel]').onclick = () => { if (!writing.pending) dialog.close(); };
  dialog.addEventListener('cancel', (e) => { if (writing.pending) e.preventDefault(); });
  dialog.addEventListener('close', () => {
    // close() changes .open immediately, but its event can follow a new drop.
    if (current?.dialog === dialog) current = null;
    clearTimeout(planTimer);
    planning.cancel(); teamsRead.cancel(); foldersRead.cancel();
    unsubscribe(); dialog.remove();
  });
  current = { dialog, add };
  document.body.append(dialog);
  dialog.showModal();
  loadTeams();
  loadFolders();
  add(files);
  if (!rows.length) dialog.querySelector('[data-choose]').focus();
}

/**
 * Files dragged anywhere onto the page open the dialog with them. Card previews don't
 * take pointer events, so a drop over one lands here too. Folders are refused: `sync`
 * is the way to bring one over.
 */
export function acceptDrops(open) {
  const hasFiles = (e) => [...(e.dataTransfer?.types || [])].includes('Files');
  let depth = 0;
  const off = () => { depth = 0; document.body.classList.remove('dropping'); };
  document.addEventListener('dragenter', (e) => { if (hasFiles(e) && !depth++) document.body.classList.add('dropping'); });
  document.addEventListener('dragleave', (e) => { if (hasFiles(e) && --depth <= 0) off(); });
  document.addEventListener('dragover', (e) => { if (hasFiles(e)) { e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; } });
  document.addEventListener('drop', (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    off();
    // A dropped folder arrives as a "file" that can't be read; its entry says what it is.
    const items = [...(e.dataTransfer.items || [])].filter((i) => i.kind === 'file');
    const isDir = (i) => !!i.webkitGetAsEntry?.()?.isDirectory;
    const folders = items.filter(isDir).length;
    open(items.length ? items.filter((i) => !isDir(i)).map((i) => i.getAsFile()).filter(Boolean) : [...e.dataTransfer.files]);
    if (folders) {
      const status = document.querySelector('.upload-dialog[open] .upload-status');
      if (status) {
        status.textContent = `${folders === 1 ? 'A folder was' : `${folders} folders were`} left out: upload its files, or bring a whole folder over with html-server sync.`;
        status.classList.add('err');
      }
    }
  });
}
