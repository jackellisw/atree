import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, test } from "vitest";
import { type ActivityEvent, type SessionEvent, activityFor, oneLine, statusFor, toolText } from "../src/hooks.js";
import { RecordQueue, Translator } from "../src/plugin/index.js";
import type { NodeId, SessionId, Thread } from "../src/schema.js";
import {
  type Result,
  activityPath,
  cli,
  graphPath,
  graphText,
  node,
  ok,
  readActivity,
  readGraph,
  recordIn,
  recorded,
  tempDir,
  tempRepo,
  worktreeDir,
} from "./helpers.js";

const S1 = "ses_1111aaaa";
const S2 = "ses_2222bbbb";

async function repoWithThreads(...ids: string[]): Promise<string> {
  const root = tempRepo();
  await ok(root, ["init", "Feature"]);
  for (const id of ids) await ok(root, ["add", id, "--title", id, "--mode", "build"]);
  return root;
}

function expectQuietSuccess(r: Result): void {
  expect(r).toEqual({ code: 0, stdout: "", stderr: "" });
}

const record = (root: string, sessionId: string, cwd: string, event: SessionEvent, at?: string) => cli(root, ["record"], recorded(sessionId, cwd, event, at));
const WORKING: SessionEvent = { kind: "working" };
const SAID: SessionEvent = { kind: "said", text: "Done." };
const tool = (name: string, input: Record<string, unknown>): SessionEvent => ({ kind: "tool", tool: name, input });

describe("record never breaks the plugin", () => {
  test("exits 0 silently in a git repo with no graph, and writes nothing", async () => {
    const root = tempRepo();
    expectQuietSuccess(await record(root, S1, worktreeDir(root, "a"), WORKING));
    expect(() => readFileSync(graphPath(root))).toThrow();
  });

  test("exits 0 silently outside any git repo", async () => {
    const dir = tempDir();
    expectQuietSuccess(await record(dir, S1, dir, WORKING));
  });

  test("exits 0 silently, and changes nothing, when no thread matches", async () => {
    const root = await repoWithThreads("a");
    const before = graphText(root);
    for (const cwd of [root, worktreeDir(root, "not-in-graph"), join(root, ".atree", "worktrees")]) {
      expectQuietSuccess(await record(root, S1, cwd, SAID));
    }
    expect(graphText(root)).toBe(before);
    expect(readActivity(root, "a")).toBeNull();
    expect(readActivity(root, "not-in-graph")).toBeNull();
  });

  test("exits 0 silently on stdin that is not a record", async () => {
    const root = await repoWithThreads("a");
    const cwd = worktreeDir(root, "a");
    const at = new Date().toISOString();
    const before = graphText(root);
    for (const input of [
      "",
      "not json",
      "{}",
      '{"session_id": 3}',
      JSON.stringify({ session_id: "not-a-session", cwd, at, event: WORKING }),
      JSON.stringify({ session_id: S1, cwd, at: "yesterday", event: WORKING }),
      JSON.stringify({ session_id: S1, cwd, at, event: { kind: "sleeping" } }),
      JSON.stringify({ session_id: S1, cwd, at, event: { kind: "tool", tool: "shell" } }),
      JSON.stringify({ session_id: S1, at, event: WORKING }),
    ]) {
      expectQuietSuccess(await cli(root, ["record"], input));
    }
    expect(graphText(root)).toBe(before);
    expect(readActivity(root, "a")).toBeNull();
  });

  test("ignores extra arguments and options", async () => {
    const root = await repoWithThreads("a");
    expectQuietSuccess(await cli(root, ["record", "extra", "--flag"], recorded(S1, worktreeDir(root, "a"), WORKING)));
    expect(node(root, "a").status).toBe("building");
  });

  test("still accepts a graph's old Claude Code session id", async () => {
    const root = await repoWithThreads("a");
    const uuid = "11111111-1111-4111-8111-111111111111";
    expectQuietSuccess(await record(root, uuid, worktreeDir(root, "a"), SAID));
    expect(node(root, "a")).toMatchObject({ status: "needs_you", session_id: uuid });
  });
});

describe("record finds the thread", () => {
  test("by the worktree in cwd, and records the session id", async () => {
    const root = await repoWithThreads("a", "b");
    expectQuietSuccess(await record(root, S1, worktreeDir(root, "a"), WORKING));
    expect(node(root, "a")).toMatchObject({ status: "building", session_id: S1 });
    expect(node(root, "b")).toMatchObject({ status: "queued", session_id: null });
  });

  test("not by a subfolder of the worktree: the plugin always sends the location itself", async () => {
    const root = await repoWithThreads("a");
    expectQuietSuccess(await record(root, S1, join(worktreeDir(root, "a"), "src"), WORKING));
    expect(node(root, "a")).toMatchObject({ status: "queued", session_id: null });
  });

  test("by its session id once recorded, whatever the cwd, and that match wins over the worktree", async () => {
    const root = await repoWithThreads("a", "b");
    await recordIn(root, "a", S1, WORKING);
    expectQuietSuccess(await record(root, S1, worktreeDir(root, "b"), SAID));
    expect(node(root, "a")).toMatchObject({ status: "needs_you", session_id: S1 });
    expect(node(root, "b")).toMatchObject({ status: "queued", session_id: null });
    expectQuietSuccess(await record(root, S1, root, WORKING));
    expect(node(root, "a").status).toBe("building");
  });

  test("a new session in a thread's worktree takes the thread over (DECISIONS.md change 1)", async () => {
    const root = await repoWithThreads("a");
    await recordIn(root, "a", S1, SAID);
    await recordIn(root, "a", S2, WORKING);
    expect(node(root, "a")).toMatchObject({ status: "building", session_id: S2 });
  });

  test("a done thread never changes, by session id or by worktree", async () => {
    const root = await repoWithThreads("a", "b");
    await recordIn(root, "a", S1, WORKING);
    await ok(root, ["done", "a"]);
    await ok(root, ["done", "b"]);
    const before = graphText(root);
    for (const event of [WORKING, SAID, { kind: "question" } as const, tool("shell", { command: "ls" })]) {
      expectQuietSuccess(await record(root, S1, root, event));
      expectQuietSuccess(await record(root, S2, worktreeDir(root, "b"), event));
    }
    expect(graphText(root)).toBe(before);
  });

  test("works from inside the piece's worktree folder", async () => {
    const root = await repoWithThreads("a");
    const wt = worktreeDir(root, "a");
    mkdirSync(wt, { recursive: true });
    expectQuietSuccess(await record(wt, S1, wt, WORKING));
    expect(node(root, "a")).toMatchObject({ status: "building", session_id: S1 });
  });
});

describe("what each event does to the thread", () => {
  const AT = "2026-11-28T10:00:00.000Z";
  const cases: [string, SessionEvent, string | null, { kind: string; text: string }][] = [
    ["working", WORKING, "building", { kind: "working", text: "Working on your message" }],
    ["working after an answer", { kind: "working", text: "Carrying on after your answer" }, "building", { kind: "working", text: "Carrying on after your answer" }],
    ["tool", tool("shell", { command: "npm test", description: "Run the tests" }), null, { kind: "tool", text: "Run the tests" }],
    ["permission", { kind: "permission", tool: "edit", input: { filePath: "SRC" }, action: "edit", resources: ["src/a.ts"] }, "needs_you", { kind: "permission", text: "Wants permission: Editing src/a.ts" }],
    ["question", { kind: "question" }, "needs_you", { kind: "permission", text: "Asks you a question" }],
    ["said", { kind: "said", text: "\n\n  Shipped it.  \nDetails follow." }, "needs_you", { kind: "said", text: "Shipped it." }],
    ["said nothing", { kind: "said", text: "" }, "needs_you", { kind: "said", text: "Finished its turn" }],
  ];

  test.each(cases)("%s", async (_, event, status, activity) => {
    const root = await repoWithThreads("piece");
    const wt = worktreeDir(root, "piece");
    const sent = event.kind === "permission" ? { ...event, input: { filePath: join(wt, "src", "a.ts") } } : event;
    expectQuietSuccess(await record(root, S1, wt, sent, AT));
    expect(node(root, "piece")).toMatchObject(status ? { status, session_id: S1, updated_at: AT } : { status: "queued", session_id: null });
    expect(readActivity(root, "piece")).toEqual({ ...activity, session_id: S1, at: AT });
  });

  test("a tool call leaves graph.json byte for byte as it was", async () => {
    const root = await repoWithThreads("a");
    await recordIn(root, "a", S1, WORKING);
    const before = { text: graphText(root), mtime: statSync(graphPath(root)).mtimeMs };
    await recordIn(root, "a", S1, tool("read", { filePath: "/x" }));
    await recordIn(root, "a", S1, tool("shell", { command: "ls" }));
    expect({ text: graphText(root), mtime: statSync(graphPath(root)).mtimeMs }).toEqual(before);
    expect(readActivity(root, "a")).toMatchObject({ kind: "tool", text: "ls" });
  });

  test("a status the thread already has, from the same session, does not rewrite graph.json", async () => {
    const root = await repoWithThreads("a");
    await recordIn(root, "a", S1, WORKING);
    const before = graphText(root);
    await recordIn(root, "a", S1, { kind: "working", text: "Carrying on after your answer" });
    expect(graphText(root)).toBe(before);
  });

  test("keeps only the latest activity per thread", async () => {
    const root = await repoWithThreads("a");
    const wt = worktreeDir(root, "a");
    await recordIn(root, "a", S1, tool("read", { filePath: join(wt, "a.ts") }));
    await recordIn(root, "a", S2, tool("read", { filePath: join(wt, "b.ts") }));
    expect(readActivity(root, "a")).toMatchObject({ session_id: S2, kind: "tool", text: "Reading b.ts" });
  });

  test("an event that happened earlier never replaces one that happened later but was recorded first", async () => {
    const root = await repoWithThreads("a");
    const later = { session_id: S1, at: new Date(Date.now() + 60_000).toISOString(), kind: "permission", text: "Wants permission: ls" };
    mkdirSync(dirname(activityPath(root, "a")), { recursive: true });
    writeFileSync(activityPath(root, "a"), JSON.stringify(later));
    expectQuietSuccess(await record(root, S1, worktreeDir(root, "a"), tool("shell", { command: "ls" })));
    expect(readActivity(root, "a")).toEqual(later);
  });

  test("every text is one line of at most 140 characters, cut at a word", async () => {
    const root = await repoWithThreads("a");
    const long = `${"word ".repeat(60)}end`;
    await recordIn(root, "a", S1, tool("shell", { command: long, description: long }));
    const text = readActivity(root, "a")!.text;
    expect(text.length).toBeLessThanOrEqual(140);
    expect(text).toMatch(/^(word )+word…$/);
  });
});

describe("concurrency", () => {
  test("20 parallel records lose no update", async () => {
    const ids = Array.from({ length: 20 }, (_, i) => `n${i}`);
    const root = await repoWithThreads(...ids);
    const session = (i: number) => `ses_parallel${i}`;
    const results = await Promise.all(ids.map((id, i) => record(root, session(i), worktreeDir(root, id), WORKING)));
    for (const r of results) expectQuietSuccess(r);
    const nodes = readGraph(root).nodes;
    expect(nodes).toHaveLength(20);
    for (const [i, id] of ids.entries()) {
      expect(nodes.find((n) => n.id === id)).toMatchObject({ status: "building", session_id: session(i) });
    }
  });
});

describe("toolText", () => {
  const WT = "/repo/.atree/worktrees/api";
  // Each row: tool name, input, expected text.
  const TOOLS: [string, Record<string, unknown>, string][] = [
    ["shell", { command: "npm test", description: "Run the test suite" }, "Run the test suite"],
    ["shell", { command: "git status\ngit diff" }, "git status\ngit diff"],
    ["read", { filePath: `${WT}/README.md` }, "Reading README.md"],
    ["read", { path: `${WT}/src/a.ts` }, "Reading src/a.ts"],
    ["read", { filePath: "/etc/hosts" }, "Reading /etc/hosts"],
    ["read", { filePath: "src/relative.ts" }, "Reading src/relative.ts"],
    ["read", { filePath: WT }, `Reading ${WT}`],
    ["edit", { filePath: `${WT}/src/a.ts`, oldString: "x", newString: "y" }, "Editing src/a.ts"],
    ["write", { filePath: `${WT}/src/new.ts`, content: "x" }, "Editing src/new.ts"],
    ["patch", { path: `${WT}/src/a.ts` }, "Editing src/a.ts"],
    ["glob", { pattern: "**/*.md" }, "Searching for **/*.md"],
    ["grep", { pattern: "TODO", path: "src" }, "Searching for TODO"],
    ["subagent", { description: "Find the callers", prompt: "..." }, "Running a subagent: Find the callers"],
    ["webfetch", { url: "https://opencode.ai/docs/plugins" }, "Reading the web: opencode.ai"],
    ["webfetch", { url: "not a url" }, "webfetch"],
    ["websearch", { query: "chokidar depth" }, "Reading the web: chokidar depth"],
    ["skill", { id: "plan-feature" }, "Loading the skill plan-feature"],
    ["question", { questions: [] }, "Asking you a question"],
    ["execute", { code: "return 1" }, "Running a script of tool calls"],
    ["read", {}, "read"],
    ["read", { filePath: "   " }, "read"],
    ["read", { filePath: 42 }, "read"],
    ["github_get_issue", { number: 3 }, "github_get_issue"],
    // Sessions on the claude-agent provider report Claude Code's tool names.
    ["Bash", { command: "ls", description: "List files" }, "List files"],
    ["Edit", { file_path: `${WT}/src/a.ts` }, "Editing src/a.ts"],
    ["MultiEdit", { file_path: `${WT}/src/a.ts` }, "Editing src/a.ts"],
    ["Write", { file_path: `${WT}/b.ts` }, "Editing b.ts"],
    ["Read", { file_path: `${WT}/README.md` }, "Reading README.md"],
    ["Grep", { pattern: "x" }, "Searching for x"],
    ["Glob", { pattern: "*.ts" }, "Searching for *.ts"],
    ["Agent", { description: "Review" }, "Running a subagent: Review"],
    ["Task", { description: "Review" }, "Running a subagent: Review"],
  ];

  test.each(TOOLS)("%s %j", (name, input, text) => {
    expect(toolText(name, input, WT)).toBe(text);
  });
});

describe("record: usage, limits and subagents", () => {
  const TOKENS = { input: 1, output: 2, reasoning: 0, cache: { read: 0, write: 0 } };
  const side: SessionEvent[] = [
    { kind: "usage", cost: 0.5, tokens: TOKENS },
    { kind: "limits", five_hour: { utilization: 0.3, resets_at: null } },
    { kind: "subagent", session_id: "ses_child" as SessionId, title: "Explore", state: "running" },
  ];

  test.each(side.map((e) => [e.kind, e] as const))("%s changes no status, no activity and no log", async (_, event) => {
    const root = await repoWithThreads("a");
    await recordIn(root, "a", S1, SAID);
    const before = { graph: graphText(root), activity: readActivity(root, "a"), log: readLogText(root) };
    expectQuietSuccess(await record(root, S1, worktreeDir(root, "a"), event));
    expect({ graph: graphText(root), activity: readActivity(root, "a"), log: readLogText(root) }).toEqual(before);
  });
});

describe("record logs status changes", () => {
  test("each change of status is one status entry; an event that keeps the status adds none", async () => {
    const root = await repoWithThreads("a");
    await recordIn(root, "a", S1, WORKING, "2026-12-01T10:00:00.000Z");
    await recordIn(root, "a", S1, tool("shell", { command: "ls" }));
    await recordIn(root, "a", S1, { kind: "working", text: "Carrying on after your answer" });
    await recordIn(root, "a", S1, SAID, "2026-12-01T10:01:00.000Z");
    expect(readLog(root)).toEqual([
      { at: "2026-12-01T10:00:00.000Z", kind: "status", id: "a", text: "a is building", data: { from: "queued", to: "building" } },
      { at: "2026-12-01T10:01:00.000Z", kind: "status", id: "a", text: "a needs you", data: { from: "building", to: "needs_you" } },
    ]);
  });

  test("done logs the move to done once", async () => {
    const root = await repoWithThreads("a");
    await recordIn(root, "a", S1, WORKING);
    await ok(root, ["done", "a"]);
    await ok(root, ["done", "a"]);
    expect(readLog(root).filter((e) => e.data?.to === "done")).toMatchObject([{ kind: "status", id: "a", data: { from: "building", to: "done" } }]);
  });
});

function readLogText(root: string): string | null {
  try {
    return readFileSync(join(root, ".atree", "log.jsonl"), "utf8");
  } catch {
    return null;
  }
}

function readLog(root: string): { at: string; kind: string; id?: string; text: string; data?: Record<string, unknown> }[] {
  return (readLogText(root) ?? "").split("\n").filter((l) => l !== "").map((l) => JSON.parse(l));
}

describe("statusFor and activityFor", () => {
  const ROOT = "/repo";
  const thread = { id: "api" as NodeId } as Thread;
  const SID = S1 as SessionId;
  const AT = "2026-11-28T10:00:00.000Z";
  const activity = (event: ActivityEvent) => activityFor(event, ROOT, thread, SID, AT);

  test("working builds; a permission, a question and last words need you; a tool call leaves the status alone", () => {
    expect(statusFor({ kind: "working" })).toBe("building");
    expect(statusFor({ kind: "working", text: "Carrying on after your answer" })).toBe("building");
    expect(statusFor({ kind: "permission", tool: "", input: {}, action: "edit", resources: [] })).toBe("needs_you");
    expect(statusFor({ kind: "question" })).toBe("needs_you");
    expect(statusFor({ kind: "said", text: "" })).toBe("needs_you");
    expect(statusFor({ kind: "tool", tool: "shell", input: {} })).toBeNull();
  });

  test("a permission names the tool call it asks for, with paths relative to the thread's worktree", () => {
    const input = { filePath: "/repo/.atree/worktrees/api/src/a.ts" };
    expect(activity({ kind: "permission", tool: "edit", input, action: "edit", resources: ["src/a.ts"] })).toEqual({
      session_id: SID,
      at: AT,
      kind: "permission",
      text: "Wants permission: Editing src/a.ts",
    });
  });

  test("a permission for a call the plugin never saw falls back to its action and resources", () => {
    expect(activity({ kind: "permission", tool: "", input: {}, action: "external_directory", resources: ["/etc", "/var"] }).text).toBe(
      "Wants permission: external_directory /etc, /var",
    );
    expect(activity({ kind: "permission", tool: "", input: {}, action: "bash", resources: [] }).text).toBe("Wants permission: bash");
  });

  test("a question, last words, and working each say what they are", () => {
    expect(activity({ kind: "question" })).toMatchObject({ kind: "permission", text: "Asks you a question" });
    expect(activity({ kind: "said", text: "   \n" })).toMatchObject({ kind: "said", text: "Finished its turn" });
    expect(activity({ kind: "working" })).toMatchObject({ kind: "working", text: "Working on your message" });
    expect(activity({ kind: "tool", tool: "shell", input: { command: "a\nb" } })).toMatchObject({ kind: "tool", text: "a" });
  });

  test("oneLine keeps the first non-blank line and folds its spaces", () => {
    expect(oneLine("\n\n  a   b \n c")).toBe("a b");
    expect(oneLine("")).toBe("");
    expect(oneLine("x".repeat(200))).toBe(`${"x".repeat(139)}…`);
  });
});

describe("Translator", () => {
  const ev = (type: string, data: Record<string, unknown>) => ({ type, data });
  const A = "ses_a";
  const B = "ses_b";

  test("a turn: working, a tool call with the name announced before its input, then the last words", () => {
    const t = new Translator();
    expect(t.translate(ev("session.execution.started", { sessionID: A }))).toEqual({ sessionID: A, event: { kind: "working" } });
    expect(t.translate(ev("session.tool.input.started", { sessionID: A, id: "call_1", name: "shell" }))).toBeNull();
    expect(t.translate(ev("session.tool.called", { sessionID: A, id: "call_1", input: { command: "ls" } }))).toEqual({
      sessionID: A,
      event: { kind: "tool", tool: "shell", input: { command: "ls" } },
    });
    expect(t.translate(ev("session.tool.success", { sessionID: A, id: "call_1" }))).toBeNull();
    expect(t.translate(ev("session.text.ended", { sessionID: A, text: "First thoughts." }))).toBeNull();
    expect(t.translate(ev("session.text.ended", { sessionID: A, text: "All done." }))).toBeNull();
    expect(t.translate(ev("session.text.ended", { sessionID: A, text: "  " }))).toBeNull();
    expect(t.translate(ev("session.execution.succeeded", { sessionID: A }))).toEqual({ sessionID: A, event: { kind: "said", text: "All done." } });
    // The last words go with the turn that said them.
    expect(t.translate(ev("session.execution.succeeded", { sessionID: A }))).toEqual({ sessionID: A, event: { kind: "said", text: "" } });
  });

  test("usage, and model limits from a step's native rateLimit; a step without limits is nothing", () => {
    const t = new Translator();
    const tokens = { input: 10, output: 4, reasoning: 1, cache: { read: 2, write: 3 } };
    expect(t.translate(ev("session.usage.updated", { sessionID: A, cost: 0.75, tokens }))).toEqual({ sessionID: A, event: { kind: "usage", cost: 0.75, tokens } });
    const native = { rateLimit: { unifiedWindows: { five_hour: { utilization: 0.42, resetsAt: 1_800_000_000 }, seven_day: { utilization: 0.1 } } } };
    expect(t.translate(ev("session.step.ended", { sessionID: A, native }))).toEqual({
      sessionID: A,
      event: {
        kind: "limits",
        five_hour: { utilization: 0.42, resets_at: new Date(1_800_000_000_000).toISOString() },
        seven_day: { utilization: 0.1, resets_at: null },
      },
    });
    expect(t.translate(ev("session.step.ended", { sessionID: A, native: {} }))).toBeNull();
    expect(t.translate(ev("session.step.ended", { sessionID: A }))).toBeNull();
  });

    test("a tool call it never saw announced uses its own name, else 'tool'", () => {
    const t = new Translator();
    expect(t.translate(ev("session.tool.called", { sessionID: A, id: "c", name: "grep", input: { pattern: "x" } }))?.event).toEqual({
      kind: "tool",
      tool: "grep",
      input: { pattern: "x" },
    });
    expect(t.translate(ev("session.tool.called", { sessionID: A, input: "not an object" }))?.event).toEqual({ kind: "tool", tool: "tool", input: {} });
  });

  test("a permission names the tool call it came from, while that call runs", () => {
    const t = new Translator();
    t.translate(ev("session.tool.input.started", { sessionID: A, id: "call_1", name: "edit" }));
    t.translate(ev("session.tool.called", { sessionID: A, id: "call_1", input: { filePath: "/r/a.ts" } }));
    const asked = { sessionID: A, source: { id: "call_1" }, action: "edit", resources: ["a.ts", 3] };
    expect(t.translate(ev("permission.asked", asked))).toEqual({
      sessionID: A,
      event: { kind: "permission", tool: "edit", input: { filePath: "/r/a.ts" }, action: "edit", resources: ["a.ts"] },
    });
    expect(t.translate(ev("permission.replied", { sessionID: A }))).toEqual({ sessionID: A, event: { kind: "working", text: "Carrying on after your answer" } });
    t.translate(ev("session.tool.failed", { sessionID: A, id: "call_1" }));
    expect(t.translate(ev("permission.asked", asked))?.event).toEqual({ kind: "permission", tool: "", input: {}, action: "edit", resources: ["a.ts"] });
    expect(t.translate(ev("permission.asked", { sessionID: A }))?.event).toEqual({ kind: "permission", tool: "", input: {}, action: "", resources: [] });
  });

  test("a form is a question, and its answer or cancel carries on; the session id may sit on the form", () => {
    const t = new Translator();
    expect(t.translate(ev("form.created", { form: { sessionID: A } }))).toEqual({ sessionID: A, event: { kind: "question" } });
    expect(t.translate(ev("form.created", { sessionID: B }))).toEqual({ sessionID: B, event: { kind: "question" } });
    for (const type of ["form.replied", "form.cancelled"]) {
      expect(t.translate(ev(type, { sessionID: A }))).toEqual({ sessionID: A, event: { kind: "working", text: "Carrying on after your answer" } });
    }
  });

  test("a failed turn says its error, and an interrupted one its last words or that it stopped", () => {
    const t = new Translator();
    t.translate(ev("session.text.ended", { sessionID: A, text: "Halfway." }));
    expect(t.translate(ev("session.execution.failed", { sessionID: A, error: { message: "rate limited" } }))?.event).toEqual({
      kind: "said",
      text: "Stopped with an error: rate limited",
    });
    expect(t.translate(ev("session.execution.failed", { sessionID: A }))?.event).toEqual({ kind: "said", text: "Stopped with an error: no message" });
    // A failed turn's words do not outlive it.
    expect(t.translate(ev("session.execution.interrupted", { sessionID: A }))?.event).toEqual({ kind: "said", text: "Stopped" });
    t.translate(ev("session.text.ended", { sessionID: A, text: "Got this far." }));
    expect(t.translate(ev("session.execution.interrupted", { sessionID: A }))?.event).toEqual({ kind: "said", text: "Got this far." });
  });

  test("a new turn forgets the last turn's words, and each session keeps its own", () => {
    const t = new Translator();
    t.translate(ev("session.text.ended", { sessionID: A, text: "A's words." }));
    t.translate(ev("session.text.ended", { sessionID: B, text: "B's words." }));
    expect(t.translate(ev("session.execution.succeeded", { sessionID: B }))?.event).toEqual({ kind: "said", text: "B's words." });
    t.translate(ev("session.execution.started", { sessionID: A }));
    expect(t.translate(ev("session.execution.succeeded", { sessionID: A }))?.event).toEqual({ kind: "said", text: "" });
  });

  test("an event with no session, or of a type atree does not show, gives nothing", () => {
    const t = new Translator();
    expect(t.translate(ev("session.execution.started", {}))).toBeNull();
    expect(t.translate({ type: "session.execution.started" })).toBeNull();
    expect(t.translate(ev("session.updated", { sessionID: A }))).toBeNull();
    expect(t.translate(ev("message.part.delta", { sessionID: A, text: "x" }))).toBeNull();
  });
});

describe("RecordQueue", () => {
  const at = "2026-11-28T10:00:00.000Z";
  const r = (session: string, event: SessionEvent) => ({ session_id: session as SessionId, cwd: "/repo", at, event });
  const tick = () => new Promise((res) => setImmediate(res));

  /** A run that finishes each record only when the test says so. */
  function gated() {
    const ran: string[] = [];
    const gates: (() => void)[] = [];
    const run = (rec: ReturnType<typeof r>) => {
      ran.push(`${rec.session_id}:${rec.event.kind}:${rec.event.kind === "tool" ? rec.event.tool : ""}`);
      return new Promise<void>((res) => gates.push(res));
    };
    const finish = async () => {
      gates.shift()?.();
      await tick();
    };
    return { ran, run, finish };
  }

  test("runs one record at a time, in order", async () => {
    const g = gated();
    const q = new RecordQueue(g.run);
    q.push(r("ses_a", { kind: "working" }));
    q.push(r("ses_a", { kind: "said", text: "x" }));
    q.push(r("ses_b", { kind: "question" }));
    await tick();
    expect(g.ran).toEqual(["ses_a:working:"]);
    await g.finish();
    expect(g.ran).toEqual(["ses_a:working:", "ses_a:said:"]);
    await g.finish();
    await g.finish();
    expect(g.ran).toEqual(["ses_a:working:", "ses_a:said:", "ses_b:question:"]);
  });

  test("a tool record waiting behind a tool record of the same session replaces it", async () => {
    const g = gated();
    const q = new RecordQueue(g.run);
    q.push(r("ses_a", { kind: "working" }));
    q.push(r("ses_a", { kind: "tool", tool: "read", input: {} }));
    q.push(r("ses_a", { kind: "tool", tool: "grep", input: {} }));
    q.push(r("ses_a", { kind: "tool", tool: "edit", input: {} }));
    q.push(r("ses_b", { kind: "tool", tool: "shell", input: {} }));
    q.push(r("ses_a", { kind: "tool", tool: "write", input: {} }));
    q.push(r("ses_a", { kind: "said", text: "x" }));
    q.push(r("ses_a", { kind: "tool", tool: "glob", input: {} }));
    for (let i = 0; i < 8; i++) await g.finish();
    expect(g.ran).toEqual(["ses_a:working:", "ses_a:tool:edit", "ses_b:tool:shell", "ses_a:tool:write", "ses_a:said:", "ses_a:tool:glob"]);
  });

  test("a tool record already running is not replaced", async () => {
    const g = gated();
    const q = new RecordQueue(g.run);
    q.push(r("ses_a", { kind: "tool", tool: "read", input: {} }));
    q.push(r("ses_a", { kind: "tool", tool: "grep", input: {} }));
    await g.finish();
    await g.finish();
    expect(g.ran).toEqual(["ses_a:tool:read", "ses_a:tool:grep"]);
  });

  test("a record that fails does not stop the ones after it", async () => {
    const ran: string[] = [];
    const q = new RecordQueue(async (rec) => {
      ran.push(rec.event.kind);
      if (rec.event.kind === "working") throw new Error("atree record crashed");
    });
    q.push(r("ses_a", { kind: "working" }));
    q.push(r("ses_a", { kind: "question" }));
    for (let i = 0; i < 3; i++) await tick();
    expect(ran).toEqual(["working", "question"]);
  });
});
