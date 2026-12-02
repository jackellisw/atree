import type { Graph, Node, NodeId } from "../../src/schema.js";

/** Every card is one size, so each tree is a grid: one row per level, one column per piece. */
export const CARD = { width: 184, height: 112 };
export const GAP = { x: 16, y: 56, tree: 56 };
export const PITCH = CARD.height + GAP.y;
const CORNER = { tree: 8, wait: 10 };

export type Point = { x: number; y: number };

/**
 * parent: a head to the first piece of one of its columns.
 * step: a piece to the sibling stacked under it, which waits on it ("do this, then this").
 * depends: any other wait, routed through the gaps between cards. It never moves a card.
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
  const tree: Point[][] = [];
  const waits: Wait[] = [];
  for (const n of graph.nodes) {
    const prior = under.get(n.id);
    const up = prior ?? n.parent;
    if (up !== null) {
      const points = elbow({ x: centre(up), y: top(up) + CARD.height }, { x: centre(n.id), y: top(n.id) });
      const kind = prior ? "step" : "parent";
      tree.push(points);
      links.push({ id: `${kind}:${up}:${n.id}`, kind, source: up, target: n.id, d: rounded(points, CORNER.tree) });
    }
    const column = new Set<NodeId>();
    for (let p = prior; p !== undefined; p = under.get(p)) column.add(p);
    for (const d of n.depends_on) if (!column.has(d)) waits.push({ source: d, target: n.id });
  }

  const routes = routed(positions, tree, waits);
  waits.forEach((w, k) => links.push({ id: `depends:${w.source}:${w.target}`, kind: "depends", ...w, d: rounded(routes[k]!, CORNER.wait) }));
  return { positions, links };
}

/** Straight down, or down to the middle of the gap between rows, across, and down again. */
function elbow(from: Point, to: Point): Point[] {
  if (Math.abs(to.x - from.x) < 0.5) return [from, to];
  const mid = (from.y + to.y) / 2;
  return [from, { x: from.x, y: mid }, { x: to.x, y: mid }, to];
}

type Wait = { source: NodeId; target: NodeId };

/**
 * Where dependency lines run. Across: on tracks in the gaps between rows, kept clear of the tree lines at each gap's
 * middle. Up and down: on tracks beside cards, never closer to a card than `clear`. Each line leaves its source and
 * enters its target off centre, where tree lines do not, at one of `ports`.
 */
const TRACK = { across: [7, 14, 21], beside: [8, 20], clear: 6, ports: [-64, -32, 32, 64] };

/**
 * What a route costs: its length, plus each bend and crossing. A stretch shared with lines from the same source or
 * into the same target costs a fraction of its length, so those lines bundle onto one trunk. A stretch shared with
 * any other line costs `overlap`, so unrelated lines keep apart. Running up or down in line with a tree line in the
 * same gap costs `inLine`, as the two would read as one line.
 */
const COST = { bend: 24, crossTree: 20, crossWait: 8, overlap: 400, shared: 0.2, inLine: 60 };

/** The last plan routed. A status change redraws the graph but moves no card, so its lines are the same. */
let lastRouted: { key: string; routes: Point[][] } | null = null;

function routed(positions: Map<NodeId, Point>, tree: Point[][], waits: Wait[]): Point[][] {
  const key = JSON.stringify([[...positions], tree, waits]);
  if (lastRouted?.key !== key) lastRouted = { key, routes: route(positions, tree, waits) };
  return lastRouted.routes;
}

/**
 * Routes each dependency line through the gaps between cards, so it runs from its source card's edge to its target
 * card's edge and never through or around another card. A shortest-path search on a grid of tracks, one line at a
 * time: bundled lines first, so the lines that join them find their trunks.
 */
function route(positions: Map<NodeId, Point>, tree: Point[][], waits: Wait[]): Point[][] {
  const boxes = [...positions].map(([id, p]) => ({ id, left: p.x, right: p.x + CARD.width, top: p.y, bottom: p.y + CARD.height }));
  const unique = (vs: number[]) => [...new Set(vs.map(snap))].sort((a, b) => a - b);
  const rowTops = unique(boxes.map((b) => b.top));
  const xs = unique(
    boxes.flatMap((b) => [
      ...TRACK.beside.flatMap((e) => [b.left - e, b.right + e]),
      ...TRACK.ports.map((p) => (b.left + b.right) / 2 + p),
    ]),
  );
  const ys = unique(rowTops.flatMap((t) => TRACK.across.flatMap((e) => [t - e, t + CARD.height + e])));
  const nx = xs.length;
  const at = (i: number, j: number) => j * nx + i;
  const point = (n: number): Point => ({ x: xs[n % nx]!, y: ys[Math.floor(n / nx)]! });

  // A vertical step from ys[j] to ys[j + 1] crosses a row of cards when a row's top lies between them.
  const spans = rowTops.map((t) => boxes.filter((b) => b.top === t).map((b) => [b.left - TRACK.clear, b.right + TRACK.clear] as const));
  const rowBetween = ys.slice(0, -1).map((y, j) => rowTops.findIndex((t) => t > y && t < ys[j + 1]!));

  const gap = (y: number) => rowTops.filter((t) => t <= y).length;
  const treeV: { x: number; y1: number; y2: number }[] = [];
  const treeH: { y: number; x1: number; x2: number }[] = [];
  for (const points of tree)
    for (let k = 1; k < points.length; k++) {
      const [a, b] = [points[k - 1]!, points[k]!];
      if (a.x === b.x) treeV.push({ x: a.x, y1: Math.min(a.y, b.y), y2: Math.max(a.y, b.y) });
      else treeH.push({ y: a.y, x1: Math.min(a.x, b.x), x2: Math.max(a.x, b.x) });
    }

  // Each grid step's fixed cost, by edge id: node * 2 for the step right, node * 2 + 1 for the step down.
  const fixed = new Float64Array(nx * ys.length * 2).fill(Infinity);
  const lengths = new Float64Array(nx * ys.length * 2);
  for (let j = 0; j < ys.length; j++)
    for (let i = 0; i < nx; i++) {
      const [x, y] = [xs[i]!, ys[j]!];
      if (i + 1 < nx) {
        const x2 = xs[i + 1]!;
        const crossings = treeV.filter((v) => v.x >= x && v.x < x2 && y > v.y1 && y < v.y2).length;
        lengths[at(i, j) * 2] = x2 - x;
        fixed[at(i, j) * 2] = x2 - x + COST.crossTree * crossings;
      }
      if (j + 1 < ys.length) {
        const y2 = ys[j + 1]!;
        const row = rowBetween[j]!;
        if (row >= 0 && spans[row]!.some(([l, r]) => x > l && x < r)) continue;
        if (treeV.some((v) => Math.abs(v.x - x) < 0.5 && v.y1 < y2 && v.y2 > y)) continue;
        const crossings = treeH.filter((h) => h.y > y && h.y < y2 && x > h.x1 && x < h.x2).length;
        const inLine = treeV.some((v) => Math.abs(v.x - x) < 3 && [gap(y), gap(y2)].includes(gap((v.y1 + v.y2) / 2)));
        lengths[at(i, j) * 2 + 1] = y2 - y;
        fixed[at(i, j) * 2 + 1] = y2 - y + COST.crossTree * crossings + (inLine ? COST.inLine : 0);
      }
    }

  const edgeUse: Wait[][] = [];
  const nodeUse: Wait[][] = [];
  const stubUse = new Map<string, Wait[]>();
  const related = (a: Wait) => (b: Wait) => a.source === b.source || a.target === b.target;

  /** The ways a line can meet a card: a short stub from a port on its top or bottom edge to the nearest track. */
  const ends = (id: NodeId) => {
    const b = boxes.find((x) => x.id === id)!;
    return [
      { edge: b.top, track: b.top - TRACK.across[0]! },
      { edge: b.bottom, track: b.bottom + TRACK.across[0]! },
    ].flatMap(({ edge, track }) =>
      TRACK.ports.map((p) => {
        const x = snap((b.left + b.right) / 2 + p);
        return { key: `${id}:${edge}:${x}`, onCard: { x, y: edge }, node: at(xs.indexOf(x), ys.indexOf(snap(track))) };
      }),
    );
  };

  const order = [...waits].sort((a, b) => weight(b) - weight(a) || span(b) - span(a));
  function weight(w: Wait): number {
    return Math.max(waits.filter((x) => x.target === w.target).length, waits.filter((x) => x.source === w.source).length);
  }
  function span(w: Wait): number {
    const [a, b] = [positions.get(w.source)!, positions.get(w.target)!];
    return Math.abs(a.x - b.x) + Math.abs(a.y - b.y);
  }

  const routes = new Map<Wait, Point[]>();
  const states = nx * ys.length * 2;
  const done = states;
  const cost = new Float64Array(states + 1);
  const prev = new Int32Array(states + 1);
  for (const w of order) {
    const ok = related(w);
    const share = (users: Wait[] | undefined, length: number) =>
      users === undefined || users.length === 0 ? length : users.every(ok) ? length * COST.shared : length + COST.overlap;
    const starts = ends(w.source);
    const goals = new Map(ends(w.target).map((g) => [g.node, g]));
    const stub = TRACK.across[0]!;

    // States are node * 2 + axis (0: arrived moving across, 1: moving up or down). The extra state is "arrived".
    cost.fill(Infinity);
    prev.fill(-1);
    const startOf = new Map<number, (typeof starts)[number]>();
    const heap = new Heap();
    for (const s of starts) {
      const state = s.node * 2 + 1;
      const c = share(stubUse.get(s.key), stub);
      if (c < cost[state]!) {
        cost[state] = c;
        startOf.set(state, s);
        heap.push(c, state);
      }
    }
    let reached = -1;
    while (heap.size > 0) {
      const [c, state] = heap.pop();
      if (c > cost[state]!) continue;
      if (state === done) break;
      const node = state >> 1;
      const axis = state & 1;
      const goal = goals.get(node);
      if (goal) {
        const total = c + share(stubUse.get(goal.key), stub) + (axis === 0 ? COST.bend : 0);
        if (total < cost[done]!) {
          cost[done] = total;
          prev[done] = state;
          reached = node;
          heap.push(total, done);
        }
      }
      const i = node % nx;
      const j = (node - i) / nx;
      for (let k = 0; k < 4; k++) {
        // Right, left, down, up: the next node, and the edge between them.
        const dir = k < 2 ? 0 : 1;
        const next = k === 0 ? (i + 1 < nx ? node + 1 : -1) : k === 1 ? (i > 0 ? node - 1 : -1) : k === 2 ? (j + 1 < ys.length ? node + nx : -1) : j > 0 ? node - nx : -1;
        if (next < 0) continue;
        const edge = Math.min(node, next) * 2 + dir;
        const base = fixed[edge]!;
        if (base === Infinity) continue;
        const length = lengths[edge]!;
        const crossings = nodeUse[next]?.some((u) => !ok(u)) ? COST.crossWait : 0;
        const step = share(edgeUse[edge], length) + (base - length) + crossings + (dir === axis ? 0 : COST.bend);
        const s = next * 2 + dir;
        if (c + step < cost[s]!) {
          cost[s] = c + step;
          prev[s] = state;
          heap.push(c + step, s);
        }
      }
    }
    if (reached < 0) throw new Error(`no route from ${w.source} to ${w.target}`);

    const path: number[] = [];
    let first = -1;
    for (let s = prev[done]!; s >= 0; s = prev[s]!) {
      path.unshift(s >> 1);
      first = s;
    }
    const start = startOf.get(first)!;
    const goal = goals.get(reached)!;
    for (let k = 0; k < path.length; k++) {
      (nodeUse[path[k]!] ??= []).push(w);
      if (k === 0) continue;
      const [a, b] = [path[k - 1]!, path[k]!];
      (edgeUse[Math.min(a, b) * 2 + (Math.abs(a - b) === 1 ? 0 : 1)] ??= []).push(w);
    }
    for (const key of [start.key, goal.key]) stubUse.set(key, [...(stubUse.get(key) ?? []), w]);
    routes.set(w, straighten([start.onCard, ...path.map(point), goal.onCard]));
  }
  return waits.map((w) => routes.get(w)!);
}

/** Grid coordinates, to the half pixel, so the same place always gets the same track. */
const snap = (v: number) => Math.round(v * 2) / 2;

/** Drops the points in the middle of straight runs, leaving the corners. */
function straighten(points: Point[]): Point[] {
  return points.filter((p, k) => {
    if (k === 0 || k === points.length - 1) return true;
    const [a, b] = [points[k - 1]!, points[k + 1]!];
    return !((a.x === p.x && p.x === b.x) || (a.y === p.y && p.y === b.y));
  });
}

/** A binary min-heap of states by cost. */
class Heap {
  private items: [number, number][] = [];
  get size(): number {
    return this.items.length;
  }
  push(cost: number, state: number): void {
    const items = this.items;
    items.push([cost, state]);
    for (let k = items.length - 1; k > 0; ) {
      const up = (k - 1) >> 1;
      if (items[up]![0] <= items[k]![0]) break;
      [items[up], items[k]] = [items[k]!, items[up]!];
      k = up;
    }
  }
  pop(): [number, number] {
    const items = this.items;
    const top = items[0]!;
    const last = items.pop()!;
    if (items.length > 0) {
      items[0] = last;
      for (let k = 0; ; ) {
        const [l, r] = [2 * k + 1, 2 * k + 2];
        let least = k;
        if (l < items.length && items[l]![0] < items[least]![0]) least = l;
        if (r < items.length && items[r]![0] < items[least]![0]) least = r;
        if (least === k) break;
        [items[least], items[k]] = [items[k]!, items[least]!];
        k = least;
      }
    }
    return top;
  }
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
