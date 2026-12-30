// The Activity dialog: when a page was made, how often it has been opened, and by whom.
// Opened by anything with data-activity="<page>" in trusted site UI, never inside uploaded
// content. The server decides who is given names (Store.activity); this only says why not.
import { encodePath } from './page-address.js';
import { browserSignIn } from './signin.js';

const auth = browserSignIn();
const el = (tag, props = {}, ...children) => {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children);
  return node;
};
const when = (t) => new Date(t * 1000).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' });
const day = (t) => new Date(t * 1000).toLocaleDateString([], { dateStyle: 'medium' });
const time = (t) => new Date(t * 1000).toLocaleTimeString([], { timeStyle: 'short' });
const count = (n, one) => `${n.toLocaleString()} ${n === 1 ? one : `${one}s`}`;
const meta = (textContent) => el('p', { className: 'meta', textContent });

const HIDDEN = {
  private: 'Only the owner of a private page can see who opened it.',
  'signed-out': 'Sign in to see who opened this page.',
};

function content(a) {
  const fact = (label, value, ...more) => el('div', {}, el('dt', { textContent: label }), el('dd', {}, el('strong', { textContent: value }), ...more));
  const facts = el('dl', { className: 'activity-facts' },
    fact('Total viewers', a.viewers.toLocaleString()),
    fact('Total views', a.views.toLocaleString(), ...(a.last_viewed_at ? [el('small', { textContent: `Last on ${day(a.last_viewed_at)}` })] : [])),
    fact('Created', day(a.created_at), el('small', { textContent: `${time(a.created_at)}, by ${a.owner}` })));
  const parts = [facts, el('h3', { textContent: 'Who viewed this page' })];
  if (!a.people) parts.push(meta(HIDDEN[a.people_hidden]));
  else if (a.people.length) {
    parts.push(el('ul', { className: 'link-list' }, ...a.people.map((p) => el('li', {},
      el('div', {}, p.name, ...(p.owner || p.you ? [el('span', { className: 'activity-tag', textContent: [p.owner && 'owner', p.you && 'you'].filter(Boolean).join(', ') })] : []),
        el('small', { textContent: `Last viewed ${when(p.last_viewed_at)}` })),
      el('span', { className: 'activity-views', textContent: count(p.views, 'view') })))));
    if (a.more_people) parts.push(meta(`and ${a.more_people.toLocaleString()} more`));
  } else parts.push(meta(a.views ? 'No names were recorded for the views so far.' : 'Nobody has opened it yet.'));
  if (a.guests) parts.push(meta(`${count(a.guests, 'viewer')} ${a.guests === 1 ? 'has' : 'have'} no name here. They weren’t signed in, or names weren’t being recorded. Someone like that is counted again each day they come back.`));
  if (!a.track_people) {
    parts.push(el('p', { className: 'meta' }, 'This server isn’t recording who opens pages. An admin can turn that on with ',
      el('code', { textContent: 'html-server config track-people on' }), '.'));
  }
  return parts;
}

async function open(slug, title) {
  if (document.querySelector('dialog.activity-dialog')) return;
  const body = el('div', { ariaLive: 'polite' }, meta('Loading…'));
  const dialog = el('dialog', { className: 'move-dialog link-dialog activity-dialog' },
    el('h2', { id: 'activity-title', textContent: 'Activity' }), meta(title), body,
    el('div', { className: 'move-buttons' }, el('button', { type: 'button', textContent: 'Close', onclick: () => dialog.close() })));
  dialog.setAttribute('aria-labelledby', 'activity-title');
  // Another account may see less.
  const unsubscribe = auth.subscribe(() => dialog.close());
  dialog.addEventListener('close', () => { unsubscribe(); dialog.remove(); });
  document.body.append(dialog);
  dialog.showModal();
  try {
    const r = await auth.request(`/api/artifacts/${encodePath(slug)}/activity`);
    const data = r.headers.get('Content-Type')?.includes('json') ? await r.json() : null;
    if (!r.ok) throw new Error(data?.error || r.statusText);
    body.replaceChildren(...content(data));
  } catch (e) { body.replaceChildren(el('p', { className: 'move-error', textContent: e.message })); }
}

document.addEventListener('click', (e) => {
  const button = e.target.closest('[data-activity]');
  if (button) open(button.dataset.activity, button.dataset.title || document.title);
});
