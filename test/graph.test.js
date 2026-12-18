import test from 'node:test';
import assert from 'node:assert/strict';
import { repel } from '../public/repulsion.js';
import { graphBounds } from '../public/graph-paths.js';
import { encodePublicGraph } from '../src/graph.js';

const node = (x, y = 0) => ({ x, y, vx: 0, vy: 0, r: 5 });

test('graph encoding follows live counts and never mutates in-flight responses', () => {
  const nodes = Array.from({ length: 384 }, (_, id) => ({ id, title: '📈 "Paris" ]}\n', views: 0 }));
  const graph = { focus: null, edges: [{ source: 7, target: 2 }], nodes };
  const text = () => JSON.stringify(graph) + '\n';
  for (const other of [{ ...graph, focus: 1 }, { focus: null, edges: [], nodes: [] }]) {
    assert.equal(encodePublicGraph(other).toString(), JSON.stringify(other) + '\n');
  }
  const initial = text(), first = encodePublicGraph(graph);
  assert.equal(first.toString(), initial);
  assert.equal(encodePublicGraph(graph), first);
  for (const i of [0, 127, 128, 383]) {
    nodes[i].views = 10000000 + i;
    assert.equal(encodePublicGraph(graph).toString(), text());
    assert.equal(first.toString(), initial);
  }
});

test('fit uses all graph positions even past the argument limit of Math.max', () => {
  const nodes = Array(160_000).fill(node(-2, 3));
  nodes.push(node(4, -1));
  assert.deepEqual(graphBounds(nodes), { x0: -2, x1: 4, y0: -1, y1: 3 });
});

test('small graphs use exact pairs within the 300px cutoff', () => {
  const a = node(0), b = node(10), far = node(400);
  repel([a, b, far], 100);
  assert.deepEqual([a.vx, b.vx, far.vx], [-1, 1, 0]);
  assert.equal(a.vy, 0);
});

test('large graphs keep close collisions, symmetric distant forces and finite coordinates on overlap', () => {
  const a = node(-5), b = node(5), nodes = [a, b];
  for (let i = 0; i < 512; i++) nodes.push(node(i - 256, 2000), node(256 - i, -2000));
  repel(nodes, 100);
  assert.ok(Math.abs(a.vx + 1) < 0.01);
  assert.ok(Math.abs(b.vx - 1) < 0.01);
  const near = node(0);
  repel([near, ...nodes.slice(2)], 100);
  assert.equal(near.vx, 0);
  assert.equal(near.vy, 0);
  const same = Array.from({ length: 500 }, () => node(0));
  repel(same, 100);
  assert.ok(same.every(n => Number.isFinite(n.vx) && Number.isFinite(n.vy)));
});

test('large graph forces stay close to exact pairs and conserve net momentum', () => {
  const points = Array.from({ length: 900 }, (_, i) => {
    const radius = 13 * Math.sqrt(i + 1), angle = i * 2.39996;
    return node(radius * Math.cos(angle), radius * Math.sin(angle));
  });
  const actual = points.map(p => ({ ...p }));
  repel(actual, 1500);
  let error = 0, total = 0, driftX = 0, driftY = 0;
  for (const p of actual) {
    let fx = 0, fy = 0;
    for (const q of points) {
      const x = p.x - q.x, y = p.y - q.y;
      const d = Math.sqrt(x * x + y * y);
      if (!d || d > 300) continue;
      fx += x * 1500 / (d ** 3);
      fy += y * 1500 / (d ** 3);
    }
    driftX += p.vx; driftY += p.vy;
    error += (fx - p.vx) ** 2 + (fy - p.vy) ** 2;
    total += fx ** 2 + fy ** 2;
  }
  assert.ok(Math.sqrt(error / total) < 0.03);
  assert.ok(Math.hypot(driftX, driftY) < 1e-7);
});
