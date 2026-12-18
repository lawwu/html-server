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

// A complete public catalog has its own edge array. A change to visibility,
// metadata or links replaces that array, even when the graph has no edges.
// Only the view counts are live. Compare them with the Store's current counts.
const responses = new WeakMap();
export function encodePublicGraph(graph) {
  const { edges, nodes } = graph;
  if (graph.focus != null || !nodes.length) return Buffer.from(JSON.stringify(graph) + '\n');
  const last = responses.get(edges);
  const parts = [last?.parts[0] ?? Buffer.from('{"focus":null,"edges":' + JSON.stringify(edges) + ',"nodes":[')];
  let changed = false;
  for (let i = 0; i < nodes.length; i += 128) {
    const end = Math.min(i + 128, nodes.length);
    let same = !!last;
    for (let j = i; same && j < end; j++) same = last.views[j] === nodes[j].views;
    if (same) parts.push(last.parts[parts.length]);
    else {
      const rows = JSON.stringify(nodes.slice(i, end)).slice(1, -1);
      parts.push(Buffer.from(rows + (end === nodes.length ? ']}\n' : ',')));
      changed = true;
    }
  }
  if (!changed) return last.body;
  const body = Buffer.concat(parts);
  if (body.length <= 3 * 1024 * 1024) {
    // All slices must point into the new body. Otherwise each unchanged
    // group could keep a different previous response alive.
    let offset = 0;
    for (let i = 0; i < parts.length; i++) {
      const end = offset + parts[i].length;
      parts[i] = body.subarray(offset, end);
      offset = end;
    }
    responses.set(edges, { body, parts, views: nodes.map(n => n.views) });
  } else responses.delete(edges);
  return body;
}
