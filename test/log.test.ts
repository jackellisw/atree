import { appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { AskId, type LogEntry, type NodeId, type SessionId, parseGraph } from "../src/schema.js";
import * as store from "../src/store.js";
import { tempRepo } from "./helpers.js";

const id = (s: string) => s as NodeId;
const entry = (at: string, kind: LogEntry["kind"], text: string, extra: Partial<LogEntry> = {}): LogEntry => ({ at, kind, text, ...extra });

describe("the event log", () => {
  test("appendLog adds one line per entry and readLog reads them back in order", () => {
    const root = tempRepo();
    expect(store.readLog(root)).toEqual([]);
    const a = entry("2026-12-01T10:00:00.000Z", "started", "Started A", { id: id("a"), data: { session_id: "ses_a" } });
    const b = entry("2026-12-01T10:05:00.000Z", "status", "A needs you", { id: id("a"), data: { from: "building", to: "needs_you" } });
    const c = entry("2026-12-01T10:10:00.000Z", "told", "Told B", { id: id("a"), to: "lead" });
    for (const e of [a, b, c]) store.appendLog(root, e);
    expect(readFileSync(join(root, ".atree", "log.jsonl"), "utf8").trim().split("\n")).toHaveLength(3);
    expect(store.readLog(root)).toEqual([a, b, c]);
    expect(store.readLog(root, { since: a.at })).toEqual([b, c]);
  });

  test("appendLog refuses an entry that is not one, and readLog skips lines that are not entries", () => {
    const root = tempRepo();
    expect(() => store.appendLog(root, { at: "yesterday", kind: "status", text: "x" })).toThrow();
    const good = entry("2026-12-01T10:00:00.000Z", "budget", "Over budget");
    store.appendLog(root, good);
    appendFileSync(join(root, ".atree", "log.jsonl"), 'not json\n{"kind":"nope"}\n');
    expect(store.readLog(root)).toEqual([good]);
  });

  test("readLogFrom returns only whole new lines and where to read next", () => {
    const root = tempRepo();
    const start = store.logSize(root);
    expect(start).toBe(0);
    const a = entry("2026-12-01T10:00:00.000Z", "merged", "Merged A");
    store.appendLog(root, a);
    const first = store.readLogFrom(root, start);
    expect(first.entries).toEqual([a]);
    appendFileSync(join(root, ".atree", "log.jsonl"), '{"at":"2026-12-01T10:01:00.000Z","kind"');
    expect(store.readLogFrom(root, first.offset)).toEqual({ entries: [], offset: first.offset });
    appendFileSync(join(root, ".atree", "log.jsonl"), ':"checked","text":"Checked A"}\n');
    expect(store.readLogFrom(root, first.offset).entries).toEqual([entry("2026-12-01T10:01:00.000Z", "checked", "Checked A")]);
  });
});

describe("notes per piece", () => {
  const AT = "2026-12-01T10:00:00.000Z";

  test("checks, usage, subagents, limits and asks read back what was written, and null or empty when absent", () => {
    const root = tempRepo();
    expect(store.readCheck(root, id("a"))).toBeNull();
    expect(store.readPieceUsage(root, id("a"))).toBeNull();
    expect(store.readSubagents(root, id("a"))).toEqual([]);
    expect(store.readLimits(root)).toBeNull();
    expect(store.listAsks(root)).toEqual([]);

    const check = { at: AT, ok: false as const, reason: "check" as const, detail: "1 test failed" };
    store.writeCheck(root, id("a"), check);
    expect(store.readCheck(root, id("a"))).toEqual(check);
    store.clearCheck(root, id("a"));
    expect(store.readCheck(root, id("a"))).toBeNull();

    const usage = { session_id: "ses_a" as SessionId, at: AT, cost: 1.25, tokens: { input: 10, output: 5, reasoning: 0, cache: { read: 3, write: 1 } } };
    store.writePieceUsage(root, id("a"), usage);
    expect(store.listPieceUsage(root)).toEqual([{ id: "a", usage }]);

    const sub = { session_id: "ses_child" as SessionId, title: "Explore", state: "running" as const, started_at: AT, at: AT };
    store.updateSubagents(root, id("a"), (s) => [...s, sub]);
    expect(store.readSubagents(root, id("a"))).toEqual([sub]);

    const limits = { at: AT, five_hour: { utilization: 0.4, resets_at: AT } };
    store.writeLimits(root, limits);
    expect(store.readLimits(root)).toEqual(limits);

    const ask = { id: AskId.parse("q-1"), from: id("a"), to: "lead" as const, question: "Which?", at: AT, answer: null };
    store.writeAsk(root, ask);
    expect(store.readAsk(root, ask.id)).toEqual(ask);
    expect(store.listAsks(root)).toEqual([ask]);
  });
});

describe("plan file additions", () => {
  const T = "2026-11-27T10:00:00.000Z";
  const thread = { id: "a", kind: "thread", title: "A", parent: null, depends_on: [], updated_at: T, mode: "build", session_id: null, status: "queued" };

  test("a graph written before them still loads", () => {
    const old = { version: 1, feature: "F", nodes: [thread], build_queue: ["a"], max_builds: 2 };
    expect(parseGraph(old)).toEqual(old);
  });

  test("the new fields parse, and checking is a status", () => {
    const graph = {
      version: 1,
      feature: "F",
      nodes: [{ ...thread, status: "checking", check: "" }],
      integration: { branch: "atree-feature/f", base: "abc123" },
      check: "npm test",
      autopilot: { on: true, budget: 0.8 },
      lead_session_id: "ses_lead",
    };
    expect(parseGraph(graph)).toEqual(graph);
    expect(() => parseGraph({ ...graph, autopilot: { on: true, budget: 1.5 } })).toThrow(/budget/);
  });
});
