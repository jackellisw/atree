import type { Graph, Node, NodeId } from "../../src/schema.js";

export const NODE = { width: 208, height: 76 };
const GAP = { x: 18, y: 56, tree: 72 };
const LANE = 10;

export type Point = { x: number; y: number };
export type Link = { id: string; source: NodeId; target: NodeId; kind: "parent" | "depends" };
export type Plan = { positions: Map<NodeId, Point>; paths: Map<string, Point[]> };

export function rootOf(graph: Graph, id: NodeId): NodeId {
  const byId = new Map(graph.nodes.map((n) => [n.id, n]));
  let n = byId.get(id)!;
  while (n.parent !== null) n = byId.get(n.parent)!;
  return n.id;
}

export function roots(graph: Graph): Node[] {
  return graph.nodes.filter((n) => n.parent === null);
}

function placedBelow(n: Node): NodeId[] {
  const parent = n.parent === null ? [] : [n.parent];
  return n.kind === "thread" ? [...parent, ...n.depends_on] : parent;
}

type Item = { id: string; width: number; above: Set<string>; below: Set<string> };

export function layout(graph: Graph): Plan {
  const byId = new Map(graph.nodes.map((n) => [n.id, n]));
  const depth = new Map<NodeId, number>();
  const depthOf = (id: NodeId): number => {
    const known = depth.get(id);
    if (known !== undefined) return known;
    const n = byId.get(id)!;
    const d = Math.max(0, ...placedBelow(n).map((a) => depthOf(a) + 1));
    depth.set(id, d);
    return d;
  };
  const all = links(graph);
  const row = new Map<string, number>(graph.nodes.map((n) => [n.id, depthOf(n.id)]));
  const lanes = new Map<string, string[]>();
  const centre = new Map<string, number>();
  let left = 0;

  for (const root of roots(graph)) {
    const tree = new Set(graph.nodes.filter((n) => rootOf(graph, n.id) === root.id).map((n) => n.id));
    const items = new Map<string, Item>();
    const add = (id: string, width: number) => items.set(id, { id, width, above: new Set(), below: new Set() });
    for (const id of tree) add(id, NODE.width);
    for (const l of all.filter((l) => tree.has(l.source) && tree.has(l.target))) {
      const chain: string[] = [];
      for (let d = row.get(l.source)! + 1; d < row.get(l.target)!; d++) {
        const id = `${l.source}>${l.kind}@${d}`;
        if (!items.has(id)) add(id, LANE);
        row.set(id, d);
        chain.push(id);
      }
      lanes.set(l.id, chain);
      [l.source, ...chain, l.target].reduce((upper, lower) => {
        items.get(upper)!.below.add(lower);
        items.get(lower)!.above.add(upper);
        return lower;
      });
    }

    const rows: Item[][] = [];
    for (const it of items.values()) (rows[row.get(it.id)!] ??= []).push(it);
    const filled = rows.filter(Boolean);
    const offset = new Map<string, number>();
    const place = (r: Item[]): number => {
      const span = r.reduce((sum, it) => sum + it.width, 0) + GAP.x * (r.length - 1);
      let x = -span / 2;
      for (const it of r) {
        offset.set(it.id, x + it.width / 2);
        x += it.width + GAP.x;
      }
      return span;
    };
    const sweep = (order: Item[][], sides: ("above" | "below")[]) => {
      for (const r of order) {
        const near = (it: Item) => sides.flatMap((side) => [...it[side]].flatMap((n) => offset.get(n) ?? []));
        const key = new Map(r.map((it) => [it.id, mean(near(it)) ?? offset.get(it.id)!]));
        r.sort((a, b) => key.get(a.id)! - key.get(b.id)!);
        place(r);
      }
    };
    filled.forEach(place);
    sweep(filled, ["above"]);
    sweep([...filled].reverse(), ["below"]);
    sweep(filled, ["above", "below"]);

    const width = Math.max(...filled.map(place));
    for (const [id, x] of offset) centre.set(id, left + width / 2 + x);
    left += width + GAP.tree;
  }

  const pitch = NODE.height + GAP.y;
  const positions = new Map(graph.nodes.map((n) => [n.id, { x: centre.get(n.id)! - NODE.width / 2, y: row.get(n.id)! * pitch }]));
  const paths = new Map(
    all.map((l) => {
      const through = (lanes.get(l.id) ?? []).flatMap((id) => [
        { x: centre.get(id)!, y: row.get(id)! * pitch },
        { x: centre.get(id)!, y: row.get(id)! * pitch + NODE.height },
      ]);
      const start = { x: centre.get(l.source)!, y: row.get(l.source)! * pitch + NODE.height };
      const end = { x: centre.get(l.target)!, y: row.get(l.target)! * pitch };
      return [l.id, [start, ...through, end]];
    }),
  );
  return { positions, paths };
}

export function curve(points: Point[]): string {
  let d = `M ${points[0]!.x} ${points[0]!.y}`;
  for (let i = 1; i < points.length; i++) {
    const [p, q] = [points[i - 1]!, points[i]!];
    const bend = (q.y - p.y) / 2;
    d += p.x === q.x ? ` L ${q.x} ${q.y}` : ` C ${p.x} ${p.y + bend} ${q.x} ${q.y - bend} ${q.x} ${q.y}`;
  }
  return d;
}

export function links(graph: Graph): Link[] {
  return graph.nodes.flatMap((n) => [
    ...(n.parent === null ? [] : [{ id: `parent:${n.id}`, source: n.parent, target: n.id, kind: "parent" as const }]),
    ...n.depends_on.map((d) => ({ id: `depends:${d}:${n.id}`, source: d, target: n.id, kind: "depends" as const })),
  ]);
}

function mean(xs: number[]): number | null {
  return xs.length === 0 ? null : xs.reduce((a, b) => a + b, 0) / xs.length;
}
