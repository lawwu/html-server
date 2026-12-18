// Avoid temporary coordinate arrays and a function argument per point.
export function graphBounds(nodes) {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const { x, y } of nodes) {
    x0 = Math.min(x0, x); x1 = Math.max(x1, x);
    y0 = Math.min(y0, y); y1 = Math.max(y1, y);
  }
  return { x0, x1, y0, y1 };
}

// A path per paint style makes the browser tessellate a very large shape.
// Small batches keep paint cheap without a DOM element per line or arrow.
export function edgePath(parent, kind) {
  const paths = [];
  let used = 0, count = 0, d = '';
  function flush() {
    if (!count) return;
    if (!paths[used]) {
      const path = document.createElementNS(parent.namespaceURI, 'path');
      path.setAttribute('class', kind);
      parent.append(path);
      paths.push(path);
    }
    paths[used++].setAttribute('d', d);
    count = 0;
    d = '';
  }
  return {
    add(segment) {
      d += segment;
      if (++count === 96) flush();
    },
    finish() {
      flush();
      while (paths.length > used) paths.pop().remove();
      used = 0;
    },
  };
}
