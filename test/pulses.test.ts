import { describe, expect, test } from "vitest";
import { type SamplePlan, planGraph } from "../scripts/plans.ts";
import type { LogEntry, NodeId } from "../src/schema.ts";
import { layout } from "../web/src/layout.ts";
import { pulseRoute, reversePath } from "../web/src/pulse-route.ts";

const head = (id: string, parent?: string) => ({ id, title: id, kind: "head" as const, ...(parent ? { parent } : {}) });
const piece = (id: string, parent?: string) => ({ id, title: id, kind: "thread" as const, mode: "build" as const, ...(parent ? { parent } : {}) });

// h holds a, b (stacked under a, as it waits on a) and c. Under k: d waits on a. lone is a root of its own.
const pieces: SamplePlan["pieces"] = [head("h"), piece("a", "h"), piece("b", "h"), piece("c", "h"), head("k"), piece("d", "k"), piece("lone")];
const graph = planGraph({ feature: "Pulses", pieces, depends: [["b", "a"], ["d", "a"]], live: [] });
const plan = layout(graph);
const all = new Set(graph.nodes.map((n) => n.id));
const entry = (kind: LogEntry["kind"], id: string | undefined, to?: string): LogEntry => ({
  at: "2026-12-02T00:00:00.000Z",
  kind,
  ...(id === undefined ? {} : { id: id as NodeId }),
  ...(to === undefined ? {} : { to: to as NodeId }),
  text: "x",
});
const ids = (r: ReturnType<typeof pulseRoute>) => r?.links.map((l) => l.id);

describe("pulseRoute", () => {
  test("a told entry runs along the one line between the two pieces, from id to to", () => {
    const r = pulseRoute(graph, plan, all, entry("told", "a", "d"))!;
    expect(ids(r)).toEqual(["depends:a:d"]);
    expect(r.d).toBe(plan.links.find((l) => l.id === "depends:a:d")!.d);
  });

  test("against a line's direction, the pulse runs the line backwards", () => {
    const r = pulseRoute(graph, plan, all, entry("answered", "d", "a"))!;
    expect(ids(r)).toEqual(["depends:a:d"]);
    expect(r.d).toBe(reversePath(plan.links.find((l) => l.id === "depends:a:d")!.d));
  });

  test("between pieces with no line of their own, it takes the fewest lines", () => {
    expect(ids(pulseRoute(graph, plan, all, entry("asked", "c", "b")))).toEqual(["parent:h:c", "parent:h:a", "step:a:b"]);
  });

  test("merged runs from the piece up to the head it merges into", () => {
    expect(ids(pulseRoute(graph, plan, all, entry("merged", "b")))).toEqual(["step:a:b", "parent:h:a"]);
    expect(pulseRoute(graph, plan, all, entry("merged", "lone"))).toBeNull();
  });

  test("no pulse to the lead or the user, for other kinds, or with no line between", () => {
    expect(pulseRoute(graph, plan, all, entry("told", "a", "lead"))).toBeNull();
    expect(pulseRoute(graph, plan, all, entry("asked", "a", "user"))).toBeNull();
    expect(pulseRoute(graph, plan, all, entry("status", "a", "d"))).toBeNull();
    expect(pulseRoute(graph, plan, all, entry("told", undefined, "a"))).toBeNull();
    expect(pulseRoute(graph, plan, all, entry("told", "a", "lone"))).toBeNull();
  });

  test("no pulse when either card is hidden, and none through a hidden card", () => {
    const hOnly = new Set(["h", "a", "b", "c"] as NodeId[]);
    expect(pulseRoute(graph, plan, hOnly, entry("told", "a", "d"))).toBeNull();
    expect(pulseRoute(graph, plan, hOnly, entry("told", "d", "a"))).toBeNull();
    expect(pulseRoute(graph, plan, new Set(["a", "b", "c"] as NodeId[]), entry("told", "c", "b"))).toBeNull();
  });
});

describe("reversePath", () => {
  test("runs the same line from its other end, keeping each curve's control point", () => {
    expect(reversePath("M 0 0 L 0 10 Q 0 20 10 20 L 30 20")).toBe("M 30 20 L 10 20 Q 0 20 0 10 L 0 0");
    expect(reversePath(reversePath("M 1.5 -2 L 3 4"))).toBe("M 1.5 -2 L 3 4");
  });

  test("reverses every line layout draws, end for end", () => {
    for (const l of plan.links) {
      const back = reversePath(l.d).split(" ");
      const fwd = l.d.split(" ");
      expect(back.slice(1, 3)).toEqual(fwd.slice(-2));
      expect(back.slice(-2)).toEqual(fwd.slice(1, 3));
    }
  });
});
