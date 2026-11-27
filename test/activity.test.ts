import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, test } from "vitest";
import {
  activityPath,
  cli,
  graphPath,
  graphText,
  hookCommands,
  ok,
  payload,
  pluginHooks,
  readActivity,
  tempDir,
  tempRepo,
  worktreeDir,
} from "./helpers.js";

const S1 = "55555555-5555-4555-8555-555555555555";
const S2 = "66666666-6666-4666-8666-666666666666";

async function repoWithThreads(...ids: string[]): Promise<string> {
  const root = tempRepo();
  await ok(root, ["init", "Feature"]);
  for (const id of ids) await ok(root, ["add", id, "--title", id, "--mode", "build"]);
  return root;
}

function expectQuietSuccess(r: { code: number | null; stdout: string; stderr: string }): void {
  expect(r).toEqual({ code: 0, stdout: "", stderr: "" });
}

const toolCall = (event: string, cwd: string, tool_name: string, tool_input: Record<string, unknown>, session = S1) =>
  payload(event, session, cwd, { tool_name, tool_input });

describe("activity never breaks a session", () => {
  test("exits 0 silently outside any git repo", async () => {
    const dir = tempDir();
    expectQuietSuccess(await cli(dir, ["activity"], toolCall("PreToolUse", dir, "Read", { file_path: "/x" })));
  });

  test("exits 0 silently in a git repo with no graph, and writes nothing", async () => {
    const root = tempRepo();
    expectQuietSuccess(await cli(root, ["activity"], toolCall("PreToolUse", worktreeDir(root, "a"), "Read", { file_path: "/x" })));
    expect(existsSync(join(root, ".atree"))).toBe(false);
  });

  test("exits 0 silently and writes nothing when no node matches", async () => {
    const root = await repoWithThreads("a");
    for (const cwd of [root, worktreeDir(root, "not-in-graph")]) {
      expectQuietSuccess(await cli(root, ["activity"], toolCall("PreToolUse", cwd, "Read", { file_path: "/x" })));
    }
    expect(readActivity(root, "a")).toBeNull();
    expect(readActivity(root, "not-in-graph")).toBeNull();
  });

  test("exits 0 silently and writes nothing on stdin that is not a hook payload it uses", async () => {
    const root = await repoWithThreads("a");
    const cwd = worktreeDir(root, "a");
    for (const input of [
      "",
      "not json",
      "{}",
      '{"session_id": 3}',
      payload("PreToolUse", S1, cwd),
      payload("Notification", S1, cwd, { notification_type: "idle_prompt" }),
      payload("SessionStart", S1, cwd),
    ]) {
      expectQuietSuccess(await cli(root, ["activity"], input));
    }
    expect(readActivity(root, "a")).toBeNull();
  });

  test("ignores extra arguments", async () => {
    const root = await repoWithThreads("a");
    expectQuietSuccess(await cli(root, ["activity", "extra", "--flag"], payload("UserPromptSubmit", S1, worktreeDir(root, "a"))));
    expect(readActivity(root, "a")?.kind).toBe("working");
  });
});

describe("activity leaves the graph alone", () => {
  test("graph.json is byte-identical and unmodified after every kind of activity", async () => {
    const root = await repoWithThreads("a");
    const cwd = worktreeDir(root, "a");
    const before = { text: graphText(root), mtime: statSync(graphPath(root)).mtimeMs };
    await ok(root, ["activity"], payload("UserPromptSubmit", S1, cwd, { prompt: "secret plans" }));
    await ok(root, ["activity"], toolCall("PreToolUse", cwd, "Bash", { command: "ls" }));
    await ok(root, ["activity"], toolCall("PermissionRequest", cwd, "Bash", { command: "ls" }));
    await ok(root, ["activity"], payload("Stop", S1, cwd, { last_assistant_message: "Done." }));
    expect({ text: graphText(root), mtime: statSync(graphPath(root)).mtimeMs }).toEqual(before);
  });

  test("never stores the prompt text", async () => {
    const root = await repoWithThreads("a");
    await ok(root, ["activity"], payload("UserPromptSubmit", S1, worktreeDir(root, "a"), { prompt: "secret plans" }));
    expect(readFileSync(activityPath(root, "a"), "utf8")).not.toContain("secret");
  });
});

describe("activity finds the node the way mark does", () => {
  test("by the worktree name in cwd, including a subfolder", async () => {
    const root = await repoWithThreads("a", "b");
    await ok(root, ["activity"], payload("UserPromptSubmit", S1, join(worktreeDir(root, "b"), "src")));
    expect(readActivity(root, "b")).toMatchObject({ session_id: S1, kind: "working" });
    expect(readActivity(root, "a")).toBeNull();
  });

  test("by the session_id mark recorded, whatever the cwd, and that match wins over the worktree", async () => {
    const root = await repoWithThreads("a", "b");
    await ok(root, ["mark", "building"], payload("UserPromptSubmit", S1, worktreeDir(root, "a")));
    await ok(root, ["activity"], payload("Stop", S1, worktreeDir(root, "b"), { last_assistant_message: "Done." }));
    expect(readActivity(root, "a")).toMatchObject({ session_id: S1, kind: "said", text: "Done." });
    expect(readActivity(root, "b")).toBeNull();
  });

  test("keeps only the latest activity per thread", async () => {
    const root = await repoWithThreads("a");
    const cwd = worktreeDir(root, "a");
    await ok(root, ["activity"], toolCall("PreToolUse", cwd, "Read", { file_path: join(cwd, "a.ts") }));
    await ok(root, ["activity"], toolCall("PreToolUse", cwd, "Read", { file_path: join(cwd, "b.ts") }, S2));
    expect(readActivity(root, "a")).toMatchObject({ session_id: S2, kind: "tool", text: "Reading b.ts" });
  });

  test("an event that fired earlier never replaces one that fired later but finished first", async () => {
    // Claude Code starts PermissionRequest about 44 ms after PreToolUse for the same call, and async hooks race.
    const root = await repoWithThreads("a");
    const cwd = worktreeDir(root, "a");
    const later = { session_id: S1, at: new Date(Date.now() + 60_000).toISOString(), kind: "permission", text: "Wants permission: ls" };
    mkdirSync(dirname(activityPath(root, "a")), { recursive: true });
    writeFileSync(activityPath(root, "a"), JSON.stringify(later));
    expectQuietSuccess(await cli(root, ["activity"], toolCall("PreToolUse", cwd, "Bash", { command: "ls" })));
    expect(readActivity(root, "a")).toEqual(later);
  });

  test("records when it happened as an ISO time", async () => {
    const root = await repoWithThreads("a");
    const before = Date.now();
    await ok(root, ["activity"], payload("UserPromptSubmit", S1, worktreeDir(root, "a")));
    const at = Date.parse(readActivity(root, "a")!.at);
    expect(readActivity(root, "a")!.at).toBe(new Date(at).toISOString());
    expect(at).toBeGreaterThanOrEqual(before - 1000);
    expect(at).toBeLessThanOrEqual(Date.now());
  });
});

describe("activity records where the session keeps its conversation", () => {
  test("stores the payload's transcript_path with every kind of activity", async () => {
    const root = await repoWithThreads("a");
    const cwd = worktreeDir(root, "a");
    const transcript_path = "/home/user/.claude/projects/-repo/55555555-5555-4555-8555-555555555555.jsonl";
    const events = [
      payload("UserPromptSubmit", S1, cwd, { transcript_path }),
      payload("PreToolUse", S1, cwd, { transcript_path, tool_name: "Bash", tool_input: { command: "ls" } }),
      payload("PermissionRequest", S1, cwd, { transcript_path, tool_name: "Bash", tool_input: { command: "ls" } }),
      payload("Stop", S1, cwd, { transcript_path, last_assistant_message: "Done." }),
    ];
    for (const input of events) {
      await ok(root, ["activity"], input);
      expect(readActivity(root, "a")?.transcript).toBe(transcript_path);
    }
  });

  test("a captured hook payload records its transcript_path", async () => {
    const root = await repoWithThreads("a");
    const raw = JSON.parse(readFileSync(new URL("./fixtures/hooks/tmux.PreToolUse.2026-11-27T16-08-25-180Z.json", import.meta.url), "utf8"));
    await ok(root, ["activity"], JSON.stringify({ ...raw, cwd: worktreeDir(root, "a") }));
    expect(readActivity(root, "a")).toMatchObject({ kind: "tool", transcript: raw.transcript_path });
  });

  test("leaves it out when the payload has none, or one that is not an absolute .jsonl path", async () => {
    const root = await repoWithThreads("a");
    const cwd = worktreeDir(root, "a");
    for (const transcript_path of [undefined, "", "relative/t.jsonl", "/etc/passwd", 42]) {
      await ok(root, ["activity"], payload("UserPromptSubmit", S1, cwd, transcript_path === undefined ? {} : { transcript_path }));
      expect(readActivity(root, "a"), String(transcript_path)).toMatchObject({ kind: "working" });
      expect(readActivity(root, "a")).not.toHaveProperty("transcript");
    }
  });
});

describe("activity text", () => {
  // Each row: tool_name, tool_input, expected text. WT/ in a value stands for the worktree folder.
  const TOOLS: [string, Record<string, string>, string][] = [
    ["Bash", { command: "npm test", description: "Run the test suite" }, "Run the test suite"],
    ["Bash", { command: "git status\ngit diff" }, "git status"],
    ["Edit", { file_path: "WT/src/a.ts", old_string: "x", new_string: "y" }, "Editing src/a.ts"],
    ["Write", { file_path: "WT/src/new.ts", content: "x" }, "Editing src/new.ts"],
    ["MultiEdit", { file_path: "WT/src/a.ts" }, "Editing src/a.ts"],
    ["NotebookEdit", { notebook_path: "WT/nb/a.ipynb", new_source: "x" }, "Editing nb/a.ipynb"],
    ["Read", { file_path: "WT/README.md" }, "Reading README.md"],
    ["Read", { file_path: "/etc/hosts" }, "Reading /etc/hosts"],
    ["Grep", { pattern: "TODO", path: "src" }, "Searching for TODO"],
    ["Glob", { pattern: "**/*.md" }, "Searching for **/*.md"],
    ["Agent", { description: "Find the callers", prompt: "...", subagent_type: "Explore" }, "Running a subagent: Find the callers"],
    ["Task", { description: "Review the diff", prompt: "..." }, "Running a subagent: Review the diff"],
    ["WebFetch", { url: "https://code.claude.com/docs/en/hooks", prompt: "..." }, "Reading the web: code.claude.com"],
    ["WebSearch", { query: "chokidar depth" }, "Reading the web: chokidar depth"],
    ["mcp__github__get_issue", { number: "3" }, "mcp__github__get_issue"],
    ["Read", {}, "Read"],
    ["WebFetch", { url: "not a url" }, "WebFetch"],
  ];

  test.each(TOOLS)("PreToolUse %s %j", async (tool, input, text) => {
    const root = await repoWithThreads("a");
    const cwd = worktreeDir(root, "a");
    const absolute = Object.fromEntries(Object.entries(input).map(([k, v]) => [k, v.replace(/^WT\//, `${cwd}/`)]));
    expectQuietSuccess(await cli(root, ["activity"], toolCall("PreToolUse", join(cwd, "src"), tool, absolute)));
    expect(readActivity(root, "a")).toMatchObject({ kind: "tool", text });
  });

  test("PermissionRequest says what it wants permission for", async () => {
    const root = await repoWithThreads("a");
    const cwd = worktreeDir(root, "a");
    await ok(root, ["activity"], toolCall("PermissionRequest", cwd, "Edit", { file_path: join(cwd, "src/a.ts") }));
    expect(readActivity(root, "a")).toMatchObject({ kind: "permission", text: "Wants permission: Editing src/a.ts" });
  });

  test("Stop keeps the first non-blank line of the last message", async () => {
    const root = await repoWithThreads("a");
    await ok(root, ["activity"], payload("Stop", S1, worktreeDir(root, "a"), { last_assistant_message: "\n\n  Shipped it.  \nDetails follow." }));
    expect(readActivity(root, "a")).toMatchObject({ kind: "said", text: "Shipped it." });
  });

  test("Stop with no last message still replaces what came before", async () => {
    const root = await repoWithThreads("a");
    const cwd = worktreeDir(root, "a");
    await ok(root, ["activity"], toolCall("PreToolUse", cwd, "Bash", { command: "ls" }));
    await ok(root, ["activity"], payload("Stop", S1, cwd));
    expect(readActivity(root, "a")).toMatchObject({ kind: "said", text: "Finished its turn" });
  });

  test("every text is one line of at most 140 characters, cut at a word", async () => {
    const root = await repoWithThreads("a");
    const long = `${"word ".repeat(60)}end`;
    await ok(root, ["activity"], toolCall("PreToolUse", worktreeDir(root, "a"), "Bash", { command: long, description: long }));
    const text = readActivity(root, "a")!.text;
    expect(text.length).toBeLessThanOrEqual(140);
    expect(text).toMatch(/^(word )+word…$/);
  });
});

describe("hooks.json", () => {
  const all = Object.keys(pluginHooks.hooks).flatMap((event) =>
    pluginHooks.hooks[event]!.flatMap((e) => e.hooks.map((h) => ({ event, ...h }))),
  );

  test("runs activity, in the background, for exactly the events it describes", () => {
    const activity = all.filter((h) => / activity$/.test(h.command));
    expect(activity.map((h) => h.event).sort()).toEqual(["PermissionRequest", "PreToolUse", "Stop", "UserPromptSubmit"]);
    for (const h of activity) expect(h, h.event).toMatchObject({ type: "command", async: true });
  });

  test("keeps every mark hook blocking, as before", () => {
    const marks = all.filter((h) => / mark /.test(h.command));
    expect(marks.map((h) => h.event).sort()).toEqual(["Notification", "Stop", "UserPromptSubmit"]);
    for (const h of marks) expect(h.async, h.event).toBeUndefined();
  });

  test("an activity hook fires for any tool", () => {
    for (const tool_name of ["Bash", "Read", "mcp__x__y"]) {
      for (const hook_event_name of ["PreToolUse", "PermissionRequest"]) {
        expect(hookCommands(pluginHooks, { hook_event_name, tool_name }).length).toBe(1);
      }
    }
  });
});
