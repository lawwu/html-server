// The server decides whether a page opts in. Review also hears declarations
// from untrusted frames, so check the same grammar before showing its button.
export function validViewSpec(spec) {
  return typeof spec === 'string' && /^[a-z][\w-]{0,39}(?:,[a-z][\w-]{0,39}){0,15}$/i.test(spec);
}

export function viewHash(spec, hash) {
  if (!validViewSpec(spec) || typeof hash !== 'string' || !hash.startsWith('#') || hash.length > 2048) return '';
  if (spec === 'anchor') return /^#[\w.-]{1,160}$/.test(hash) ? hash : '';
  const params = new URLSearchParams(hash.slice(1)), result = new URLSearchParams();
  for (const key of spec.split(',')) {
    const values = params.getAll(key);
    if (values.length === 1 && /^[\w.-]{1,160}$/.test(values[0])) result.set(key, values[0]);
  }
  return result.size ? '#' + result : '';
}
