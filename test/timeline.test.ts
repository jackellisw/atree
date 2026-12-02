import { describe, expect, test } from "vitest";
import { type Graph, LogEntry, parseGraph } from "../src/schema.ts";
import { replay } from "../web/src/replay.ts";

const T = "2026-01-01T00:00:00.000Z";

function graph(): Graph {
  return parseGraph({
    version: 1,
    feature: "Webhooks",
    nodes: [
      { id: "goal", kind: "head", title: "Goal", parent: null, depends_on: [], updated_at: T },
      { id: "api", kind: "thread", mode: "build", title: "API", parent: "goal", depends_on: [], updated_at: T, session_id: "ses_api", status: "done" },
      { id: "ui", kind: "thread", mode: "build", title: "UI", parent: "goal", depends_on: ["api"], updated_at: T, session_id: null, status: "queued" },
    ],
  });
}

const at = (minute: number) => `2026-01-01T00:0${minute}:00.000Z`;
const entries = (raw: unknown[]): LogEntry[] => raw.map((e) => LogEntry.parse(e));
const log = entries([
  { at: at(1), kind: "status", id: "api", text: "API is building", data: { from: "queued", to: "building" } },
  { at: at(1), kind: "started", id: "api", text: "Started API", data: { session_id: "ses_api", mode: "build" } },
  { at: at(2), kind: "status", id: "api", text: "API needs you", data: { from: "building", to: "needs_you" } },
  { at: at(3), kind: "asked", id: "api", to: "lead", text: "api asked the lead" },
  { at: at(4), kind: "status", id: "api", text: "API is done", data: { from: "needs_you", to: "done" } },
]);

const thread = (g: Graph, id: string) => {
  const n = g.nodes.find((x) => x.id === id)!;
  if (n.kind !== "thread") throw new Error(`${id} is not a thread`);
  return { status: n.status, session_id: n.session_id };
};

describe("replay", () => {
  test("at the end of the log it is the live graph", () => {
    expect(replay(graph(), log, log.length)).toEqual(graph());
  });

  test("each point undoes the status changes after it", () => {
    expect(thread(replay(graph(), log, 4), "api")).toEqual({ status: "needs_you", session_id: "ses_api" });
    expect(thread(replay(graph(), log, 3), "api")).toEqual({ status: "needs_you", session_id: "ses_api" });
    expect(thread(replay(graph(), log, 2), "api")).toEqual({ status: "building", session_id: "ses_api" });
  });

  test("before a piece started it has no session, so it shows as a draft again", () => {
    expect(thread(replay(graph(), log, 1), "api")).toEqual({ status: "building", session_id: null });
    expect(thread(replay(graph(), log, 0), "api")).toEqual({ status: "queued", session_id: null });
  });

  test("pieces the log never mentions keep their live status", () => {
    expect(thread(replay(graph(), log, 0), "ui")).toEqual({ status: "queued", session_id: null });
  });

  test("entries about pieces no longer in the plan, or with data it cannot read, are passed over", () => {
    const odd = entries([
      { at: at(1), kind: "status", id: "gone", text: "Gone is building", data: { from: "queued", to: "building" } },
      { at: at(2), kind: "status", id: "api", text: "API is ?", data: { from: "sideways" } },
      { at: at(3), kind: "status", id: "goal", text: "Goal", data: { from: "queued", to: "done" } },
    ]);
    expect(replay(graph(), odd, 0)).toEqual(graph());
  });

  test("it leaves the live graph as it was", () => {
    const live = graph();
    replay(live, log, 0);
    expect(live).toEqual(graph());
  });
});
