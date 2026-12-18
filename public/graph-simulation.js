// Only numerical state and topology cross the worker boundary. The note
// overlay also runs this function in a sandbox, so keep it self-contained.
export function simulate(tick, settled) {
  let ready = true;
  self.onmessage = ({ data }) => {
    if (data === 'ready') { ready = true; return; }
    const { nodes, edges, layout } = data;
    let heat = data.heat;
    const links = edges.map(([s, t]) => ({ s: nodes[s], t: nodes[t] }));
    // Painting thousands of nodes competes with interaction. Let the first
    // layout reach the display before sending the next set of positions.
    const large = nodes.length > 4096;
    const interval = 300;
    let slice = large && heat > 0.9 ? 500 : interval;
    function advance() {
      const deadline = performance.now() + slice;
      slice = interval;
      while (heat > settled && performance.now() < deadline) {
        for (let i = 0; i < 2; i++) heat = tick(nodes, links, layout, heat);
      }
      // The main thread acknowledges each paint. Never queue a backlog of
      // intermediate frames if it is busy or the tab is in the background.
      if (ready || heat <= settled) {
        ready = false;
        const positions = new Float64Array(nodes.length * 4);
        let i = 0;
        for (const n of nodes) {
          positions[i++] = n.x; positions[i++] = n.y;
          positions[i++] = n.vx; positions[i++] = n.vy;
        }
        postMessage({ positions, heat }, [positions.buffer]);
      }
      if (heat > settled) setTimeout(advance, 0);
    }
    advance();
  };
}

export function layoutData(nodes, edges, heat) {
  const index = new Map(nodes.map((n, i) => [n, i]));
  return { heat,
    nodes: nodes.map(({ x, y, vx, vy }) => ({ x, y, vx, vy })),
    edges: edges.map(e => [index.get(e.s), index.get(e.t)]) };
}

export function applyPositions(nodes, positions, dx = 0, dy = 0) {
  let i = 0;
  for (const n of nodes) {
    n.x = positions[i++] + dx; n.y = positions[i++] + dy;
    n.vx = positions[i++]; n.vy = positions[i++];
  }
}
