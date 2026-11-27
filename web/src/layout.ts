import { type Graph, type NodeId, waitsOnMap } from "../../src/schema.js";

export const CARD = { width: 240, height: 118 };
const PITCH = { x: CARD.width + 110, y: CARD.height + 36 };

export type Point = { x: number; y: number };
export type Link = { id: string; source: NodeId; target: NodeId; kind: "parent" | "depends" };

/**
 * A left-to-right layered layout. Each node sits one column right of the furthest thing it waits
 * on, so work flows toward the heads it feeds. Within a column, nodes are ordered by the mean
 * height of their neighbours to cut crossings, and each column is centred on y = 0.
 */
export function layout(graph: Graph): Map<NodeId, Point> {
  const waitsOn = waitsOnMap(graph);
  const waiters = new Map<NodeId, NodeId[]>(graph.nodes.map((n) => [n.id, []]));
  for (const [from, targets] of waitsOn) for (const t of targets) waiters.get(t)?.push(from);

  // Longest path over "waits on". The graph is validated, so it has no cycles.
  const layer = new Map<NodeId, number>();
  const layerOf = (id: NodeId): number => {
    const known = layer.get(id);
    if (known !== undefined) return known;
    const l = 1 + Math.max(-1, ...(waitsOn.get(id) ?? []).map(layerOf));
    layer.set(id, l);
    return l;
  };
  const columns: NodeId[][] = [];
  for (const n of graph.nodes) (columns[layerOf(n.id)] ??= []).push(n.id);

  const row = new Map<NodeId, number>();
  const place = (column: NodeId[]) => column.forEach((id, i) => row.set(id, i - (column.length - 1) / 2));
  columns.forEach(place);

  // Barycentre sweeps: right to left by waiters, then left to right by what each node waits on.
  const sweep = (order: NodeId[][], neighbours: Map<NodeId, NodeId[]>) => {
    for (const column of order) {
      const key = new Map(column.map((id) => [id, mean((neighbours.get(id) ?? []).map((n) => row.get(n)!)) ?? row.get(id)!]));
      column.sort((a, b) => key.get(a)! - key.get(b)!);
      place(column);
    }
  };
  sweep([...columns].reverse(), waiters);
  sweep(columns, waitsOn);

  return new Map(graph.nodes.map((n) => [n.id, { x: layer.get(n.id)! * PITCH.x, y: row.get(n.id)! * PITCH.y }]));
}

/** Solid links from a child to its head, dashed links from a dependency to the node that waits on it. */
export function links(graph: Graph): Link[] {
  return graph.nodes.flatMap((n) => [
    ...(n.parent === null ? [] : [{ id: `parent:${n.id}`, source: n.id, target: n.parent, kind: "parent" as const }]),
    ...n.depends_on.map((d) => ({ id: `depends:${d}:${n.id}`, source: d, target: n.id, kind: "depends" as const })),
  ]);
}

function mean(xs: number[]): number | null {
  return xs.length === 0 ? null : xs.reduce((a, b) => a + b, 0) / xs.length;
}
