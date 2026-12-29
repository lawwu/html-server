// Keep the expected public catalog independent of the server's type registry.
export const BUILTIN_TYPE_NAMES = ['dashboard', 'sheet', 'slides', 'sql', 'trace', 'whiteboard'];

// A small user-defined page type for the tests: a weekly report, its template and definition.
export const REPORT_TEMPLATE = `<!doctype html>
<html><head><meta charset="utf-8"><title>{{title}}</title>
<meta name="description" content="{{description}}">
<meta name="category" content="{{category}}">
<meta name="html-server-type" content="{{type}}">
</head><body><h1 id="t"></h1><ul id="items"></ul>
<script type="application/json" id="page-content">{{content}}</script>
<script>
const c = JSON.parse(document.getElementById('page-content').textContent);
document.getElementById('t').textContent = c.title;
for (const i of c.items) document.getElementById('items').append(Object.assign(document.createElement('li'), { textContent: i }));
</script></body></html>`;

export const REPORT_DEFINITION = {
  title: 'Weekly report',
  description: 'What shipped this week, one line each.',
  schema: {
    type: 'object', required: ['title', 'items'],
    properties: { title: { type: 'string', maxLength: 200 }, description: { type: 'string' }, items: { type: 'array', items: { type: 'string' } } },
  },
  example: { title: 'Week 47', items: ['Search is fuzzy now', 'Teams'] },
};

/** The definition at version 2: items become objects, so v1 content no longer follows it. */
export const REPORT_DEFINITION_V2 = {
  ...REPORT_DEFINITION,
  schema: {
    type: 'object', required: ['title', 'items'],
    properties: {
      title: { type: 'string' }, description: { type: 'string' },
      items: { type: 'array', items: { type: 'object', required: ['what'], properties: { what: { type: 'string' }, who: { type: 'string' } } } },
    },
  },
  example: { title: 'Week 48', items: [{ what: 'Page types of your own', who: 'lw' }] },
};
export const REPORT_TEMPLATE_V2 = REPORT_TEMPLATE.replace('textContent: i }', 'textContent: `${i.what}${i.who ? ` (${i.who})` : \'\'}` }');
