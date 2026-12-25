import { Graph, layout } from '@dagrejs/dagre';

/** @param {import('./model.mjs').DependencyGraph} view */
export function dependencyPositions(view) {
  const graph = new Graph();
  graph.setGraph({
    rankdir: 'TB',
    acyclicer: 'greedy',
    ranker: 'network-simplex',
    ranksep: 110,
    nodesep: 55,
    edgesep: 16,
    marginx: 30,
    marginy: 30,
  });
  graph.setDefaultEdgeLabel(() => ({}));
  for (const node of [...view.nodes].sort((a, b) => a.id.localeCompare(b.id)))
    graph.setNode(node.id, { width: Math.min(220, Math.max(100, node.label.length * 14 + 28)), height: 48 });
  for (const edge of view.edges) graph.setEdge(edge.source, edge.target, { weight: 1, minlen: 1 });
  layout(graph);
  const bottom = Math.max(0, ...graph.nodes().map((id) => graph.node(id).y));
  return new Map(
    view.nodes.map((node) => {
      const point = graph.node(node.id);
      return [
        node.id,
        {
          x: point.x,
          y: graph.outEdges(node.id)?.length ? point.y : bottom,
        },
      ];
    }),
  );
}
