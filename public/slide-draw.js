// Draws one slide of a deck. Put into every deck (types/slides.html, by src/types.js) and
// imported by the slide editor (deck-edit.js), so both draw the same slide. Everything from
// the content goes in as text, never as markup. data-path says which part of the content an
// element shows: "title", "bullets.2", "table.rows.0.1".
export const okImage = (src) => /^(https?:\/\/|data:image\/(png|jpeg|gif|webp|avif);|\/assets\/)/i.test(src);

/** The deck's slides: its title is the first, then those in its content. */
export const deckSlides = (deck) => [{ title: deck.title, subtitle: deck.subtitle, author: deck.author, date: deck.date }, ...(deck.slides ?? [])];

/** `editing`: draw parts that are there but still empty, so there is somewhere to type. */
export function drawSlide(s, i, total, { editing = false } = {}) {
  const has = (v) => (editing ? v != null : !!v);
  const some = (list) => (editing ? !!list : !!list?.length);
  const el = (tag, cls, text, path) => {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    if (path) e.dataset.path = path;
    return e;
  };
  const bullets = (items, path) => { const ul = el('ul'); items.forEach((b, k) => ul.append(el('li', '', b, `${path}.${k}`))); return ul; };
  const sec = el('section', 'slide');
  sec.setAttribute('aria-roledescription', 'slide');
  sec.setAttribute('aria-label', `Slide ${i + 1} of ${total}${s.title ? `: ${s.title}` : ''}`);
  if (has(s.kicker)) sec.append(el('p', 'kicker', s.kicker, 'kicker'));
  if (has(s.stat)) sec.append(el('p', 'stat', s.stat, 'stat'));
  if (has(s.title)) sec.append(el(i === 0 ? 'h1' : 'h2', '', s.title, 'title'));
  if (has(s.subtitle)) sec.append(el('p', 'sub', s.subtitle, 'subtitle'));
  if (has(s.author) || has(s.date)) {
    const by = el('p', 'byline');
    if (has(s.author)) by.append(el('span', '', s.author, 'author'));
    if (has(s.author) && has(s.date)) by.append(' · ');
    if (has(s.date)) by.append(el('span', '', s.date, 'date'));
    sec.append(by);
  }
  if (has(s.quote)) sec.append(el('blockquote', '', s.quote, 'quote'));
  if (has(s.source)) { const p = el('p', 'source', '— '); p.append(el('span', '', s.source, 'source')); sec.append(p); }
  if (has(s.text)) sec.append(el('p', 'text', s.text, 'text'));
  if (some(s.bullets)) sec.append(bullets(s.bullets, 'bullets'));
  if (some(s.columns)) {
    const cols = el('div', 'cols');
    s.columns.forEach((c, k) => {
      const col = el('div');
      if (has(c.title)) col.append(el('h3', '', c.title, `columns.${k}.title`));
      if (has(c.text)) col.append(el('p', '', c.text, `columns.${k}.text`));
      if (some(c.bullets)) col.append(bullets(c.bullets, `columns.${k}.bullets`));
      cols.append(col);
    });
    sec.append(cols);
  }
  if (has(s.code)) sec.append(el('pre', '', s.code, 'code'));
  if (s.table) {
    const { columns, rows } = s.table;
    const t = el('table'), head = el('tr');
    const numeric = columns.map((_, c) => rows.length > 0 && rows.every((r) => typeof r[c] === 'number'));
    columns.forEach((c, k) => head.append(el('th', numeric[k] ? 'num' : '', c, `table.columns.${k}`)));
    t.append(el('thead')); t.tHead.append(head);
    const body = el('tbody');
    rows.forEach((r, n) => {
      const tr = el('tr');
      columns.forEach((_, k) => tr.append(el('td', numeric[k] ? 'num' : '', r[k] == null ? '' : typeof r[k] === 'number' ? r[k].toLocaleString('en-US', { maximumFractionDigits: 20 }) : r[k], `table.rows.${n}.${k}`)));
      body.append(tr);
    });
    t.append(body); sec.append(t);
  }
  if (s.image && okImage(s.image.src)) {
    const f = el('figure'), img = el('img');
    img.src = s.image.src; img.alt = s.image.alt;
    f.append(img);
    if (has(s.image.caption)) f.append(el('figcaption', '', s.image.caption, 'image.caption'));
    sec.append(f);
  }
  sec.append(el('span', 'n', `${i + 1} / ${total}`));
  return sec;
}
