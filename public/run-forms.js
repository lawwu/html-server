import { latestRequest, singleAction } from './async-state.js';
import { artifact, auth, formatSize, json, pageAddress } from './run-api.js';

// Only fixed form markup goes through innerHTML. Fill page and file data via
// textContent and value. Keep failed submissions in place to retry.
export function openForm(title, fields, label, submit) {
  const dialog = document.createElement('dialog');
  dialog.className = 'run-dialog';
  dialog.setAttribute('aria-labelledby', 'run-form-title');
  dialog.innerHTML = `<form><fieldset>
    <div class="run-row"><h2 id="run-form-title"></h2><button type="button" aria-label="Close" data-cancel>×</button></div>
    ${fields}
    <label data-signin>Sign-in token<input type="password" name="token" autocomplete="off"></label>
    <p role="alert" class="run-error"></p>
    <div class="run-actions"><button type="button" data-cancel>Cancel</button>
    <button class="run-primary" type="submit"></button></div>
  </fieldset></form>`;
  const form = dialog.querySelector('form'), fieldsByName = form.elements;
  const error = dialog.querySelector('[role=alert]'), button = dialog.querySelector('[type=submit]');
  dialog.querySelector('h2').textContent = title;
  button.textContent = label;
  const signin = dialog.querySelector('[data-signin]');
  signin.hidden = auth.signedIn;
  const writing = singleAction((busy) => {
    form.querySelector('fieldset').disabled = busy;
    form.setAttribute('aria-busy', String(busy));
    button.textContent = busy ? 'Saving…' : label;
  });
  dialog.querySelectorAll('[data-cancel]').forEach((b) => { b.onclick = () => dialog.close(); });
  dialog.oncancel = (e) => { if (writing.pending) e.preventDefault(); };
  dialog.onclose = () => dialog.remove();
  form.onsubmit = (event) => {
    event.preventDefault();
    writing.run(async () => {
      error.textContent = '';
      try {
        const token = signin.hidden ? auth.token : fieldsByName.token.value.trim();
        if (!token && !auth.signedIn) throw new Error('Sign in with a token first.');
        const next = await submit(fieldsByName, token);
        if (token && !signin.hidden) auth.save(token);
        dialog.close();
        location.assign(next);
      } catch (err) {
        error.textContent = err.message;
        if (err.status === 401 && !auth.session) signin.hidden = false;
        error.scrollIntoView({ block: 'nearest' });
      }
    });
  };
  document.body.append(dialog);
  dialog.showModal();
  return form;
}

export function editSource({ kind, folder, maxBytes, page, version, source = '' }) {
  const skill = kind === 'skill', label = skill ? 'SKILL.md' : 'Prompt text';
  const next = (page?.latest_version ?? 0) + 1;
  const form = openForm(page ? `New version of ${page.title}` : `New ${kind}`, `
    ${page ? '<p class="run-hint" data-base></p>' : `<label>Page path<input name="path" placeholder="${skill ? 'reports/SKILL.md' : 'launch.prompt.md'}" maxlength="500" autocomplete="off" required autofocus></label>`}
    <label>Title<input name="title" placeholder="Optional, defaults to the source title" maxlength="240"></label>
    <label>${label}<textarea name="source" required spellcheck="false" rows="11" ${page ? 'autofocus' : ''}></textarea></label>
    <label>Version note<input name="note" placeholder="What changed?" maxlength="500"></label>
    ${page ? '' : '<label class="run-check"><input type="checkbox" name="private" checked>Private</label><p class="run-hint">Only you, invited people and anyone with a share link can read a private page. A share link opens the source without runs.</p>'}`,
  page ? `Publish v${next}` : `Create ${kind}`, async (f, token) => {
    let path = page?.slug || f.path.value.trim();
    if (!path) throw new Error('Give this page a path.');
    if (!/\.m(?:arkdown|d)$/i.test(path)) path += '.md';
    if (path.split('/').some((p) => !p || p === '.' || p === '..')) throw new Error('Use a relative page path without empty, . or .. segments.');
    const body = f.source.value;
    if (!body.trim()) throw new Error('Add source text first.');
    if (new Blob([body]).size > maxBytes) throw new Error(`Keep the source under ${formatSize(maxBytes)}.`);
    const params = new URLSearchParams({ kind, base: next - 1, note: f.note.value.trim(), title: f.title.value.trim() });
    if (!page) params.set('visibility', f.private.checked ? 'private' : 'public');
    const result = await json(`${artifact(path)}?${params}`, { token, method: 'PUT', body });
    return `${pageAddress(result)}?v=${result.latest_version}`;
  });
  if (page) {
    form.querySelector('[data-base]').textContent = `Starting from v${version}. Publishing creates v${next} and keeps all previous versions and runs.`;
    form.elements.title.value = page.title;
  } else form.elements.path.value = folder ? folder + '/' : '';
  form.elements.source.value = source;
  if (skill && !page) form.elements.source.placeholder = '---\nname: experiment-readout\ndescription: Review experiment results and recommend a rollout.\n---\n\nWrite the steps here.';
}

const accessFields = `<div class="run-sharing">
  <label class="run-check"><input type="checkbox" name="shared">Share with page readers</label>
  <p class="run-hint">Private by default. Sharing lets anyone who can read all linked pages see the run and outputs. This includes guests when those pages are public.</p>
  <label class="run-check" data-trace-access hidden><input type="checkbox" name="shareTrace">Share trace</label>
</div>`;

function setUpAccess(form, hasTrace, run) {
  const f = form.elements;
  const audience = document.createElement('span');
  audience.className = 'run-audience';
  form.querySelector('.run-actions').prepend(audience);
  f.shared.checked = run?.visibility === 'shared';
  f.shareTrace.checked = !!run?.trace?.shared;
  const update = () => {
    const show = hasTrace() && f.shared.checked;
    form.querySelector('[data-trace-access]').hidden = !show;
    if (!show) f.shareTrace.checked = false;
    audience.textContent = !f.shared.checked ? 'Private' : f.shareTrace.checked ? 'Shared with trace' : 'Shared';
  };
  update();
  form.addEventListener('input', update);
  form.addEventListener('change', update);
}

const access = (f) => ({ visibility: f.shared.checked ? 'shared' : 'private', share_trace: f.shared.checked && f.shareTrace.checked });

export function shareRun(run) {
  const form = openForm('Run sharing', accessFields, 'Save changes', async (f) => {
    await json(`/api/runs/${run.id}/visibility`, { method: 'POST', body: JSON.stringify(access(f)) });
    return location.href;
  });
  setUpAccess(form, () => !!run.trace, run);
}

export function removeRun(run, after) {
  openForm('Delete this run?', '<p>This permanently removes the uploaded outputs and trace. All page versions stay in place.</p>',
    'Delete permanently', async () => {
      await json(`/api/runs/${run.id}`, { method: 'DELETE' });
      return after;
    });
}

function linkedPages(form, other) {
  const details = form.querySelector('[data-links]');
  const hint = details.querySelector('p'), instructions = hint.textContent;
  const links = {}, choices = latestRequest();
  let loaded = false;
  const token = () => form.elements.token.value.trim() || undefined;
  for (const type of [other, 'output_page']) {
    const label = type === 'output_page' ? 'Output' : type === 'prompt' ? 'Prompt' : 'Skill';
    const row = document.createElement('div');
    row.className = 'run-pair run-pins';
    row.innerHTML = `<label>${label} page<select><option value="">None</option></select></label>
      <label>${label} version<select disabled><option value="">—</option></select></label>`;
    const [page, version] = row.querySelectorAll('select');
    details.append(row);
    const versions = latestRequest();
    links[type] = { page, version, versions };
    page.onchange = async () => {
      versions.cancel();
      version.disabled = true;
      version.replaceChildren(new Option(page.value ? 'Loading…' : '—', ''));
      if (!page.value) return;
      const read = versions.start();
      try {
        const result = await json(artifact(page.value), { token: token(), signal: read.signal });
        if (!read.current) return;
        version.replaceChildren(...result.versions.toReversed().map((v) => {
          const option = new Option(`v${v.n}`, v.n);
          option.dataset.sha256 = v.sha256;
          return option;
        }));
        version.disabled = false;
        hint.textContent = instructions;
      } catch (err) {
        if (read.current) {
          version.replaceChildren(new Option('—', ''));
          hint.textContent = `${err.message}. Choose the page again.`;
        }
      } finally { read.finish(); }
    };
  }
  function clear() {
    choices.cancel();
    loaded = false;
    for (const { page, version, versions } of Object.values(links)) {
      versions.cancel();
      page.replaceChildren(new Option('None', ''));
      version.replaceChildren(new Option('—', ''));
      version.disabled = true;
    }
  }
  form.elements.token.addEventListener('input', clear);
  form.closest('dialog').addEventListener('close', clear);
  // Only request page names once the contributor chooses to link another page.
  details.ontoggle = async () => {
    if (!details.open || loaded || choices.pending) return;
    const read = choices.start(), options = { token: token(), signal: read.signal };
    hint.textContent = 'Loading available pages…';
    try {
      const me = await json('/api/me', options);
      for (const [type, { page }] of Object.entries(links)) {
        const filter = type === 'output_page' ? 'owner=' + encodeURIComponent(me.name) : 'kind=' + type;
        for (let offset = 0; read.current; offset += 500) {
          const list = await json(`/api/artifacts?${filter}&limit=500&offset=${offset}`, options);
          if (!read.current) return;
          for (const item of list) {
            if (type === 'output_page' ? ['prompt', 'skill'].includes(item.kind) : item.role === 'viewer') continue;
            page.add(new Option(item.slug, item.slug));
          }
          if (list.length < 500) break;
        }
      }
      if (!read.current) return;
      loaded = true;
      hint.textContent = instructions;
    } catch (err) {
      if (!read.current) return;
      clear();
      hint.textContent = err.status === 401 ? 'Enter a valid sign-in token, then reopen this section.' : err.message;
    } finally { read.finish(); }
  };
  return () => {
    const pins = {};
    for (const [key, { page, version }] of Object.entries(links)) {
      if (!page.value) continue;
      if (!version.value) throw new Error(`Choose the version of ${page.value} used for this run.`);
      pins[key] = { name: page.value, version: Number(version.value), sha256: version.selectedOptions[0].dataset.sha256 };
    }
    return pins;
  };
}

function encodeFile(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve({ name: file.name, base64: reader.result.split(',')[1] });
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });
}

export function addRun({ page, version, maxBytes }) {
  const other = page.kind === 'skill' ? 'prompt' : 'skill';
  const form = openForm(`Add run to v${version}`, `
    <p class="run-hint" data-target></p>
    <label>Run title<input name="title" placeholder="Optional, defaults to the first file name" maxlength="240" autofocus></label>
    <div class="run-pair"><label>Agent<input name="agent" placeholder="e.g. Codex" maxlength="100"></label>
      <label>Model<input name="model" placeholder="Optional" maxlength="100"></label></div>
    <label>Output files<input type="file" name="outputs" multiple></label>
    <details><summary>Paste output text</summary><label>Output text<textarea name="outputText" rows="4"></textarea></label></details>
    <label>Trace file<input type="file" name="trace" accept=".json,.jsonl,.ndjson,.txt,.log,text/plain,application/json"></label>
    <details><summary>Paste a trace</summary><label>Trace text<textarea name="traceText" rows="4" spellcheck="false"></textarea></label></details>
    <p class="run-hint">Remove secrets and personal data before uploading. Traces stay private unless you share them separately.</p>
    <details data-links><summary>Link pages</summary><p class="run-hint">Pin a ${other} or one of your own output pages to an exact version.</p></details>
    <label>Note<textarea name="note" rows="2" placeholder="What did you try? What worked?" maxlength="4000"></textarea></label>
    ${accessFields}`, 'Save run', async (f, token) => {
    const files = [...f.outputs.files], traceFile = f.trace.files[0];
    if (traceFile && f.traceText.value.trim()) throw new Error('Choose a trace file or paste a trace, one at a time.');
    if (files.reduce((n, file) => n + file.size, traceFile?.size || 0) > maxBytes) throw new Error(`Files exceed ${formatSize(maxBytes)}.`);
    const sha256 = page.versions.find((v) => v.n === version).sha256;
    const data = { version, sha256, title: f.title.value, agent: f.agent.value, model: f.model.value, note: f.note.value, ...links(), ...access(f) };
    data.outputs = await Promise.all(files.map(encodeFile));
    if (f.outputText.value.trim()) data.outputs.push({ name: 'output.txt', content: f.outputText.value });
    if (traceFile) data.trace = await encodeFile(traceFile);
    else if (f.traceText.value.trim()) data.trace = { name: 'trace.txt', content: f.traceText.value };
    if (!data.outputs.length && !data.output_page && !data.trace) throw new Error('Add an output or a trace first.');
    const body = JSON.stringify(data);
    if (new Blob([body]).size > maxBytes) throw new Error(`Encoded upload exceeds ${formatSize(maxBytes)}. Reduce the file sizes or link a published output page.`);
    const run = await json(artifact(page.slug) + '/runs', { method: 'POST', token, body });
    return `${pageAddress(page)}?v=${version}&run=${run.id}`;
  });
  form.querySelector('[data-target]').textContent = `${page.slug} · v${version}`;
  const links = linkedPages(form, other);
  setUpAccess(form, () => form.elements.trace.files.length || form.elements.traceText.value.trim());
}
