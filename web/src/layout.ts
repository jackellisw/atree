import type { Graph, Node, NodeId } from "../../src/schema.js";

/** Every card is one size, so each tree is a grid: one row per level, one column per piece. */
export const CARD = { width: 184, height: 112 };
export const GAP = { x: 16, y: 56, tree: 56 };
export const PITCH = CARD.height + GAP.y;
const CORNER = { tree: 8, hook: 10 };
const PORT = { first: 22, step: 12 };
/** How far below its source and above its target a hooked dashed line runs: inside the gap, clear of the tree lines at its middle. */
const RUN = 12;

export type Point = { x: number; y: number };

/**
 * parent: a head to the first piece of one of its columns.
 * step: a piece to the sibling stacked under it, which waits on it ("do this, then this").
 * depends: any other wait, drawn as a dashed curve that never moves a card.
 */
export type LinkKind = "parent" | "step" | "depends";
export type Link = { id: string; kind: LinkKind; source: NodeId; target: NodeId; d: string };

/** `positions` holds each card's top-left corner. Parent and step links form the tree; depends links do not. */
export type Plan = { positions: Map<NodeId, Point>; links: Link[] };

export function rootOf(graph: Graph, id: NodeId): NodeId {
  const byId = new Map(graph.nodes.map((n) => [n.id, n]));
  let n = byId.get(id)!;
  while (n.parent !== null) n = byId.get(n.parent)!;
  return n.id;
}

export function roots(graph: Graph): Node[] {
  return graph.nodes.filter((n) => n.parent === null);
}

/**
 * The sibling thread each piece stacks under, if it waits on one. With several, the one latest in
 * their column, so the column reads top to bottom in the order the work happens. Roots never stack.
 */
function stackedUnder(graph: Graph): Map<NodeId, NodeId> {
  const byId = new Map(graph.nodes.map((n) => [n.id, n]));
  const earlier = (n: Node) =>
    n.parent === null ? [] : n.depends_on.filter((d) => byId.get(d)!.parent === n.parent && byId.get(d)!.kind === "thread");
  const rank = new Map<NodeId, number>();
  const rankOf = (id: NodeId): number => {
    const known = rank.get(id);
    if (known !== undefined) return known;
    const r = Math.max(-1, ...earlier(byId.get(id)!).map(rankOf)) + 1;
    rank.set(id, r);
    return r;
  };
  const under = new Map<NodeId, NodeId>();
  for (const n of graph.nodes) {
    const options = earlier(n);
    if (options.length > 0) under.set(n.id, options.reduce((best, d) => (rankOf(d) > rankOf(best) ? d : best)));
  }
  return under;
}

/** A subtree laid out around its root: each card's centre and depth, and the subtree's left and right edge per depth. */
type Shape = { at: Map<NodeId, { x: number; depth: number }>; left: number[]; right: number[] };

/** Reingold–Tilford: pack child subtrees left to right as close as their contours allow, then centre the parent over them. */
function tidy(id: NodeId, below: Map<NodeId | null, NodeId[]>): Shape {
  const half = CARD.width / 2;
  const kids = (below.get(id) ?? []).map((k) => tidy(k, below));
  if (kids.length === 0) return { at: new Map([[id, { x: 0, depth: 0 }]]), left: [-half], right: [half] };
  const offsets: number[] = [];
  const left: number[] = [];
  const right: number[] = [];
  for (const k of kids) {
    let dx = 0;
    if (offsets.length > 0) {
      dx = -Infinity;
      for (let d = 0; d < Math.min(right.length, k.left.length); d++) dx = Math.max(dx, right[d]! - k.left[d]! + GAP.x);
    }
    offsets.push(dx);
    k.left.forEach((l, d) => {
      if (d >= left.length) left[d] = l + dx;
      right[d] = k.right[d]! + dx;
    });
  }
  const centre = (offsets[0]! + offsets[offsets.length - 1]!) / 2;
  const at = new Map([[id, { x: 0, depth: 0 }]]);
  kids.forEach((k, i) => {
    for (const [kid, p] of k.at) at.set(kid, { x: p.x + offsets[i]! - centre, depth: p.depth + 1 });
  });
  return { at, left: [-half, ...left.map((l) => l - centre)], right: [half, ...right.map((r) => r - centre)] };
}

/**
 * Lays the plan out as a forest: one tidy tree per root, side by side in graph order. A card's place comes from
 * its parent and the sibling it stacks under, never from any other dependency.
 */
export function layout(graph: Graph): Plan {
  const under = stackedUnder(graph);
  const below = new Map<NodeId | null, NodeId[]>();
  for (const n of graph.nodes) {
    const up = under.get(n.id) ?? n.parent;
    below.set(up, [...(below.get(up) ?? []), n.id]);
  }

  const positions = new Map<NodeId, Point>();
  let edge = 0;
  for (const root of below.get(null) ?? []) {
    const shape = tidy(root, below);
    const from = Math.min(...shape.left);
    for (const [id, p] of shape.at) positions.set(id, { x: edge - from + p.x - CARD.width / 2, y: p.depth * PITCH });
    edge += Math.max(...shape.right) - from + GAP.tree;
  }

  const centre = (id: NodeId) => positions.get(id)!.x + CARD.width / 2;
  const top = (id: NodeId) => positions.get(id)!.y;
  const links: Link[] = [];
  const waits: { source: NodeId; target: NodeId }[] = [];
  for (const n of graph.nodes) {
    const prior = under.get(n.id);
    const up = prior ?? n.parent;
    if (up !== null) {
      const from = { x: centre(up), y: top(up) + CARD.height };
      const kind = prior ? "step" : "parent";
      links.push({ id: `${kind}:${up}:${n.id}`, kind, source: up, target: n.id, d: elbow(from, { x: centre(n.id), y: top(n.id) }) });
    }
    const column = new Set<NodeId>();
    for (let p = prior; p !== undefined; p = under.get(p)) column.add(p);
    for (const d of n.depends_on) if (!column.has(d)) waits.push({ source: d, target: n.id });
  }

  const outPort = ports(waits, (w) => w.source, (w) => w.target, centre);
  const inPort = ports(waits, (w) => w.target, (w) => w.source, centre);
  const lanes = new Map<NodeId, number>();
  for (const w of waits) {
    const from = { x: outPort.get(w)!, y: top(w.source) + CARD.height };
    const to = { x: inPort.get(w)!, y: top(w.target) };
    let d: string;
    if (to.y - from.y === GAP.y) d = swoop(from, to);
    else {
      const side = centre(w.source) < centre(w.target) ? -1 : 1;
      const key = `${w.target}${side}`;
      const used = lanes.get(key as NodeId) ?? 0;
      lanes.set(key as NodeId, used + 1);
      const lane = centre(w.target) + side * (CARD.width / 2 + GAP.x / 2 - 3 + 6 * (used % 2 === 0 ? used / 2 : -(used + 1) / 2));
      d = hook(from, to, lane);
    }
    links.push({ id: `depends:${w.source}:${w.target}`, kind: "depends", ...w, d });
  }
  return { positions, links };
}

/**
 * Where each dashed link meets a card: off its centre, which tree lines use, on the side facing the other end,
 * fanned out so two links never share a point.
 */
function ports<W>(waits: W[], at: (w: W) => NodeId, other: (w: W) => NodeId, centre: (id: NodeId) => number): Map<W, number> {
  const x = new Map<W, number>();
  const byCard = new Map<NodeId, W[]>();
  for (const w of waits) byCard.set(at(w), [...(byCard.get(at(w)) ?? []), w]);
  for (const [id, ws] of byCard) {
    const c = centre(id);
    const sorted = [...ws].sort((a, b) => centre(other(a)) - centre(other(b)));
    const leftward = sorted.filter((w) => centre(other(w)) < c);
    const rightward = sorted.filter((w) => centre(other(w)) >= c);
    leftward.forEach((w, i) => x.set(w, c - PORT.first - PORT.step * (leftward.length - 1 - i)));
    rightward.forEach((w, i) => x.set(w, c + PORT.first + PORT.step * i));
  }
  return x;
}

/** Straight down, or down to the gap between rows, across with rounded corners, and down again. */
function elbow(from: Point, to: Point): string {
  if (Math.abs(to.x - from.x) < 0.5) return `M ${from.x} ${from.y} L ${to.x} ${to.y}`;
  const mid = (from.y + to.y) / 2;
  return rounded([from, { x: from.x, y: mid }, { x: to.x, y: mid }, to], CORNER.tree);
}

/** A smooth curve from the bottom of one card down to the top of a card in the next row. */
function swoop(from: Point, to: Point): string {
  const bend = (to.y - from.y) / 2;
  return `M ${from.x} ${from.y} C ${from.x} ${from.y + bend} ${to.x} ${to.y - bend} ${to.x} ${to.y}`;
}

/**
 * A dashed line to a card that is not in the next row down: under its source, across to a lane in the gap beside
 * the target, up or down that lane, and over into the target's top. It never runs along a row of cards.
 */
function hook(from: Point, to: Point, lane: number): string {
  const below = from.y + RUN;
  const above = to.y - RUN;
  return rounded([from, { x: from.x, y: below }, { x: lane, y: below }, { x: lane, y: above }, { x: to.x, y: above }, to], CORNER.hook);
}

/** An orthogonal polyline with its corners rounded. */
function rounded(points: Point[], radius: number): string {
  const last = points.length - 1;
  let d = `M ${points[0]!.x} ${points[0]!.y}`;
  for (let i = 1; i < last; i++) {
    const [a, b, c] = [points[i - 1]!, points[i]!, points[i + 1]!];
    const ab = Math.hypot(b.x - a.x, b.y - a.y);
    const bc = Math.hypot(c.x - b.x, c.y - b.y);
    const r = Math.min(radius, i === 1 ? ab : ab / 2, i === last - 1 ? bc : bc / 2);
    if (r < 0.5) {
      d += ` L ${b.x} ${b.y}`;
      continue;
    }
    const p = { x: b.x + ((a.x - b.x) * r) / ab, y: b.y + ((a.y - b.y) * r) / ab };
    const q = { x: b.x + ((c.x - b.x) * r) / bc, y: b.y + ((c.y - b.y) * r) / bc };
    d += ` L ${p.x} ${p.y} Q ${b.x} ${b.y} ${q.x} ${q.y}`;
  }
  return `${d} L ${points[last]!.x} ${points[last]!.y}`;
}
