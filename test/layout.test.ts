import { describe, expect, test } from "vitest";
import { drawing } from "../scripts/layout-proof.ts";
import { measure, polylinesMeet, samplePath } from "../scripts/layout-measure.ts";
import { PLANS, type SamplePlan, planGraph } from "../scripts/plans.ts";
import { CARD, PITCH, layout } from "../web/src/layout.ts";

const plan = (pieces: SamplePlan["pieces"], depends: SamplePlan["depends"] = []) =>
  planGraph({ feature: "Test", pieces, depends, live: [] });
const head = (id: string, parent?: string) => ({ id, title: id, kind: "head" as const, ...(parent ? { parent } : {}) });
const piece = (id: string, parent?: string) => ({ id, title: id, kind: "thread" as const, mode: "build" as const, ...(parent ? { parent } : {}) });

function centres(pieces: SamplePlan["pieces"], depends: SamplePlan["depends"] = []) {
  const { positions, links } = layout(plan(pieces, depends));
  const at = (id: string) => {
    const p = positions.get(id as never)!;
    return { x: p.x + CARD.width / 2, y: p.y };
  };
  return { at, links, positions };
}

describe("layout", () => {
  test("children sit one row under their parent, side by side in graph order, with the parent centred over them", () => {
    const { at } = centres([head("h"), piece("a", "h"), piece("b", "h"), piece("c", "h")]);
    for (const id of ["a", "b", "c"]) expect(at(id).y).toBe(at("h").y + PITCH);
    expect(at("a").x).toBeLessThan(at("b").x);
    expect(at("b").x).toBeLessThan(at("c").x);
    expect(at("b").x - at("a").x).toBeGreaterThanOrEqual(CARD.width);
    expect(at("h").x).toBeCloseTo((at("a").x + at("c").x) / 2);
  });

  test("a lone child sits straight under its parent", () => {
    const { at } = centres([head("h"), head("g", "h"), piece("a", "g")]);
    expect(at("g").x).toBeCloseTo(at("h").x);
    expect(at("a").x).toBeCloseTo(at("h").x);
    expect(at("a").y).toBe(at("h").y + 2 * PITCH);
  });

  test("a piece that waits on a sibling stacks under it, and the parent's line goes to the first step only", () => {
    const { at, links } = centres([head("h"), piece("a", "h"), piece("b", "h"), piece("c", "h")], [["b", "a"]]);
    expect(at("b").x).toBeCloseTo(at("a").x);
    expect(at("b").y).toBe(at("a").y + PITCH);
    expect(at("c").y).toBe(at("h").y + PITCH);
    const into = (id: string) => links.filter((l) => l.target === id).map((l) => [l.kind, l.source]);
    expect(into("a")).toEqual([["parent", "h"]]);
    expect(into("b")).toEqual([["step", "a"]]);
  });

  test("a step waiting on two earlier siblings stacks under the later one, and the implied wait is not drawn", () => {
    const { at, links } = centres(
      [head("h"), piece("a", "h"), piece("b", "h"), piece("c", "h")],
      [["b", "a"], ["c", "a"], ["c", "b"]],
    );
    expect([at("a").x, at("b").x, at("c").x].map(Math.round)).toEqual([at("a").x, at("a").x, at("a").x].map(Math.round));
    expect([at("b").y, at("c").y]).toEqual([at("a").y + PITCH, at("a").y + 2 * PITCH]);
    expect(links.filter((l) => l.target === "c").map((l) => [l.kind, l.source])).toEqual([["step", "b"]]);
  });

  test("a thread split into children lays out like any parent, clear of a sibling stacked under it", () => {
    const pieces = [head("h"), piece("t", "h"), piece("c1", "t"), piece("c2", "t"), piece("next", "h")];
    const depends: SamplePlan["depends"] = [["next", "t"], ["c2", "c1"]];
    const { at, links } = centres(pieces, depends);
    expect(at("c1").y).toBe(at("t").y + PITCH);
    expect(links.filter((l) => l.target === "c1").map((l) => [l.kind, l.source])).toEqual([["parent", "t"]]);
    const m = measure(drawing(plan(pieces, depends)));
    expect(m.treeCrossings).toBe(0);
    expect(m.cardOverlaps).toBe(0);
  });

  test("roots are separate trees, side by side in graph order, all starting on the top row", () => {
    const { positions, at } = centres([piece("solo"), head("h"), piece("a", "h"), piece("b", "h"), head("k"), piece("c", "k")], [
      ["k", "solo"],
    ]);
    expect([at("solo").y, at("h").y, at("k").y]).toEqual([0, 0, 0]);
    const right = (ids: string[]) => Math.max(...ids.map((id) => positions.get(id as never)!.x + CARD.width));
    const left = (ids: string[]) => Math.min(...ids.map((id) => positions.get(id as never)!.x));
    expect(right(["solo"])).toBeLessThan(left(["h", "a", "b"]));
    expect(right(["h", "a", "b"])).toBeLessThan(left(["k", "c"]));
  });

  test("a dependency across branches never moves a card", () => {
    for (const sample of Object.values(PLANS)) {
      const without = planGraph({ ...sample, depends: sample.depends.filter(([id, on]) => sameParent(sample, id, on)) });
      const withAll = planGraph(sample);
      expect(withAll.nodes.some((n) => n.depends_on.length > 0 && !sameParent(sample, n.id, n.depends_on[0]!))).toBe(true);
      expect(layout(withAll).positions).toEqual(layout(without).positions);
    }
    const base = [head("h"), piece("a", "h"), piece("b", "h"), head("k"), piece("c", "k"), piece("d", "k")];
    const before = layout(plan(base)).positions;
    expect(layout(plan(base, [["d", "a"]])).positions).toEqual(before);
    expect(layout(plan(base, [["d", "a"], ["a", "c"], ["k", "b"]])).positions).toEqual(before);
  });

  test.each(Object.keys(PLANS))("the %s plan draws no crossing tree lines, no overlapping cards, and every tree line spans one row", (name) => {
    const m = measure(drawing(planGraph(PLANS[name as keyof typeof PLANS])));
    expect(m.treeCrossings).toBe(0);
    expect(m.cardOverlaps).toBe(0);
    expect(m.treeSpan).toEqual({ 1: m.treeLinks });
  });

  test.each(Object.keys(PLANS))("every line in the %s plan runs from its source card's edge to its target card's edge, through no other card", (name) => {
    const m = measure(drawing(planGraph(PLANS[name as keyof typeof PLANS])));
    expect(m.crossLinks).toBeGreaterThan(0);
    expect(m.endsOffCard).toBe(0);
    expect(m.linesThroughCards).toBe(0);
  });

  test("a line to a distant piece goes round the cards between them", () => {
    // d sits under b, two columns right of a, with c between them on d's row.
    const pieces = [head("h"), piece("a", "h"), piece("b", "h"), piece("x", "h"), piece("c", "b"), piece("d", "x")];
    const m = measure(drawing(plan(pieces, [["d", "a"]])));
    expect(m.crossLinks).toBe(1);
    expect(m.endsOffCard).toBe(0);
    expect(m.linesThroughCards).toBe(0);
  });

  test("the lines into a piece that waits on many pieces join one trunk and meet its card at one point", () => {
    const graph = planGraph(PLANS.agentic);
    const { links } = layout(graph);
    const docs = graph.nodes.find((n) => n.id === "docs")!;
    const into = links.filter((l) => l.target === "docs");
    expect(into).toHaveLength(docs.depends_on.length);
    expect(into.length).toBeGreaterThan(10);
    const ends = new Set(into.map((l) => JSON.stringify(samplePath(l.d).at(-1))));
    expect(ends.size).toBe(1);
  });

  test("lines from a piece many pieces wait on leave its card at one point", () => {
    const { links } = layout(planGraph(PLANS.agentic));
    const out = links.filter((l) => l.source === "foundation" && l.kind === "depends");
    expect(out.length).toBeGreaterThan(5);
    expect(new Set(out.map((l) => JSON.stringify(samplePath(l.d)[0]))).size).toBe(1);
  });

  test("a status change leaves every line where it was", () => {
    const graph = planGraph(PLANS.demo);
    const before = layout(graph).links;
    layout(planGraph(PLANS.large));
    const moved = { ...graph, nodes: graph.nodes.map((n) => (n.kind === "thread" ? { ...n, status: "building" as const } : n)) };
    expect(layout(moved).links).toEqual(before);
  });
});

describe("measure", () => {
  test("counts crossing tree lines and overlapping cards it is shown", () => {
    const card = { width: 10, height: 10 };
    const positions = new Map([
      ["p", { x: 0, y: 0 }],
      ["q", { x: 100, y: 0 }],
      ["a", { x: 0, y: 50 }],
      ["b", { x: 100, y: 50 }],
      ["c", { x: 105, y: 52 }],
    ]);
    const m = measure({
      card,
      positions,
      parents: new Map([["a", "q"], ["b", "p"]]),
      links: [
        { kind: "tree", source: "q", target: "a", d: "M 105 10 L 5 50" },
        { kind: "tree", source: "p", target: "b", d: "M 5 10 C 5 30 105 30 105 50" },
      ],
    });
    expect(m.treeCrossings).toBe(1);
    expect(m.cardOverlaps).toBe(1);
    expect(polylinesMeet(samplePath("M 0 0 L 10 0"), samplePath("M 5 -5 L 5 5"))).toBe(true);
    expect(polylinesMeet(samplePath("M 0 0 L 10 0"), samplePath("M 0 1 L 10 1"))).toBe(false);
  });

  test("counts line ends off their own card, and lines through another card even with no corner inside it", () => {
    const card = { width: 100, height: 40 };
    const positions = new Map([
      ["a", { x: 0, y: 0 }],
      ["b", { x: 400, y: 0 }],
      ["c", { x: 200, y: 0 }],
    ]);
    const parents = new Map<string, string>();
    const across = measure({ card, positions, parents, links: [{ kind: "cross", source: "a", target: "b", d: "M 100 20 L 400 20" }] });
    expect(across.endsOffCard).toBe(0);
    expect(across.linesThroughCards).toBe(1);
    const short = measure({ card, positions, parents, links: [{ kind: "cross", source: "a", target: "b", d: "M 50 40 L 50 60 L 380 60 L 380 80" }] });
    expect(short.endsOffCard).toBe(1);
    expect(short.linesThroughCards).toBe(0);
  });
});

function sameParent(sample: SamplePlan, id: string, on: string): boolean {
  const parent = (x: string) => sample.pieces.find((p) => p.id === x)?.parent;
  return parent(id) !== undefined && parent(id) === parent(on);
}
