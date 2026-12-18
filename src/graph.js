// Each graph is already filtered for a single viewer. Build the index lazily,
// and let it go when the Store discards that snapshot. Keep original node and
// edge order even for small two-way neighborhoods and reciprocal links.
const indexes = new WeakMap();
export function graphIndex(nodes, edges) {
  const cached = indexes.get(nodes);
  if (cached?.edges === edges) return cached;
  const byId = new Map(), bySlug = new Map();
  nodes.forEach((n, i) => {
    byId.set(n.id, { i, incident: [] });
    bySlug.set(n.slug, n);
  });
  edges.forEach(({ source, target }, i) => {
    byId.get(source)?.incident.push(i);
    byId.get(target)?.incident.push(i);
  });

  function around(focus, depth) {
    const keep = new Set([focus]);
    let frontier = [focus];
    for (let d = 0; d < depth && frontier.length; d++) {
      const next = [];
      for (const id of frontier) {
        for (const i of byId.get(id)?.incident ?? []) {
          const { source, target } = edges[i];
          const other = source === id ? target : source;
          if (!keep.has(other)) { keep.add(other); next.push(other); }
        }
      }
      frontier = next;
    }
    if (keep.size * 4 > nodes.length) return nodes.filter(n => keep.has(n.id));
    return [...keep].map(id => byId.get(id)?.i).filter(i => i != null).sort((a, b) => a - b).map(i => nodes[i]);
  }

  function within(keep) {
    if (keep.size * 4 > nodes.length) return edges.filter(e => keep.has(e.source) && keep.has(e.target));
    const rows = [];
    for (const id of keep.keys()) {
      for (const i of byId.get(id)?.incident ?? []) {
        const e = edges[i];
        if (e.source === id && keep.has(e.target)) rows.push(i);
      }
    }
    return rows.sort((a, b) => a - b).map(i => edges[i]);
  }
  function incoming(id) {
    const rows = [];
    for (const i of byId.get(id)?.incident ?? []) {
      const edge = edges[i];
      if (edge.target === id) rows.push(nodes[byId.get(edge.source).i]);
    }
    return rows;
  }

  const index = { edges, bySlug, around, within, incoming };
  indexes.set(nodes, index);
  return index;
}
