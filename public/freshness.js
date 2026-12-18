// The same reader-safe status in the page bar, notes, history and Review.
// A historical version only describes its own check, never the next deadline.
import { esc } from './comments.js';

function date(seconds) {
  const dt = new Date(seconds * 1000);
  const day = dt.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
  return `<time datetime="${dt.toISOString()}" title="${dt.toUTCString()}">${day}</time>`;
}

export function freshnessStrip(f, slug, n, { historical = false, shared = false } = {}) {
  if (!f) return '';
  const checked = f.verified_at != null && f.verified_version === n;
  const status = historical ? 'historical' : f.status;
  const label = { fresh: 'Up to date', overdue: 'Overdue', unverified: 'Needs verification', historical: 'Past version' }[status];
  const details = [];
  if (checked && status === 'unverified') details.push(`Verified ${date(f.verified_at)} under a previous plan`);
  else if (checked) details.push(`Verified ${date(f.verified_at)}`);
  else if (!historical && f.verified_at != null) details.push(`Last verified ${date(f.verified_at)} on v${f.verified_version}`);
  else details.push(`v${n} has not been verified`);
  if (!historical && f.due_at != null) details.push(`Due ${date(f.due_at)}`);
  // Only the approved public summary belongs on a capability link. Manual
  // upload notes and links into the owner's history stay off those pages.
  const summary = shared && !checked ? '' : f.change_summary;
  const path = slug.split('/').map(encodeURIComponent).join('/');
  const changes = !shared && n > 1 ? `<a href="/review/${path}/changes?from=${n - 1}&amp;to=${n}&amp;back=1" target="_top">View changes</a>` : '';
  return `<section class="freshness" data-status="${status}" aria-label="Update status">
    <strong>${label}</strong><span>${details.join(' · ')}</span>
    ${summary ? `<span class="freshness-note">v${n} · ${esc(summary)}</span>` : ''}${changes}
  </section>`;
}
