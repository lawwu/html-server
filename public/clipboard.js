export async function copyText(text, signal) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch { /* not allowed here: the old way */ }
  if (signal?.aborted) return false;
  const previous = document.activeElement;
  const area = Object.assign(document.createElement('textarea'), { value: text });
  area.style.cssText = 'position:fixed;opacity:0;pointer-events:none';
  (previous?.closest('dialog[open]') || document.body).append(area);
  try {
    area.select();
    return document.execCommand('copy');
  } catch { return false; }
  finally { area.remove(); previous?.focus({ preventScroll: true }); }
}
