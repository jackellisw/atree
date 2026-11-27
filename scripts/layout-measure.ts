// Measures a drawn graph: which lines cross, which lines run through cards, how long the lines are,
// and how many rows each child sits below its parent. Lines are SVG paths of absolute M, L, Q and C commands.

type Point = { x: number; y: number };
type Box = { x: number; y: number; width: number; height: number };

/** tree: parent-to-child lines, which should never cross. cross: dependency lines between branches. */
export type Drawing = {
  card: { width: number; height: number };
  positions: Map<string, Point>;
  parents: Map<string, string>;
  links: { kind: "tree" | "cross"; source: string; target: string; d: string }[];
};

export type Measures = {
  cards: number;
  treeLinks: number;
  crossLinks: number;
  treeCrossings: number;
  crossCrossings: number;
  crossOverTree: number;
  linesThroughCards: number;
  cardOverlaps: number;
  treeLength: number;
  crossLength: number;
  /** Rows between each tree link's ends; a tidy tree has only 1. */
  treeSpan: Record<number, number>;
  /** Rows between each child and its parent; more than 1 only for a later step in a sequence. */
  parentSpan: Record<number, number>;
  width: number;
  height: number;
};

/** Points along a path: corners exactly, curves in 24 steps. */
export function samplePath(d: string): Point[] {
  const tokens = d.match(/[MLQC]|-?\d*\.?\d+(?:e-?\d+)?/g) ?? [];
  const points: Point[] = [];
  let i = 0;
  const num = () => Number(tokens[i++]);
  const pt = () => ({ x: num(), y: num() });
  while (i < tokens.length) {
    const cmd = tokens[i++]!;
    if (cmd === "M" || cmd === "L") points.push(pt());
    else if (cmd === "Q" || cmd === "C") {
      const p0 = points[points.length - 1]!;
      const ctrl = cmd === "Q" ? [pt()] : [pt(), pt()];
      const end = pt();
      const all = [p0, ...ctrl, end];
      for (let s = 1; s <= 24; s++) points.push(bezier(all, s / 24));
    } else throw new Error(`unsupported path command ${cmd} in ${d}`);
  }
  return points;
}

function bezier(ps: Point[], t: number): Point {
  if (ps.length === 1) return ps[0]!;
  const next = ps.slice(1).map((p, i) => ({ x: ps[i]!.x + (p.x - ps[i]!.x) * t, y: ps[i]!.y + (p.y - ps[i]!.y) * t }));
  return bezier(next, t);
}

const EPS = 1e-6;
const orient = (a: Point, b: Point, c: Point) => (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x);
const within = (a: Point, b: Point, c: Point) =>
  Math.min(a.x, b.x) - EPS <= c.x && c.x <= Math.max(a.x, b.x) + EPS && Math.min(a.y, b.y) - EPS <= c.y && c.y <= Math.max(a.y, b.y) + EPS;

/** True when the segments touch or overlap anywhere. */
function segmentsMeet(a: Point, b: Point, c: Point, d: Point): boolean {
  const [o1, o2, o3, o4] = [orient(a, b, c), orient(a, b, d), orient(c, d, a), orient(c, d, b)];
  if (((o1 > EPS && o2 < -EPS) || (o1 < -EPS && o2 > EPS)) && ((o3 > EPS && o4 < -EPS) || (o3 < -EPS && o4 > EPS))) return true;
  return (
    (Math.abs(o1) <= EPS && within(a, b, c)) ||
    (Math.abs(o2) <= EPS && within(a, b, d)) ||
    (Math.abs(o3) <= EPS && within(c, d, a)) ||
    (Math.abs(o4) <= EPS && within(c, d, b))
  );
}

export function polylinesMeet(p: Point[], q: Point[]): boolean {
  for (let i = 1; i < p.length; i++) for (let j = 1; j < q.length; j++) if (segmentsMeet(p[i - 1]!, p[i]!, q[j - 1]!, q[j]!)) return true;
  return false;
}

/** True when the line passes through the inside of the box, not just along its edge. */
function crossesBox(line: Point[], box: Box): boolean {
  const inset = 2;
  const inside = (p: Point) =>
    p.x > box.x + inset && p.x < box.x + box.width - inset && p.y > box.y + inset && p.y < box.y + box.height - inset;
  for (let i = 1; i < line.length; i++) {
    const [a, b] = [line[i - 1]!, line[i]!];
    for (let s = 0; s <= 8; s++) if (inside({ x: a.x + ((b.x - a.x) * s) / 8, y: a.y + ((b.y - a.y) * s) / 8 })) return true;
  }
  return false;
}

const length = (line: Point[]) => line.slice(1).reduce((sum, p, i) => sum + Math.hypot(p.x - line[i]!.x, p.y - line[i]!.y), 0);

function tally(values: number[]): Record<number, number> {
  const out: Record<number, number> = {};
  for (const v of values) out[v] = (out[v] ?? 0) + 1;
  return out;
}

export function measure(drawing: Drawing): Measures {
  const { card, positions, parents } = drawing;
  const lines = drawing.links.map((l) => ({ ...l, points: samplePath(l.d) }));
  const tree = lines.filter((l) => l.kind === "tree");
  const cross = lines.filter((l) => l.kind === "cross");
  const share = (a: (typeof lines)[number], b: (typeof lines)[number]) =>
    a.source === b.source || a.source === b.target || a.target === b.source || a.target === b.target;
  const crossings = (xs: typeof lines, ys: typeof lines, same: boolean) => {
    let n = 0;
    xs.forEach((a, i) => (same ? ys.slice(i + 1) : ys).forEach((b) => (n += !share(a, b) && polylinesMeet(a.points, b.points) ? 1 : 0)));
    return n;
  };
  const boxes = [...positions].map(([id, p]) => ({ id, box: { ...p, ...card } }));
  const rowOf = new Map([...new Set([...positions.values()].map((p) => p.y))].sort((a, b) => a - b).map((y, i) => [y, i]));
  const rows = (from: string, to: string) => rowOf.get(positions.get(to)!.y)! - rowOf.get(positions.get(from)!.y)!;
  let overlaps = 0;
  boxes.forEach((a, i) =>
    boxes.slice(i + 1).forEach(({ box: b }) => {
      const apart = a.box.x + card.width <= b.x || b.x + card.width <= a.box.x || a.box.y + card.height <= b.y || b.y + card.height <= a.box.y;
      overlaps += apart ? 0 : 1;
    }),
  );
  const xs = [...positions.values()].map((p) => p.x);
  const ys = [...positions.values()].map((p) => p.y);
  return {
    cards: positions.size,
    treeLinks: tree.length,
    crossLinks: cross.length,
    treeCrossings: crossings(tree, tree, true),
    crossCrossings: crossings(cross, cross, true),
    crossOverTree: crossings(cross, tree, false),
    linesThroughCards: lines.reduce(
      (n, l) => n + boxes.filter(({ id, box }) => id !== l.source && id !== l.target && crossesBox(l.points, box)).length,
      0,
    ),
    cardOverlaps: overlaps,
    treeLength: Math.round(tree.reduce((sum, l) => sum + length(l.points), 0)),
    crossLength: Math.round(cross.reduce((sum, l) => sum + length(l.points), 0)),
    treeSpan: tally(tree.map((l) => rows(l.source, l.target))),
    parentSpan: tally([...parents].map(([child, parent]) => rows(parent, child))),
    width: Math.round(Math.max(...xs) + card.width - Math.min(...xs)),
    height: Math.round(Math.max(...ys) + card.height - Math.min(...ys)),
  };
}
