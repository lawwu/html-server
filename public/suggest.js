// Suggestions under a text field, as an ARIA combobox: arrows move, Enter or a click picks,
// Escape closes the list and nothing around it. What was typed stays until one is picked.
import { latestRequest } from './async-state.js';

/** `find(text, signal)`: the names to offer for what is typed. `input` sits in a positioned box, which the list fills. */
export function suggestions(input, { find, label }) {
  const list = document.createElement('ul'), reading = latestRequest();
  list.id = `${input.name}-suggestions`;
  list.className = 'suggestions';
  list.hidden = true;
  let timer, active = -1;
  for (const [name, value] of Object.entries({ role: 'combobox', 'aria-autocomplete': 'list', 'aria-expanded': 'false', 'aria-controls': list.id })) input.setAttribute(name, value);
  list.setAttribute('role', 'listbox');
  list.setAttribute('aria-label', label);
  input.after(list);
  function mark(at) {
    active = at;
    [...list.children].forEach((el, i) => el.setAttribute('aria-selected', String(i === at)));
    if (at < 0) input.removeAttribute('aria-activedescendant');
    else { input.setAttribute('aria-activedescendant', list.children[at].id); list.children[at].scrollIntoView({ block: 'nearest' }); }
  }
  function show(names) {
    list.replaceChildren(...names.map((name, i) => {
      const item = Object.assign(document.createElement('li'), { id: `${list.id}-${i}`, textContent: name });
      item.setAttribute('role', 'option');
      return item;
    }));
    list.hidden = !names.length;
    input.setAttribute('aria-expanded', String(names.length > 0));
    mark(-1);
  }
  function close() { clearTimeout(timer); reading.cancel(); show([]); }
  function pick(name) { input.value = name; close(); }
  input.addEventListener('input', () => {
    clearTimeout(timer);
    reading.cancel();
    const text = input.value.trim();
    if (!text) { close(); return; }
    timer = setTimeout(async () => {
      const request = reading.start();
      let names = [];
      try { names = await find(text, request.signal); } catch { /* the name can still be typed in full */ }
      if (!request.current) return;
      request.finish();
      // Nothing to add once it is typed in full.
      show(names.length === 1 && names[0] === text.toLowerCase() ? [] : names);
    }, 120);
  });
  input.addEventListener('keydown', (e) => {
    if (e.isComposing) return;
    if (e.key === 'Enter' && active < 0) { close(); return; } // submits what was typed
    if (list.hidden) return;
    const n = list.children.length;
    if (e.key === 'ArrowDown') mark((active + 1) % n);
    else if (e.key === 'ArrowUp') mark(active <= 0 ? n - 1 : active - 1);
    else if (e.key === 'Enter') pick(list.children[active].textContent);
    else if (e.key === 'Escape') close();
    else return;
    e.preventDefault();
    e.stopPropagation();
  });
  input.addEventListener('blur', close);
  list.addEventListener('pointerdown', (e) => e.preventDefault()); // keep the field focused, so the click lands
  list.addEventListener('mousedown', (e) => e.preventDefault());
  list.addEventListener('click', (e) => { const item = e.target.closest('li'); if (item) pick(item.textContent); });
}
