import { latestRequest } from './async-state.js';
import { browserSignIn } from './signin.js';

// A result can be public while its originating prompt or run is private. Keep
// these links in the trusted frame and refresh them when Review changes version.
const origins = latestRequest();
const madeWith = document.getElementById('made-with');
export async function showOrigins(slug, version) {
  if (!madeWith) return;
  origins.cancel();
  madeWith.hidden = true;
  madeWith.replaceChildren();
  if (!slug) return;
  const read = origins.start();
  try {
    const response = await browserSignIn().request(`/api/artifacts/${encodeURIComponent(slug)}/runs?version=${version}`,
      { signal: read.signal, cache: 'no-store' });
    if (!response.ok) return;
    const runs = await response.json();
    if (!read.current || !runs.length) return;
    madeWith.append('Made with ');
    for (const [index, run] of runs.entries()) {
      const link = document.createElement('a');
      link.href = run.url;
      link.textContent = [run.skill, run.prompt].filter(Boolean).map((p) => `${p.slug} v${p.version}`).join(' + ');
      link.title = run.title;
      if (index) madeWith.append(' · ');
      madeWith.append(link);
    }
    madeWith.hidden = false;
  } catch { /* optional links never prevent opening a page */ }
  finally { read.finish(); }
}
if (madeWith?.dataset.output) {
  const load = () => showOrigins(madeWith.dataset.output, madeWith.dataset.version);
  browserSignIn().subscribe(load);
  load();
}
