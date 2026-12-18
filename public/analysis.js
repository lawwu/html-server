// Trusted site controls. The report itself has no knowledge of sign-in or the
// publishing API. The same renderer runs inside a sandbox after publication.
import { DATA_ACCEPT, DATA_FILE } from './dataset.js';
import { mountReport, icon, jointPlot } from './report-view.js';
import { openPublication } from './report-publish.js';

function localSession() {
  const worker = new Worker(new URL('./analysis-worker.js', import.meta.url), { type: 'module' });
  const pending = new Map();
  let nextId = 0, stopped;
  function close(reason = 'Closed') {
    stopped = new Error(reason);
    worker.terminate();
    for (const task of pending.values()) task.reject(stopped);
    pending.clear();
  }
  worker.onerror = (e) => {
    e.preventDefault();
    close(e.message || 'The local reader stopped. Try opening the file again.');
  };
  worker.onmessageerror = () => close('Could not read the result. Try a smaller file.');
  worker.onmessage = ({ data: { id, value, error } }) => {
    const task = pending.get(id);
    if (!task) return;
    pending.delete(id);
    if (error) task.reject(new Error(error));
    else task.resolve(value);
  };
  const run = (action, input) => new Promise((resolve, reject) => {
    if (stopped) return reject(stopped);
    const id = ++nextId;
    worker.postMessage({ id, action, input });
    pending.set(id, { resolve, reject });
  });
  return { run, close };
}

let active;

export function openAnalysis({ files, folder, maxBytes, onUploaded, cleanName }) {
  if (active?.dialog.open) return active.add(files);
  const dialog = document.createElement('dialog');
  dialog.className = 'analysis-dialog';
  dialog.setAttribute('aria-label', 'Data explorer');
  const host = document.createElement('div');
  host.className = 'analysis-host';
  const root = host.attachShadow({ mode: 'open' });
  // The gallery sees the shadow host as the target even when typing in an
  // input. Its global "/" shortcut would eat slashes in queries and paths.
  root.addEventListener('keydown', (e) => e.stopPropagation());
  root.innerHTML = `<link rel="stylesheet" href="/_static/report.css">
    <div class="workspace">
      <header class="workbar">
        <span class="brand"><span class="mark">${icon('logo')}</span><span>HTML Server</span></span>
        <span class="crumb">Data explorer</span>
        <span class="local" title="This browser processes your file">${icon('lock')}Local analysis</span>
        <select aria-label="Current dataset" hidden></select>
        <button class="open-file" aria-label="Open file" title="Open another dataset">${icon('folder')}<span>Open file</span></button>
        <button class="primary publish" hidden>${icon('publish')}Publish report</button>
        <button class="close icon" aria-label="Close data explorer" title="Close">${icon('close')}</button>
        <input hidden type="file" multiple accept="${DATA_ACCEPT}" aria-label="Choose dataset">
      </header>
      <div class="canvas"></div>
    </div>`;
  const el = (selector) => root.querySelector(selector);
  const canvas = el('.canvas'), picker = el('input'), choose = el('select'), publish = el('.publish');
  const datasets = [];
  let session;
  const theme = document.documentElement.dataset.theme;
  if (theme) host.dataset.theme = theme;
  dialog.append(host);
  document.body.append(dialog);
  dialog.showModal();

  async function landing(error) {
    const example = sampleData();
    el('.open-file').hidden = true;
    canvas.innerHTML = `<div class="intro"><div class="welcome">
      <h1>Explore your data</h1>
      <p>Profile every column, spot outliers and compare relationships in one interactive report.</p>
      <div class="choices">
        <section class="start">
          <span class="big-mark">${icon('folder')}</span>
          <h2>Drop a file here</h2>
          <p>CSV, JSON or Parquet · Up to 64 MiB</p>
          <p class="problem" role="alert" hidden></p>
          <button class="primary pick">Choose file</button>
        </section>
        <section class="example panel">
          <div><h2>Bike trips</h2><span class="filetype">Sample CSV</span></div>
          <p class="sample-size"></p>
          <div class="example-plot"></div>
          <button class="sample">Try sample data ${icon('arrow')}</button>
        </section>
      </div>
      <p class="privacy">${icon('lock')}Your file stays in this browser. You decide what to publish.</p>
    </div></div>`;
    if (error) {
      el('.problem').hidden = false;
      el('.problem').textContent = error;
    }
    el('.pick').onclick = () => picker.click();
    el('.sample').onclick = () => add([example]);
    el('.pick').focus();
    // The example thumbnail is a real plot from the same file the button
    // opens. It has no access to any other dataset in the file menu.
    let demo;
    try {
      demo = session = localSession();
      const p = await demo.run('read', example);
      const pair = await demo.run('pair', { x: 0, y: 1 });
      if (demo !== session) return;
      el('.sample-size').textContent = `${p.count.toLocaleString('en-US')} rows · ${p.columns.length} columns`;
      el('.example-plot').innerHTML = jointPlot(p.columns[0], p.columns[1], pair, true)
        + `<p>Distance × duration <b>r = ${pair.r.toFixed(2)}</b></p>`;
    } catch (e) {
      if (demo === session) el('.sample-size').textContent = 'Preview unavailable';
    } finally {
      demo?.close();
      if (demo === session) session = null;
    }
  }

  async function read(file) {
    session?.close();
    session = null;
    publish.hidden = true;
    publish.onclick = null;
    canvas.scrollTop = 0;
    if (!file) return landing();
    if (!DATA_FILE.test(file.name)) return landing('Choose a CSV, JSON or Parquet file.');
    el('.open-file').hidden = false;
    canvas.innerHTML = `<div class="intro"><div role="status"><div class="spinner"></div>Profiling locally…</div></div>`;
    let owner;
    try {
      owner = session = localSession();
      const profile = await owner.run('read', file);
      if (owner !== session) return;
      canvas.replaceChildren();
      const report = document.createElement('div');
      canvas.append(report);
      let count = profile.count;
      const selectedFinding = mountReport(report, { name: file.name, profile, run: owner.run, onBusy(busy, rows) {
        if (owner !== session) return;
        if (!busy) count = rows;
        publish.disabled = busy || !count;
      } });
      publish.hidden = false;
      publish.disabled = false;
      publish.onclick = () => openPublication(root, { run: owner.run, finding: selectedFinding(), count, folder, maxBytes, onUploaded: () => onUploaded(dialog),
        filename: cleanName(file.name.replace(DATA_FILE, '-report.html')) });
    } catch (e) {
      if (owner && owner !== session) return;
      owner?.close();
      session = null;
      landing(e.message);
    }
  }

  function add(files) {
    const popup = el('dialog[open]');
    for (const file of files) {
      choose.add(new Option(file.name, String(datasets.length)));
      datasets.push(file);
    }
    choose.hidden = datasets.length < 2;
    if (popup) return; // drops must never change the dataset being confirmed
    choose.selectedIndex = datasets.length - files.length;
    read(files[0]);
  }

  active = { dialog, add };
  choose.onchange = () => read(datasets[choose.selectedIndex]);
  el('.open-file').onclick = () => picker.click();
  picker.onchange = () => { if (picker.files.length) add([...picker.files]); picker.value = ''; };
  el('.close').onclick = () => dialog.close();
  dialog.addEventListener('close', () => {
    if (active?.dialog === dialog) active = null;
    session?.close();
    session = null;
    dialog.remove();
  });
  add(files);
}

// A deterministic, synthetic exercise for every view. It goes through exactly
// the same file reader as a drop. All findings come from the profile.
export function sampleData() {
  let seed = 214;
  const random = () => ((seed = Math.imul(1664525, seed) + 1013904223 >>> 0) / 4294967296);
  const stations = ['Central Park', 'Market St', 'Mission Bay', 'Embarcadero', 'North Beach', 'Civic Center', 'Glen Park', 'Waterfront'];
  const rows = ['Distance (km),Duration (min),Bike type,Start date,Station,Fare ($),Member,Rating,Trip ID'];
  for (let i = 1; i <= 1272; i++) {
    const distance = (random() + random() + random()) * 4 + (i % 149 === 0 ? 7 : 0);
    const electric = random() < .35, member = random() < .66;
    const duration = Math.max(1, Math.round(distance * (electric ? 3.1 : 4.5) + 10 * (random() - .5)));
    const date = new Date(Date.UTC(2026, 2, 1 + Math.floor(random() * 92))).toISOString().slice(0, 10);
    const station = stations[Math.floor(random() ** 1.6 * stations.length)];
    const fare = (duration * (electric ? .31 : .2) + (member ? 0 : 3.5)).toFixed(2);
    rows.push([distance.toFixed(2), duration, electric ? 'Electric' : random() > .12 ? 'Classic' : 'Cargo', date,
      random() < .025 ? '' : station, fare, member, random() < .13 ? '' : Math.ceil(5 - random() ** 2.8 * 5), `T-${10000 + i}`].join(','));
  }
  rows.push(...rows.slice(25, 37));
  return new File([rows.join('\n')], 'Bike trips.csv', { type: 'text/csv' });
}
