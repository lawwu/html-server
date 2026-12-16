// Enhance the existing markup so the page still reads in its original order without JS.
const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

function sortRows(body, column, descending) {
  const rows = [...body.rows].filter((row) => !row.hasAttribute('data-sort-fixed')).map((row) => {
    const cell = row.cells[column];
    const value = (cell?.dataset.sort ?? cell?.textContent ?? '').trim();
    return { row, value };
  });
  // Compare a whole column the same way, including counts formatted with thousands separators.
  const numeric = rows.every(({ value }) => !value || /^[+-]?(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d+)?%?$/.test(value));
  if (numeric) for (const item of rows) item.number = Number(item.value.replace(/[,%]/g, ''));
  rows.sort((a, b) => {
    if (!a.value || !b.value) return Number(!a.value) - Number(!b.value); // missing values last either way
    const order = numeric ? a.number - b.number : collator.compare(a.value, b.value);
    return descending ? -order : order;
  });
  for (const { row } of rows) body.append(row);
}

export function sortableTables(root) {
  for (const table of root.querySelectorAll('table')) {
    if (table.tHead?.rows.length !== 1) continue;
    // Give consecutive reference tables their section names, including in Markdown.
    const heading = table.previousElementSibling;
    if (heading?.matches('h2[id], h3[id], h4[id]') && !table.caption && !table.matches('[aria-label], [aria-labelledby]')) {
      table.setAttribute('aria-labelledby', heading.id);
    }
    const headers = table.tHead.rows[0].cells;
    let column = 0;
    for (const header of headers) {
      const index = column;
      column += header.colSpan; // e.g. Return day spans the label and its bar
      if (!header.textContent.trim() || header.querySelector('a, button, input, select')) continue;
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'sort-column';
      button.append(...header.childNodes);
      header.append(button);
      header.addEventListener('click', () => {
        if (button.disabled) return;
        const descending = header.getAttribute('aria-sort') === 'ascending';
        for (const other of headers) other.removeAttribute('aria-sort');
        header.setAttribute('aria-sort', descending ? 'descending' : 'ascending');
        for (const body of table.tBodies) sortRows(body, index, descending);
      });
    }
  }
}

sortableTables(document);
