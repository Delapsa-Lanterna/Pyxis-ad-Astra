import assert from 'node:assert/strict';
import { test } from 'node:test';
import { dependencyPositions } from '../src/report-layout.mjs';

test('directed layout computes individual node coordinates from dependencies and keeps cyclic nodes distinct', () => {
  const view = {
    nodes: ['top', 'middle', 'base'].map((id) => ({ id, label: id })),
    edges: [
      { source: 'top', target: 'middle', count: 1 },
      { source: 'middle', target: 'base', count: 1 },
    ],
  };
  const graph = { ...view, edges: view.edges.map((edge) => ({ ...edge, kinds: { fixture: edge.count } })) };
  const positions = dependencyPositions(graph);
  const top = positions.get('top'),
    middle = positions.get('middle'),
    base = positions.get('base');
  assert.ok(top && middle && base);
  assert.ok(top.y < middle.y);
  assert.ok(middle.y < base.y);
  const cycle = dependencyPositions({
    ...graph,
    edges: [...graph.edges, { source: 'base', target: 'top', count: 1, kinds: { fixture: 1 } }],
  });
  assert.equal(cycle.size, 3);
  assert.equal(new Set([...cycle.values()].map(({ x, y }) => `${x},${y}`)).size, 3);
  assert.ok([...cycle.values()].every(({ x, y }) => Number.isFinite(x) && Number.isFinite(y)));
});
