// A deck's content as the slide editor changes it. No DOM, so it is tested on its own.

/** The value at a path such as "columns.0.bullets.2". */
export const getPath = (object, path) => path.split('.').reduce((o, key) => o?.[key], object);

export function setPath(object, path, value) {
  const keys = path.split('.'), last = keys.pop();
  keys.reduce((o, key) => o[key], object)[last] = value;
}

/** What a table cell holds: a number where one was typed (1,200 or -3.5), else its text. */
export function typedCell(text) {
  const plain = /^-?\d{1,3}(,\d{3})+(\.\d+)?$/.test(text) ? text.replaceAll(',', '') : text;
  // Only where the number says exactly what was typed: 007 and 1.50 stay text.
  return /^-?\d+(\.\d+)?$/.test(plain) && String(Number(plain)) === plain ? Number(plain) : text;
}

const blank = (v) => typeof v === 'string' && !v.trim();
function tidy(part, keys) {
  for (const key of keys) if (blank(part[key])) delete part[key];
  if (part.bullets) {
    part.bullets = part.bullets.filter((b) => !blank(b));
    if (!part.bullets.length) delete part.bullets;
  }
  return part;
}

/** The deck to publish: without the parts that were added and never filled in. */
export function cleanDeck(deck, okImage = () => true) {
  const out = tidy(structuredClone(deck), ['subtitle', 'author', 'date', 'description', 'category']);
  if (blank(out.title ?? '')) out.title = 'Untitled deck';
  for (const s of out.slides) {
    tidy(s, ['kicker', 'title', 'subtitle', 'text', 'quote', 'source', 'stat', 'code', 'notes']);
    if (s.columns) {
      s.columns.forEach((c) => tidy(c, ['title', 'text']));
      if (s.columns.every((c) => !Object.keys(c).length)) delete s.columns;
    }
    if (s.table && [...s.table.columns, ...s.table.rows.flat()].every(blank)) delete s.table;
    if (s.image) {
      if (!okImage(s.image.src)) delete s.image;
      else if (blank(s.image.caption)) delete s.image.caption;
    }
  }
  return out;
}
