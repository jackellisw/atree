// node scripts/layout-proof.ts [--before <old web/src/layout.ts>]
// Lays out each sample plan and prints what the drawing measures: crossings, lines through cards, line ends off their card, line length,
// and rows between each child and its parent. With --before, prints the old layout's numbers beside the new.
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import type { Graph } from "../src/schema.ts";
import { CARD, layout } from "../web/src/layout.ts";
import { type Drawing, type Measures, measure } from "./layout-measure.ts";
import { PLANS, planGraph } from "./plans.ts";

const parents = (graph: Graph) => new Map(graph.nodes.flatMap((n) => (n.parent === null ? [] : [[n.id, n.parent] as [string, string]])));

export function drawing(graph: Graph): Drawing {
  const plan = layout(graph);
  return {
    card: CARD,
    positions: plan.positions,
    parents: parents(graph),
    links: plan.links.map((l) => ({ ...l, kind: l.kind === "depends" ? "cross" : "tree" })),
  };
}

/** Another version of web/src/layout.ts, such as the one on master before a change. */
type OldLayout = { CARD: Drawing["card"]; layout: typeof layout };

function oldDrawing(old: OldLayout, graph: Graph): Drawing {
  const plan = old.layout(graph);
  return {
    card: old.CARD,
    positions: plan.positions,
    parents: parents(graph),
    links: plan.links.map((l) => ({ ...l, kind: l.kind === "depends" ? "cross" : "tree" })),
  };
}

const ROWS: [keyof Measures, string][] = [
  ["cards", "cards"],
  ["treeLinks", "tree lines drawn"],
  ["crossLinks", "dependency lines drawn"],
  ["treeCrossings", "tree lines crossing tree lines"],
  ["crossCrossings", "dependency lines crossing each other"],
  ["crossOverTree", "dependency lines crossing tree lines"],
  ["linesThroughCards", "lines running through a card"],
  ["endsOffCard", "line ends off their card"],
  ["cardOverlaps", "overlapping cards"],
  ["treeLength", "tree line length (px)"],
  ["crossLength", "dependency line length (px)"],
  ["treeSpan", "rows from tree line start to end"],
  ["parentSpan", "rows from parent to child"],
  ["width", "drawing width (px)"],
  ["height", "drawing height (px)"],
];

const show = (v: Measures[keyof Measures]) =>
  typeof v === "number" ? String(v) : Object.entries(v).map(([rows, n]) => `${n}×${rows}`).join(" ");

if (import.meta.filename === process.argv[1]) {
  const { values } = parseArgs({ options: { before: { type: "string" } } });
  const old = values.before ? ((await import(pathToFileURL(resolve(values.before)).href)) as OldLayout) : null;
  for (const [name, plan] of Object.entries(PLANS)) {
    const graph = planGraph(plan);
    const after = measure(drawing(graph));
    const before = old ? measure(oldDrawing(old, graph)) : null;
    console.log(`\n${name}: ${plan.feature}`);
    const head = before ? ["", "before", "after"] : ["", "after"];
    const table = [head, ...ROWS.map(([key, label]) => [label, ...(before ? [show(before[key])] : []), show(after[key])])];
    const widths = head.map((_, i) => Math.max(...table.map((r) => r[i]!.length)));
    for (const r of table) console.log(r.map((c, i) => (i === 0 ? c.padEnd(widths[i]!) : c.padStart(widths[i]!))).join("   "));
  }
}
