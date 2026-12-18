// Build one ordinary HTML artifact in the browser. Only our display code and
// its styles travel with the snapshot. No imports, reader, token or API client.
async function source(file) {
  const r = await fetch(new URL(file, import.meta.url), { redirect: 'error' });
  const mime = file.endsWith('.css') ? 'text/css' : 'text/javascript';
  if (!r.ok || !r.headers.get('Content-Type')?.startsWith(mime)) throw new Error('Could not load the report template. Reload the page and try again.');
  return r.text();
}

export async function reportFile(name, snapshot) {
  const { table, summary } = snapshot;
  const title = name.replace(/\.html?$/i, '').replace(/[-_]+/g, ' ');
  const rows = summary ? summary.count : table.rows.length;
  const cols = summary ? summary.columns.length : table.headers.length;
  const description = `Exploratory analysis of ${rows} rows and ${cols} columns. ${summary ? 'Summary only.' : 'Includes row data.'}`;
  const [css, view, engine] = await Promise.all([
    source('report.css'), source('report-view.js'), table ? source('profile.js') : '',
  ]);
  // A literal '<' can end a JSON script. Also keep server-side asset/link
  // decoration from interpreting any path-like text in a cell as a URL.
  const data = JSON.stringify({ title, summary, table }).replace(/[<>&/=]/g,
    (c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'));
  const text = title.replace(/[&<>]/g, (c) => `&#${c.charCodeAt(0)};`);
  const start = table ? `const engine = createProfile(data.table);
mountReport(root, { name: data.title, mode: 'rows', profile: engine.select(), run: (action, input) => engine[action](input) });`
    : `mountReport(root, { name: data.title, mode: 'summary', profile: data.summary });`;
  const script = `${engine}\n${view}
const data = JSON.parse(document.getElementById('report-data').textContent);
const root = document.getElementById('report');
${start}`;
  return new Blob([`<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; form-action 'none'">
<title>${text}</title><meta name="description" content="${description}"><meta name="category" content="data-science">
<meta name="toc" content="off"><meta name="html-server-frame" content="window">
<style>${css}</style></head><body>
<main id="report"><h1>${text}</h1><p>${description}</p><noscript>Enable JavaScript to explore this report.</noscript></main>
<script type="application/json" id="report-data">`, data, `</script>
<script type="module">${script.replace(/<\/script/gi, '<\\/script')}</script>
</body></html>`], { type: 'text/html;charset=utf-8' });
}
