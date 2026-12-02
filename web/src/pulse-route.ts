import type { Graph, LogEntry, NodeId } from "../../src/schema.js";
import type { Link, Plan } from "./layout.js";

/** The log kinds that carry something from one piece to another, so run a pulse along the line between them. */
export const PULSED = new Set<LogEntry["kind"]>(["told", "asked", "answered", "merged"]);

/** Where one pulse runs: from one card to another, along these lines in order, as one SVG path. */
export type PulseRoute = { from: NodeId; to: NodeId; links: Link[]; d: string };

/**
 * Where a log entry's pulse runs, or null when it runs nowhere. told, asked and answered run from `id` to `to`;
 * merged runs from the piece up to its parent, the head it merges into. Nothing runs to the lead or the user, who
 * have no card, nor when either card is not in `shown`. The pulse takes the fewest lines between the two cards,
 * through shown cards only, and runs each line whichever way it must.
 */
export function pulseRoute(graph: Graph, plan: Plan, shown: ReadonlySet<NodeId>, entry: LogEntry): PulseRoute | null {
  if (!PULSED.has(entry.kind) || entry.id === undefined) return null;
  const from = entry.id;
  const to = entry.kind === "merged" ? (graph.nodes.find((n) => n.id === from)?.parent ?? null) : entry.to;
  if (to === undefined || to === null || to === "lead" || to === "user" || to === from) return null;
  if (!shown.has(from) || !shown.has(to)) return null;
  const steps = shortest(plan.links, shown, from, to);
  if (steps === null) return null;
  const d = steps.map(({ link, forward }, k) => {
    const path = forward ? link.d : reversePath(link.d);
    return k === 0 ? path : path.replace(/^M/, "L");
  });
  return { from, to, links: steps.map((s) => s.link), d: d.join(" ") };
}

type Step = { link: Link; forward: boolean };

/** Breadth-first over the lines, either way along each, through shown cards only. */
function shortest(links: readonly Link[], shown: ReadonlySet<NodeId>, from: NodeId, to: NodeId): Step[] | null {
  const next = new Map<NodeId, { at: NodeId; step: Step }[]>();
  const add = (a: NodeId, b: NodeId, step: Step) => next.set(a, [...(next.get(a) ?? []), { at: b, step }]);
  for (const link of links) {
    if (!shown.has(link.source) || !shown.has(link.target)) continue;
    add(link.source, link.target, { link, forward: true });
    add(link.target, link.source, { link, forward: false });
  }
  const came = new Map<NodeId, { prev: NodeId; step: Step } | null>([[from, null]]);
  const queue = [from];
  for (let k = 0; k < queue.length && !came.has(to); k++) {
    const at = queue[k]!;
    for (const n of next.get(at) ?? []) {
      if (came.has(n.at)) continue;
      came.set(n.at, { prev: at, step: n.step });
      queue.push(n.at);
    }
  }
  if (!came.has(to)) return null;
  const steps: Step[] = [];
  for (let back = came.get(to); back; back = came.get(back.prev)) steps.unshift(back.step);
  return steps;
}

type Command = { op: "L"; to: number[] } | { op: "Q"; control: number[]; to: number[] };

/** The same line drawn from its other end. Reads the M, L and Q commands that layout draws lines with. */
export function reversePath(d: string): string {
  const tokens = d.trim().split(/[\s,]+/);
  let k = 0;
  const num = () => Number(tokens[k++]);
  const pair = () => [num(), num()];
  if (tokens[k++] !== "M") throw new Error(`a line must start with M: ${d}`);
  const points = [pair()];
  const commands: Command[] = [];
  while (k < tokens.length) {
    const op = tokens[k++];
    if (op === "L") commands.push({ op, to: pair() });
    else if (op === "Q") commands.push({ op, control: pair(), to: pair() });
    else throw new Error(`unexpected "${op}" in a line: ${d}`);
    points.push(commands[commands.length - 1]!.to);
  }
  const xy = (p: number[]) => `${p[0]} ${p[1]}`;
  let out = `M ${xy(points[points.length - 1]!)}`;
  for (let i = commands.length - 1; i >= 0; i--) {
    const c = commands[i]!;
    const back = points[i]!;
    out += c.op === "L" ? ` L ${xy(back)}` : ` Q ${xy(c.control)} ${xy(back)}`;
  }
  return out;
}
