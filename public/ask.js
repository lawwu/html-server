// The site's own question before a change that is hard to take back, in place of the
// browser's confirm(): what changes, what follows from it, and a button that names it.
const element = (tag, props, ...children) => { const el = Object.assign(document.createElement(tag), props); el.append(...children); return el; };

/** Resolves to whether they chose `action`. `from` and `to` (optional) show the change; `points` say what it means. */
export function ask({ title, from, to, points = [], action }) {
  return new Promise((resolve) => {
    const dialog = element('dialog', { className: 'move-dialog ask-dialog' });
    dialog.setAttribute('aria-labelledby', 'ask-title');
    dialog.setAttribute('aria-describedby', 'ask-body');
    const body = element('div', { id: 'ask-body' });
    if (from && to) {
      body.append(element('p', { className: 'ask-change' }, element('span', { textContent: from }),
        element('span', { className: 'ask-arrow', textContent: '→', ariaHidden: 'true' }), element('span', { className: 'sr-only', textContent: ' to ' }),
        element('strong', { textContent: to })));
    }
    body.append(element('ul', {}, ...points.map((textContent) => element('li', { textContent }))));
    dialog.append(element('form', { method: 'dialog' },
      element('div', { className: 'dialog-fields' }, element('h2', { id: 'ask-title', textContent: title }), body),
      element('div', { className: 'move-buttons' }, element('button', { value: '', textContent: 'Cancel', autofocus: true }),
        element('button', { value: 'yes', className: 'primary', textContent: action }))));
    dialog.addEventListener('close', () => { dialog.remove(); resolve(dialog.returnValue === 'yes'); });
    document.body.append(dialog);
    dialog.showModal();
  });
}
