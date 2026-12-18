// Equal-mass inverse-square repulsion for both graph views. Keep the exact
// pairwise calculation on small graphs. On large ones a quadtree groups distant
// interactions. Use exact pairs for close collisions and across the cutoff.
export function repel(nodes, strength) {
  const cutoff2 = 300 * 300;
  function pair(a, b) {
    let dx = a.x - b.x, dy = a.y - b.y, d2 = dx * dx + dy * dy;
    if (d2 > cutoff2) return;
    if (d2 < 0.01) { dx = Math.random() - 0.5; dy = Math.random() - 0.5; d2 = 0.5; }
    const d = Math.sqrt(d2);
    const f = strength / d2;
    a.vx += (dx / d) * f; a.vy += (dy / d) * f;
    b.vx -= (dx / d) * f; b.vy -= (dy / d) * f;
  }
  if (nodes.length <= 256) {
    for (let i = 0; i < nodes.length; i++) {
      for (let j = i + 1; j < nodes.length; j++) pair(nodes[i], nodes[j]);
    }
    return;
  }

  // Compare disjoint cells in pairs. Contributions from whole groups move
  // together until the final descent. Nearby pairs still collide individually.
  function add(cell, other, x, y, d2, f) {
    const force = f * other.count;
    cell.fx += x * force; cell.fy += y * force;
    // First-order variation of r / |r|^3 about this cell's centroid.
    // Keep the symmetric derivative so distant groups can spread and shear.
    cell.xx += force * (1 - 3 * x * x / d2);
    cell.xy -= force * 3 * x * y / d2;
    cell.yy += force * (1 - 3 * y * y / d2);
  }
  function between(a, b) {
    const x = Math.abs(a.cx - b.cx), y = Math.abs(a.cy - b.cy);
    const w = a.hw + b.hw, h = a.hh + b.hh;
    const nearX = Math.max(0, x - w), nearY = Math.max(0, y - h);
    if (nearX * nearX + nearY * nearY > cutoff2) return;
    const inside = (x + w) ** 2 + (y + h) ** 2 <= cutoff2;
    const dx = a.x - b.x, dy = a.y - b.y, d2 = dx * dx + dy * dy;
    // Resolve cells within two combined diagonals rather than treating
    // them as distant groups. Never approximate a possible collision.
    const near = 2 * (a.diagonal + b.diagonal);
    if (inside && d2 > near * near && d2 >= 0.01) {
      const f = strength / (d2 * Math.sqrt(d2));
      add(a, b, dx, dy, d2, f);
      add(b, a, -dx, -dy, d2, f);
    } else if (a.children && (!b.children || a.diagonal >= b.diagonal)) {
      for (const c of a.children) between(c, b);
    } else if (b.children) {
      for (const c of b.children) between(a, c);
    } else {
      for (const n of a.points) for (const m of b.points) pair(n, m);
    }
  }
  function descend(cell) {
    const { children, points } = cell;
    if (children) {
      for (let i = 0; i < children.length; i++) {
        for (let j = i + 1; j < children.length; j++) between(children[i], children[j]);
        const c = children[i], dx = c.x - cell.x, dy = c.y - cell.y;
        c.fx += cell.fx + cell.xx * dx + cell.xy * dy;
        c.fy += cell.fy + cell.xy * dx + cell.yy * dy;
        c.xx += cell.xx; c.xy += cell.xy; c.yy += cell.yy;
        descend(c);
      }
    } else for (let i = 0; i < points.length; i++) {
      const point = points[i], dx = point.x - cell.x, dy = point.y - cell.y;
      point.vx += cell.fx + cell.xx * dx + cell.xy * dy;
      point.vy += cell.fy + cell.xy * dx + cell.yy * dy;
      for (let j = i + 1; j < points.length; j++) pair(points[i], points[j]);
    }
  }
  descend(tree(nodes, 0));

  function tree(points, depth) {
    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
    let x = 0, y = 0;
    for (const n of points) {
      minX = Math.min(minX, n.x); maxX = Math.max(maxX, n.x);
      minY = Math.min(minY, n.y); maxY = Math.max(maxY, n.y);
      x += n.x; y += n.y;
    }
    const count = points.length, diagonal = Math.hypot(maxX - minX, maxY - minY);
    const cx = (minX + maxX) / 2, cy = (minY + maxY) / 2;
    let children = null;
    // Coincident points and extreme outliers must not recurse indefinitely.
    if (count > 6 && diagonal > 0.01 && depth < 24) {
      const groups = [[], [], [], []];
      for (const n of points) groups[+(n.x > cx) + 2 * (n.y > cy)].push(n);
      children = groups.filter(g => g.length).map(g => tree(g, depth + 1));
    }
    return { fx: 0, fy: 0, xx: 0, xy: 0, yy: 0, x: x / count, y: y / count, count, diagonal, children, points: children ? null : points,
      cx, cy, hw: (maxX - minX) / 2, hh: (maxY - minY) / 2 };
  }
}
