// Optional, self-contained enhancement for an artifact with an inline "show-work" manifest.
// This script lives in the artifact sandbox. Only the trusted review page talks to the API.
(() => {
  const source = document.querySelector('script#show-work[type="application/json"]');
  if (!source || source.hasAttribute('data-work-ready')) return;
  const config = document.currentScript?.dataset || {};
  const validId = id => typeof id === 'string' && /^[a-zA-Z0-9][\w.-]{0,95}$/.test(id);
  const list = value => Array.isArray(value) ? value : [];
  let manifest;
  try { manifest = JSON.parse(source.textContent); } catch { return; }
  if (manifest?.version !== 1 || !manifest.claims || Array.isArray(manifest.claims)) return;
  const claims = new Map();
  for (const [id, item] of Object.entries(manifest.claims)) {
    if (!validId(id) || typeof item?.title !== 'string') continue;
    claims.set(id, { ...manifest.defaults, ...item, id });
  }
  if (!claims.size) return;
  source.setAttribute('data-work-ready', '');
  const root = claims.has(manifest.root) ? manifest.root : claims.keys().next().value;
  const upstream = new Map(), downstream = new Map();
  for (const id of claims.keys()) downstream.set(id, []);
  for (const [id, item] of claims) {
    const deps = [...new Set(list(item.dependsOn))].filter(key => claims.has(key) && key !== id);
    upstream.set(id, deps);
    for (const dep of deps) downstream.get(dep).push(id);
  }

  const esc = value => String(value ?? '').replace(/[&<>"']/g, ch =>
    ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'})[ch]);
  const paths = {
    evidence: 'M12 3 2 8l10 5 10-5zM2 12l10 5 10-5M2 16l10 5 10-5',
    graph: 'M9 2h6v6H9zM2 16h6v6H2zm14 0h6v6h-6zM12 8v4m-7 4v-4h14v4',
    comments: 'M21 11.5a9 9 0 0 1-12.7 8.2L3 21l1.3-5.5A9 9 0 1 1 21 11.5Z',
    close:'M6 6l12 12M18 6 6 18', back:'M20 12H4m7 7-7-7 7-7', next:'m9 6 6 6-6 6',
    code:'m7 6-6 6 6 6m10-12 6 6-6 6m-3-15-4 18', external:'M6 18 18 6M7 6h11v11',
    copy:'M8 8h12v13H8zM4 16V3h12',
    dataset:'M3 6a9 3 0 1 0 18 0 9 3 0 1 0-18 0v12a9 3 0 0 0 18 0V6M3 12a9 3 0 0 0 18 0',
    table:'M3 4h18v16H3zM3 10h18M3 15h18M10 10v10',
    chart:'M4 4v16h17M8 16v-4m5 4V6m5 10V9',
    metric:'M3 18 10 11l4 4 7-9M14 6h7v7',
    recommendation:'M5 22V3q3-2 8 0t7 0v11q-3 2-7 0t-8 0'
  };
  const icon = name => `<svg aria-hidden="true" viewBox="0 0 24 24"><path d="${Object.hasOwn(paths, name) ? paths[name] : paths.evidence}"/></svg>`;
  const button = (action, label, content, style = '') =>
    `<button type="button" class="${style}" data-action="${action}" aria-label="${esc(label)}" title="${esc(label)}">${content}</button>`;

  // Local discussions only for standalone examples. Never copy server comments into HTML.
  const local = !config.review && config.readOnly == null;
  const storageKey = 'show-work:' + location.pathname + ':' + root + ':' + (manifest.defaults?.source?.fingerprint || '');
  let saved = false, threads = [];
  if (local) {
    let raw = document.getElementById('demo-threads')?.textContent || '[]';
    try { raw = localStorage.getItem(storageKey) || raw; saved = true; } catch { /* opaque sandbox */ }
    try { threads = list(JSON.parse(raw)).filter(t => claims.has(t?.claim)); } catch { /* empty discussion */ }
  }
  const drafts = new Map();
  const count = id => threads.filter(t => !t.resolved && (!id || t.claim === id)).length;
  const owner = el => el.closest('[data-claim]')?.dataset.claim;
  function counters() {
    for (const el of document.querySelectorAll('[data-work-comments]')) {
      const key = el.dataset.workComments || owner(el), id = key === '*' ? null : key;
      if (id && !claims.has(id)) continue;
      if (config.readOnly != null) { el.remove(); continue; }
      const total = count(id);
      const tag = el.querySelector('[data-work-count]');
      if (tag) tag.textContent = total || '';
      const label = id ? 'Comments on ' + claims.get(id).title : 'All comments';
      el.setAttribute('aria-label', label);
      el.title = label;
    }
  }
  counters();

  // A generator can supply buttons, or just mark the original chart/table/metric.
  const handled = new Set();
  for (const el of document.querySelectorAll('[data-work]')) {
    const id = el.dataset.work || owner(el);
    if (!claims.has(id)) continue;
    handled.add(id);
    const label = 'Show your work for ' + claims.get(id).title;
    el.title = label;
    el.setAttribute('aria-label', label);
    el.setAttribute('aria-haspopup','dialog');
  }
  const host = document.createElement('div');
  // The body itself can be a grid or flex container. Give the viewer no layout box.
  host.style.setProperty('display', 'contents', 'important');
  document.body.append(host);
  const shadow = host.attachShadow({mode:'open'});
  shadow.innerHTML = `<style>
    :host{all:initial;color-scheme:light}
    *{box-sizing:border-box}
    dialog{--ink:#1c1b34;--grey:#65687d;--rule:#e7e7f0;--light:#f4f1ff;--violet:#623ed0;
      position:fixed;inset:0 0 0 auto;width:min(505px,100%);height:100%;max-width:100%;max-height:100%;
      padding:0;margin:0;border:none;background:white;color:var(--ink);font:14px/1.52 -apple-system,BlinkMacSystemFont,"Segoe UI",Arial,sans-serif;
      box-shadow:-10px 0 70px #130d3829;overflow-wrap:anywhere;text-align:left}
    dialog[open]{display:flex;flex-direction:column}
    dialog::backdrop{background:#14112863;backdrop-filter:blur(2px)}
    dialog.wide{margin:auto;inset:0;width:min(980px,94%);height:fit-content;max-height:92%;border-radius:18px}
    h2,h3,p,pre,ul{margin:0}
    h2{font-size:24px;line-height:1.25;letter-spacing:-.6px;font-weight:650}
    h3{font-size:14px;margin-bottom:7px;line-height:1.45;font-weight:630}
    button,a,select{cursor:pointer;color:var(--violet);font:inherit;font-weight:560;border:0;background:none;text-decoration:none;padding:0}
    button,a{display:inline-flex;align-items:center;justify-content:center;gap:7px;border-radius:7px}
    button:hover,a:hover{color:#4522ae;background:var(--light)}
    :focus-visible{outline:3px solid #9175ed;outline-offset:2px}
    svg{width:17px;height:17px;stroke:currentColor;stroke-width:1.75;fill:none;stroke-linejoin:round;stroke-linecap:round;flex:none}
    .pins{position:absolute;top:0;left:0;width:0;height:0;z-index:10}
    .pins button,.more summary{position:absolute;white-space:nowrap;gap:5px;height:26px;
      border:1px solid #dbd4f6;border-radius:8px;background:#f6f4ff;color:#5939bb;font:600 12px/1 system-ui}
    .pins svg{width:15px;height:15px}
    .pins button:hover,.more summary:hover{background:#ebe6ff;border-color:#b7a5ec}
    .pins button[hidden],.more[hidden]{display:none}
    .more{position:fixed;right:10px;bottom:10px;max-width:calc(100vw - 20px);display:grid;justify-items:end}
    .more summary{position:static;cursor:pointer;display:flex;align-items:center;padding:0 9px}
    .more div{display:grid;gap:4px;max-height:45vh;overflow:auto;padding:6px;background:white;border-radius:10px;box-shadow:0 3px 18px #24203a26}
    .more button{position:static;width:auto;height:auto;min-height:30px;padding:5px 10px;white-space:normal;overflow-wrap:anywhere}
    @media print{.pins{display:none}}
    header{padding:19px 25px 0;border-bottom:1px solid var(--rule);flex:none}
    .row,.top,.bar,.controls{display:flex;align-items:center;gap:12px}
    .top,.bar{justify-content:space-between}
    .top{font-size:13px;color:var(--violet);font-weight:600}
    .top .row{gap:8px}
    .plain{color:var(--grey);padding:7px}
    .plain svg{width:19px;height:19px}
    .bar{padding:15px 0 20px}
    .value{color:var(--violet);font-size:22px;font-weight:640;letter-spacing:-.5px;white-space:nowrap}
    nav{display:flex;gap:23px}
    nav button{padding:0 0 13px;border-bottom:2px solid transparent;border-radius:0;font-size:13px;color:var(--grey);white-space:nowrap}
    nav button[aria-current=true]{color:var(--violet);border-color:var(--violet)}
    nav button:hover{background:none}
    main{padding:0 25px 25px;overflow-y:auto;overscroll-behavior:contain;min-height:0}
    section{padding:19px 0;border-bottom:1px solid var(--rule)}
    section:last-child{border:0;padding-bottom:0}
    section p,li{color:#464961}
    ul{padding-left:19px}
    li::marker{color:#8766dd}
    li+li{margin-top:6px}
    .fields{display:grid;gap:11px;grid-template-columns:minmax(0,1fr) auto}
    small{display:block;font-size:12px;color:var(--grey)}
    .fields span{display:block;font-size:14px;font-weight:550;margin-top:2px}
    .fingerprint{margin-top:10px;gap:8px;color:var(--grey)}
    code,pre{font:12px/1.65 ui-monospace,"SFMono-Regular",Menlo,monospace}
    pre{background:#1e1c35;color:#eceaff;padding:15px 17px;border-radius:10px;white-space:pre-wrap;overflow-wrap:anywhere;user-select:text;tab-size:4}
    .copy{font-size:12px;padding:4px 6px;flex:none;white-space:nowrap}
    .copy svg{width:14px;height:14px}
    .files,.chips{display:flex;gap:7px;flex-wrap:wrap}
    .chips{margin-top:10px}
    .files>*,.chips>*{border:1px solid var(--rule);padding:7px 10px;font-size:13px}
    .chips>*{background:var(--light);border:0}
    .solid{color:white;background:var(--violet);padding:10px 15px;font-size:13px}
    .solid:hover{background:#4d2bb1;color:white}
    .solid:disabled{opacity:.5;cursor:default}
    .controls{justify-content:flex-end;flex-wrap:wrap;margin-top:12px;gap:15px}
    .controls button{font-size:13px}
    .thread{padding:19px 0;border-bottom:1px solid var(--rule)}
    .thread p{white-space:pre-wrap;padding:7px 0 0;color:#3c3d54}
    .author{display:flex;align-items:center;gap:9px;font-size:13px;font-weight:600}
    .avatar{border-radius:50%;background:#ede9ff;color:#6541c9;width:30px;height:30px;display:grid;place-items:center;font-size:12px}
    .reply{margin:16px 0 0 16px;padding-left:14px;border-left:2px solid var(--rule)}
    .thread .tag{font-size:12px;color:var(--violet);margin-bottom:12px;background:var(--light);padding:4px 8px}
    .notice{display:block;margin:16px 0;color:var(--grey);font-size:13px}
    form{padding-top:18px}
    textarea,select{border:1px solid #d8d8e6;border-radius:9px;width:100%;color:var(--ink);font:inherit;padding:10px 12px;resize:vertical;background:white}
    select{width:auto;padding:8px;max-width:100%;font-size:13px}
    textarea:focus{outline:2px solid #967afa;outline-offset:0}
    .graph{display:grid;grid-auto-columns:minmax(0,1fr);grid-auto-flow:column;gap:7%;position:relative;background:radial-gradient(#dfdcef 1px,transparent 1px) 0 0/14px 14px,#f8f8fd;padding:24px;margin:0 -25px}
    .branch{display:flex;flex-direction:column;gap:10px;position:relative;justify-content:center}
    .branch small{text-align:center;letter-spacing:1px;text-transform:uppercase;font-size:10px;font-weight:660}
    .node{display:flex;align-items:center;gap:10px;justify-content:start;text-align:left;padding:14px;border-radius:12px;border:1px solid #dddbed;
      background:white;color:#22223a;box-shadow:0 2px 4px #261b5606;line-height:1.35;min-height:70px}
    .node .tile{padding:8px;display:flex;border-radius:8px;background:#f1edff;color:var(--violet)}
    .node b{font-size:11px;font-weight:500;display:block;color:#65687d;text-transform:capitalize;margin-bottom:3px}
    .node.active{color:white;background:linear-gradient(110deg,#6543d4,#7855e8);border-color:var(--violet)}
    .node.active b{color:#ece6ff}
    .node.active .tile{background:#ffffff25;color:white}
    .graph .edges{position:absolute;inset:0;width:100%;height:100%;stroke:#a490eb;stroke-width:1.6}
    .graph-note{padding-top:18px}
    .graph-note .controls{justify-content:space-between}
    .graph-note p{max-width:88ch;color:#494964}
    @media(max-width:700px){
      dialog.wide{width:100%;height:100%;max-height:100%;border-radius:0}
      header{padding:14px 17px 0}main{padding:0 17px 20px}.graph{margin:0 -17px;padding:20px;display:flex;flex-direction:column;gap:25px}
      nav{gap:16px}nav button{font-size:12px;gap:5px}nav svg{display:none}
      .node{padding:10px;min-height:57px}.branch{gap:7px}
      .bar{flex-wrap:wrap;padding:12px 0 16px}h2{font-size:21px}.value{font-size:19px}
      .controls{gap:10px}.top{font-size:12px}
    }
    @media(prefers-reduced-motion:no-preference){dialog[open]{animation:enter .18s ease-out}@keyframes enter{from{opacity:0;transform:translateY(7px)}}}
  </style><dialog aria-labelledby="work-title"></dialog>`;
  const dialog = shadow.querySelector('dialog');
  // Sibling buttons would take extra grid cells or change flex widths. Keep the
  // controls in the viewer, using empty space beside the first line of each claim.
  const auto = [...document.querySelectorAll('[data-claim]')].filter(el =>
    claims.has(el.dataset.claim) && !handled.has(el.dataset.claim));
  if (auto.length) mountControls(auto);
  function mountControls(elements) {
    const layer = document.createElement('div');
    layer.className = 'pins';
    layer.innerHTML = '<details class="more" hidden><summary>Show your work</summary><div></div></details>';
    shadow.append(layer);
    const more = layer.querySelector('details'), menu = more.querySelector('div');
    const size = 26, labeled = 126;
    const controls = elements.map(el => {
      const id = el.dataset.claim, label = 'Show your work for ' + claims.get(id).title;
      const control = document.createElement('button');
      control.type = 'button';
      control.dataset.work = id;
      control.title = label;
      control.setAttribute('aria-label',label);
      control.setAttribute('aria-haspopup','dialog');
      control.addEventListener('click', () => open('evidence',id));
      layer.append(control);
      return {el, control};
    });

    function place() {
      const origin = layer.getBoundingClientRect();
      const width = document.documentElement.clientWidth;
      const occupied = [...document.querySelectorAll('svg,canvas,img,video,iframe,input,select,textarea,button,a[href],[role="img"],[role="button"],[data-claim] :empty')]
        .map(el => el.getBoundingClientRect());
      const firstLine = new Map();
      const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
      const range = document.createRange();
      for (let text; (text = walker.nextNode());) {
        if (text.parentElement.matches('script,style,noscript,svg *') || !text.data.trim()) continue;
        range.selectNodeContents(text);
        const lines = range.getClientRects();
        if (!lines.length) continue;
        const claim = text.parentElement.closest('[data-claim]');
        if (claim && !firstLine.has(claim)) firstLine.set(claim,lines[0]);
        for (const line of lines) occupied.push(line);
      }
      // Batch layout reads before moving controls. Try a label, then an icon,
      // then the margin. Dense claims share a menu instead of obscuring data.
      const slots = controls.map(({el}) => {
        const r = el.getBoundingClientRect();
        const style = getComputedStyle(el);
        if (!r.width || !r.height || style.visibility === 'hidden') return null;
        const inset = Math.min(32, parseFloat(style.paddingRight) || 0);
        const line = firstLine.get(el);
        const mid = line ? line.top + line.height/2 : r.top + Math.min(r.height/2, size/2);
        const y = Math.max(origin.top, mid - size/2);
        const candidates = [[r.right - inset - labeled,labeled], [r.right - inset - size,size], [r.left + inset,size]];
        if (line) candidates.push([line.right+7,size]);
        const inside = candidates.filter(([x,w]) => x >= r.left && x + w <= r.right);
        for (const [left,w] of [...inside, [r.right+5,size], [r.left-size-5,size]]) {
          const right = left + w;
          if (left < 0 || right > width) continue;
          if (occupied.some(b => b.width && b.height && b.left < right+4 && b.right > left-4 &&
              b.top < y+size+1 && b.bottom > y-1)) continue;
          occupied.push({left, right, top:y, bottom:y+size, width:w, height:size});
          return {left:left-origin.left, top:y-origin.top, width:w};
        }
        return {menu:true};
      });
      controls.forEach(({el,control},i) => {
        const slot = slots[i];
        control.hidden = !slot;
        const parent = slot?.menu ? menu : layer;
        if (control.parentNode !== parent) parent.append(control);
        if (!slot) return;
        if (slot.menu) {
          control.removeAttribute('style');
          control.textContent = claims.get(el.dataset.claim).title;
        } else {
          const {left,top,width} = slot;
          control.style.cssText = 'left:'+left+'px;top:'+top+'px;width:'+width+'px';
          if (!control.firstElementChild || !!control.textContent !== (width === labeled)) {
            control.innerHTML = icon('evidence') + (width === labeled ? 'Show your work' : '');
          }
        }
      });
      more.hidden = !menu.childElementCount;
    }
    let pending;
    const schedule = () => {
      if (!pending) pending = requestAnimationFrame(() => { pending = null; place(); });
    };
    const observer = new ResizeObserver(schedule);
    for (const el of [document.body, ...elements]) observer.observe(el);
    addEventListener('resize',schedule);
    document.addEventListener('scroll',e=>{
      if (e.target !== document && elements.some(el=>e.target.contains(el))) schedule();
    },true);
    document.fonts?.ready.then(schedule);
    place();
  }
  let state, trail = [], prevOverflow;
  const depButton = id => `<button type="button" data-claim-link="${id}">${icon(claims.get(id).kind)}${esc(claims.get(id).title)}${icon('next')}</button>`;
  const bullets = (heading, items) => list(items).length ? `<section><h3>${heading}</h3><ul>${items.map(x=>`<li>${esc(x)}</li>`).join('')}</ul></section>` : '';
  const copy = button('copy','Copy to clipboard',icon('copy')+'Copy','copy');
  const code = text => `<pre tabindex="0">${esc(text)}</pre>`;
  function artifacts(item) {
    const links = list(item.artifacts).map(a => {
      if (!a?.label) return '';
      if (typeof a.file === 'string' && typeof manifest.files?.[a.file] === 'string') {
        return `<button type="button" data-file="${esc(a.file)}">${icon('code')}${esc(a.label)}</button>`;
      }
      if (typeof a.href !== 'string') return '';
      let url;
      try { url = new URL(a.href, document.baseURI); } catch { return ''; }
      if (!['http:', 'https:'].includes(url.protocol)) return '';
      return `<a target="_blank" rel="noopener noreferrer" href="${esc(url.href)}">${esc(a.label)}${icon('external')}</a>`;
    }).join('');
    return links ? `<section><h3>Upstream artifacts</h3><div class="files">${links}</div></section>` : '';
  }
  function evidence(c) {
    const deps = upstream.get(c.id);
    const fields = [
      ['Computed at', c.computedAt], ['Git commit', c.gitCommit], ['Environment', c.environment]
    ].filter(([,value])=>value);
    return `<section><h3>${c.kind === 'recommendation' ? 'Rationale' : 'Definition'}</h3>
      <p>${esc(c.definition || 'No definition supplied.')}</p>
      ${deps.length ? `<h3 style="margin-top:16px">Based on</h3><div class="chips">${deps.map(depButton).join('')}</div>` : ''}</section>
      ${c.source || c.sampleSize != null ? `<section><div class="fields">
        <div><small>Source dataset</small><span>${esc(c.source?.name || 'Unspecified')}</span></div>
        <div><small>Sample size</small><span>${esc(c.sampleSize?.toLocaleString('en-US') ?? '—')}</span></div></div>
        ${c.source?.fingerprint ? `<div class="row fingerprint"><div><small>Fingerprint</small><code>${esc(c.source.fingerprint)}</code></div>${copy}</div>` : ''}</section>` : ''}
      ${c.code?.text ? `<section><div class="top"><h3>${c.code.language==='sql'?'SQL query':'Python code'}</h3>${copy}</div>${code(c.code.text)}</section>` : ''}
      ${bullets('Filters',c.filters)}${bullets('Transformations',c.transformations)}${bullets('Statistical assumptions',c.assumptions)}
      ${fields.length ? `<section><div class="fields" style="grid-template-columns:1fr">${fields.map(([name,value])=>`<div><small>${name}</small><span>${esc(value)}</span></div>`).join('')}</div></section>` : ''}
      ${artifacts(c)}
      <section class="top">${button('manifest','View JSON manifest',icon('code')+'JSON manifest')}${button('graph','Dependency graph',icon('graph')+'Dependency graph')}</section>`;
  }

  // One hop each way keeps shared dependencies distinct and cycles finite.
  function graph(c) {
    function branch(label, ids) {
      if (!ids.length) return '';
      return `<div class="branch"><small>${label}</small>${ids.map(id => {
        const item = claims.get(id);
        return `<button type="button" class="node ${id===c.id?'active':''}" data-node="${id}">
          <span class="tile">${icon(item.kind)}</span><span><b>${esc(item.kind || 'Claim')}</b>${esc(item.title)}</span></button>`;
      }).join('')}</div>`;
    }
    return `<div class="graph"><svg class="edges" aria-hidden="true"></svg>
      ${branch('Supports', downstream.get(c.id))}${branch('Selected claim',[c.id])}${branch('Based on',upstream.get(c.id))}</div>
      <div class="graph-note"><h3>${esc(c.title)}</h3><p>${esc(c.definition)}</p>
      <div class="controls"><select aria-label="Explore another claim">${[...claims].map(([id,item])=>
        `<option value="${id}" ${c.id===id?'selected':''}>${esc(item.title)}</option>`).join('')}</select>
        ${button('evidence','View evidence',icon('evidence')+'View evidence','solid')}</div></div>`;
  }
  const edges = new ResizeObserver(() => {
    const svg = dialog.querySelector('.edges');
    if (!svg || !dialog.open) return;
    const box = svg.getBoundingClientRect(), center = dialog.querySelector('.active').getBoundingClientRect();
    const column = getComputedStyle(svg.parentElement).display === 'flex';
    const lines = [];
    for (const node of dialog.querySelectorAll('.node:not(.active)')) {
      const b = node.getBoundingClientRect();
      const [a,z] = (column ? b.top<center.top : b.left<center.left) ? [b,center] : [center,b];
      const x = a.right-box.left, u = z.left-box.left;
      const y = a.top+a.height/2-box.top, v = z.top+z.height/2-box.top;
      const m = (x+u)/2;
      const path = column
        ? `M16 ${y}H8V${v}H16`
        : `M${x} ${y} C${m} ${y},${m} ${v},${u} ${v}`;
      lines.push(`<path d="${path}"/>`);
    }
    svg.innerHTML = lines.join('');
  });

  function review(id) {
    dialog.close();
    if (parent !== window && window.name === 'html-server-review') {
      parent.postMessage({htmlServer:'review-claim',claim:id}, '*');
      return;
    }
    const href = new URL(config.review, location.protocol === 'about:' ? document.baseURI : location.href);
    if (id) href.searchParams.set('claim',id);
    else href.hash = 'comments';
    if (parent !== window) parent.postMessage({htmlServer:'go',href:href.href}, '*');
    else location.assign(href);
  }
  const draftKey = () => state.id + '/' + (state.reply ?? 'new');
  function composer(reply) {
    return `<form><textarea aria-label="${reply?'Reply':'Comment on this claim'}" placeholder="${reply?'Write a reply…':'Comment on this claim…'}" rows="3" maxlength="4000" required>${esc(drafts.get(draftKey()))}</textarea>
      <div class="controls">${reply?button('cancel','Cancel reply','Cancel'):''}
      <button type="submit" class="solid" ${drafts.get(draftKey())?.trim()?'':'disabled'}>${reply?'Post reply':'Post comment'}</button></div></form>`;
  }
  function comments(id){
    const message = msg => `<div class="author"><span class="avatar">${esc(String(msg.author).split(' ').map(s=>s[0]).join('').slice(0,2))}</span>${esc(msg.author)}</div><p>${esc(msg.text)}</p>`;
    const cards = threads.map((t,i) => {
      if (id && t.claim!==id) return '';
      return `<article class="thread">
        ${!id?`<button class="tag" data-discuss="${t.claim}">${esc(claims.get(t.claim).title)}${icon('next')}</button>`:''}
        ${message(t)}${list(t.replies).map(r=>`<div class="reply">${message(r)}</div>`).join('')}
        <div class="controls">${!t.resolved?`<button data-reply="${i}">Reply</button>`:'<small>Resolved</small>'}
        <button data-resolve="${i}">${t.resolved?'Reopen':'Resolve'}</button></div>
        ${state.reply===i ? composer(true):''}</article>`;
    }).join('');
    return `<p class="notice">Demo discussion · ${saved?'Saved in this browser only.':'Changes last until you reload this page.'}</p>
      ${cards || '<p>No comments yet.</p>'}
      ${id && state.reply == null ? composer(false):''}
      ${!id?`<section><h3>Start a discussion</h3><div class="chips">${[...claims].map(([key,item])=>`<button data-discuss="${key}">${esc(item.title)}</button>`).join('')}</div></section>`:''}`;
  }
  function saveDiscussion(){
    if (saved) try { localStorage.setItem(storageKey,JSON.stringify(threads)); } catch { saved=false; }
    state.reply = null;
    counters();
    render();
  }
  function render() {
    edges.disconnect();
    const {mode,id,file} = state, c = claims.get(id);
    const wide = mode==='graph', text = mode==='manifest' || mode==='file';
    const title = wide ? 'Dependency graph' : mode==='manifest' ? 'JSON manifest' :
      mode==='file' ? file : c?.title || 'All comments';
    const tabs = [['evidence','Evidence'],['graph','Dependencies'],['comments','Comments']];
    const active = c && !text && !wide;
    dialog.classList.toggle('wide', wide || text);
    const body = wide ? graph(c) : mode==='evidence' ? evidence(c) : mode==='comments' ? comments(id) :
      code(mode==='file' ? manifest.files[file] : JSON.stringify(manifest,null,2));
    dialog.innerHTML = `<header>
      <div class="top"><div class="row">${trail.length?button('back','Back',icon('back'),'plain'):''}
      ${icon(wide?'graph':text?'code':'evidence')}Show your work</div>${button('close','Close',icon('close'),'plain')}</div>
      <div class="bar"><h2 id="work-title" tabindex="-1">${esc(title)}</h2>
      ${active && c.value != null ? `<span class="value">${esc(c.value)}</span>`:text?copy:''}</div>
      ${active?`<nav aria-label="Claim details">${tabs.filter(([tab])=>tab!=='comments'||config.readOnly==null).map(([tab,label])=>
        `<button data-action="${tab}" aria-current="${mode===tab}">${icon(tab)}${label}${tab==='comments'&&count(id)?' ('+count(id)+')':''}</button>`).join('')}</nav>`:''}
      </header><main>${body}</main>`;
    if (!dialog.open) {
      prevOverflow = document.documentElement.style.overflow;
      document.documentElement.style.overflow = 'hidden';
      dialog.showModal();
      if (parent !== window && config.htmlServerWork != null) {
        parent.postMessage({htmlServer:'evidence-opened'}, '*');
      }
    }
    if (wide) edges.observe(dialog.querySelector('.graph'));
    dialog.querySelector('h2').focus({preventScroll:true});
  }
  function open(mode,id,file){
    if (mode==='comments' && config.review) return review(id);
    if (mode==='comments' && !local) return;
    if (dialog.open) {
      if (state.mode===mode && state.id===id && state.file===file) return;
      if (state.id!==id || !['comments','evidence'].includes(mode) || !['comments','evidence'].includes(state.mode)) {
        trail.push(state);
      }
    } else trail = [];
    state = {mode,id,file};
    render();
  }
  dialog.addEventListener('close',()=>{
    document.documentElement.style.overflow = prevOverflow;
    edges.disconnect();
  });
  dialog.addEventListener('input',e=>{
    if (e.target.tagName!=='TEXTAREA') return;
    drafts.set(draftKey(),e.target.value);
    e.target.form.querySelector('[type=submit]').disabled = !e.target.value.trim();
  });
  dialog.addEventListener('change',e=>{
    if(e.target.tagName==='SELECT') open('graph',e.target.value);
  });
  dialog.addEventListener('submit',e=>{
    e.preventDefault();
    const text = e.target.querySelector('textarea').value.trim();
    if (!local || !text) return;
    const msg = {author:'You',text};
    if (state.reply!=null) threads[state.reply].replies.push(msg);
    else threads.push({...msg,claim:state.id,replies:[]});
    drafts.delete(draftKey());
    saveDiscussion();
    dialog.querySelector('.thread:last-of-type')?.scrollIntoView({block:'nearest'});
  });
  async function copyText(el){
    const target = el.closest('section')?.querySelector('pre,code') || dialog.querySelector('pre');
    try {
      await navigator.clipboard.writeText(target.textContent);
      el.textContent='Copied';
    } catch {
      // An opaque sandbox may deny the clipboard. Leave the text selected.
      const range=document.createRange(), selection=window.getSelection();
      range.selectNodeContents(target);
      selection.removeAllRanges();
      selection.addRange(range);
      let ok=false;
      try { ok=document.execCommand('copy'); } catch { /* manual copy */ }
      el.textContent=ok?'Copied':'Selected · Ctrl/⌘ C';
    }
    setTimeout(()=>{el.innerHTML=icon('copy')+'Copy'},2400);
  }
  dialog.addEventListener('click',e=>{
    if(e.target===dialog){
      const b=dialog.getBoundingClientRect();
      if(e.clientX<b.left||e.clientX>b.right||e.clientY<b.top||e.clientY>b.bottom) dialog.close();
      return;
    }
    const el=e.target.closest('button');
    if(!el) return;
    const d=el.dataset;
    if(d.claimLink) return open('evidence',d.claimLink);
    if(d.discuss) return open('comments',d.discuss);
    if(d.node) return open(d.node===state.id?'evidence':'graph',d.node);
    if(d.file) return open('file',state.id,d.file);
    if(d.resolve!=null){
      const t=threads[d.resolve];t.resolved=!t.resolved;saveDiscussion();return;
    }
    if(d.reply!=null){
      state.reply=Number(d.reply);render();dialog.querySelector('textarea').focus();return;
    }
    switch(d.action){
      case 'close': dialog.close(); break;
      case 'back': state=trail.pop();render();break;
      case 'copy': copyText(el);break;
      case 'cancel': state.reply=null;render();break;
      case 'evidence':case 'graph':case 'comments':case 'manifest': open(d.action,state.id);break;
    }
  });
  document.addEventListener('click',e=>{
    const el=e.target.closest?.('[data-work],[data-work-comments],[data-work-graph],[data-work-manifest]');
    if (!el || e.defaultPrevented) return;
    const d=el.dataset;
    e.preventDefault();
    if (d.workManifest!=null) return open('manifest');
    if (d.workGraph!=null) return open('graph',claims.has(d.workGraph)?d.workGraph:root);
    const id=d.work || d.workComments || owner(el);
    if (d.workComments==='*') open('comments',null);
    else if (claims.has(id)) open(d.workComments!=null?'comments':'evidence',id);
  });
  source.addEventListener('open-evidence', () => open('evidence',root));
  if (config.review) addEventListener('message',e=>{
    if (e.source===parent && e.data?.htmlServer==='show-claim' && claims.has(e.data.claim)) {
      open('evidence',e.data.claim);
    }
  });
})();
