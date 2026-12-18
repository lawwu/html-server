// Uploaded files are attachments. The trusted UI only renders text nodes, raster
// images, or inert HTML inside a fresh opaque frame with no network or scripts.
import { privateFrame } from './private-frame.js';
import { auth, formatSize, readText, request } from './run-api.js';

const images = { png: 'png', gif: 'gif', jpg: 'jpeg', jpeg: 'jpeg', webp: 'webp', avif: 'avif' };
const PREVIEW_LIMIT = 2 * 1024 * 1024;
const HTML_POLICY = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; base-uri 'none'; form-action 'none'; style-src 'unsafe-inline'; img-src data:">`;

function frameFor(box, title) {
  const frame = document.createElement('iframe');
  frame.title = title;
  frame.setAttribute('sandbox', '');
  frame.referrerPolicy = 'no-referrer';
  box.replaceChildren(frame);
  return frame;
}

async function preview(box, file) {
  if (file.slug) {
    const frame = frameFor(box, `Preview of ${file.slug}`);
    await privateFrame(frame, file.url + '&preview=1', { auth, signal: new AbortController().signal });
    return;
  }
  if (file.size > PREVIEW_LIMIT) {
    box.textContent = `${file.name} · ${formatSize(file.size)} · Download to view`;
    return;
  }
  const ext = file.name.split('.').pop().toLowerCase();
  const data = await (await request(file.url)).arrayBuffer();
  if (Object.hasOwn(images, ext)) {
    const image = new Image();
    image.alt = file.name;
    const url = URL.createObjectURL(new Blob([data], { type: 'image/' + images[ext] }));
    image.onload = image.onerror = () => URL.revokeObjectURL(url);
    image.src = url;
    box.replaceChildren(image);
    return;
  }
  let text;
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(data); } catch { /* binary output */ }
  if (text == null || text.includes('\0')) {
    box.textContent = `${file.name} · Download to view`;
  } else if (ext === 'html' || ext === 'htm') {
    const frame = frameFor(box, `Static preview of ${file.name}`);
    frame.srcdoc = '<!doctype html>' + HTML_POLICY + text;
  } else {
    const pre = document.createElement('pre');
    pre.textContent = text;
    box.replaceChildren(pre);
  }
}

export function download(file) {
  const button = document.createElement('button');
  button.type = 'button';
  button.textContent = `Download ${file.name}`;
  if (file.size != null) {
    button.textContent += ' · ' + formatSize(file.size);
    button.className = 'run-download';
  }
  button.onclick = async () => {
    button.disabled = true;
    try {
      const blob = await (await request(file.url)).blob();
      const link = document.createElement('a');
      link.href = URL.createObjectURL(blob);
      link.download = file.name;
      link.click();
      setTimeout(() => URL.revokeObjectURL(link.href), 30000);
    } catch (e) { button.textContent = `${e.message} · Retry download`; }
    finally { button.disabled = false; }
  };
  return button;
}

export function outputs(run, full = false) {
  const container = document.createElement('div');
  const files = [...run.outputs];
  if (run.output_page) files.push(run.output_page);
  const choose = document.createElement('div');
  choose.className = 'run-choices';
  const display = document.createElement('div');
  function show(file) {
    // Each preview owns a box. A slow response can only change its own detached box.
    const box = document.createElement('div');
    box.className = 'run-preview';
    box.textContent = 'Loading preview…';
    display.replaceChildren(box);
    if (full) {
      if (file.slug) {
        const a = document.createElement('a');
        a.href = file.url;
        a.textContent = `Open ${file.slug} · v${file.version} ↗`;
        display.append(a);
      } else display.append(download(file));
    }
    for (const [i, b] of [...choose.children].entries()) b.setAttribute('aria-pressed', String(files[i] === file));
    preview(box, file).catch((err) => { box.textContent = err.message; });
  }
  if (full && files.length > 1) {
    for (const file of files) {
      const option = document.createElement('button');
      option.textContent = file.slug || file.name;
      option.onclick = () => show(file);
      choose.append(option);
    }
    container.append(choose);
  }
  container.append(display);
  if (files.length) show(files[0]);
  else {
    display.className = 'run-preview trace-only';
    display.textContent = 'Agent trace only';
  }
  return container;
}

// Recognize common event lists without assuming a particular agent's schema.
// Arbitrary logs, large traces and unfamiliar formats are always readable as text.
function eventsIn(raw) {
  if (raw.length > 1024 * 1024) return null;
  let events;
  try {
    const root = JSON.parse(raw);
    events = Array.isArray(root) ? root : root?.events ?? root?.steps ?? root?.messages;
  } catch {
    try { events = raw.trim().split(/\r?\n/).filter((s) => s.trim()).map((s) => JSON.parse(s)); }
    catch { return null; }
  }
  return Array.isArray(events) && events.length && events.length <= 1000
    && events.every((e) => e && typeof e === 'object' && !Array.isArray(e)) ? events : null;
}

function eventList(events) {
  const list = document.createElement('ol');
  list.className = 'trace-events';
  events.forEach((event, i) => {
    const item = document.createElement('li'), step = document.createElement('details');
    const label = document.createElement('summary'), pre = document.createElement('pre');
    const name = [event.tool, event.tool?.name, event.action, event.name, event.role, event.type, event.event]
      .find((value) => typeof value === 'string' && value.trim());
    label.textContent = name?.slice(0, 120) || `Event ${i + 1}`;
    const show = () => {
      if (step.open && !pre.textContent) {
        try { pre.textContent = JSON.stringify(event, null, 2); }
        catch { pre.textContent = 'Open the raw trace to read this event.'; }
      }
    };
    step.open = i === 0;
    step.ontoggle = show;
    show();
    step.append(label, pre);
    item.append(step);
    list.append(item);
  });
  return list;
}

export function tracePanel(file, open = false) {
  const panel = document.createElement('section');
  panel.className = 'run-trace';
  const button = document.createElement('button'), status = document.createElement('span');
  button.textContent = 'View trace';
  button.setAttribute('aria-expanded', 'false');
  status.textContent = file.shared ? 'Shared trace' : 'Private trace';
  const body = document.createElement('div');
  body.hidden = true;
  panel.append(button, status, body);
  // Fetch only on explicit request, discard on close and recheck access on reopen.
  button.onclick = async () => {
    body.hidden = !body.hidden;
    button.setAttribute('aria-expanded', String(!body.hidden));
    button.textContent = body.hidden ? 'View trace' : 'Hide trace';
    body.replaceChildren();
    if (body.hidden) return;
    const pre = document.createElement('pre');
    pre.tabIndex = 0;
    pre.textContent = 'Loading trace…';
    body.append(download(file), pre);
    try {
      const raw = await readText(file.url);
      if (pre.parentNode !== body) return;
      pre.textContent = raw;
      const events = eventsIn(raw);
      if (!events) return;
      const toggle = document.createElement('button'), list = eventList(events);
      const display = (steps) => {
        toggle.textContent = steps ? 'Raw trace' : `Show ${events.length} events`;
        body.replaceChildren(download(file), toggle, steps ? list : pre);
        toggle.onclick = () => display(!steps);
      };
      display(true);
    }
    catch (err) { pre.textContent = err.message; }
  };
  if (open) button.click();
  return panel;
}
