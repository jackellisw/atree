import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { readTranscript, visibleMessages } from "../src/transcript.js";
import { tempDir } from "./helpers.js";

const FIXTURE = new URL("./fixtures/transcripts/bg-touch-spike.jsonl", import.meta.url);
const WT = "/repo/.claude/worktrees/api";
const AT = "2026-11-27T13:00:00.000Z";

type Extra = Record<string, unknown>;
const line = (type: string, content: unknown, extra: Extra = {}) =>
  JSON.stringify({ type, isSidechain: false, timestamp: AT, message: { role: type, content }, ...extra });
const user = (content: unknown, extra?: Extra) => line("user", content, extra);
const assistant = (content: unknown, extra?: Extra) => line("assistant", content, extra);
const text = (t: string) => ({ type: "text", text: t });
const toolUse = (name: string, input: Extra) => ({ type: "tool_use", id: "toolu_1", name, input });
const jsonl = (...lines: string[]) => lines.join("\n") + "\n";

describe("visibleMessages on a captured transcript", () => {
  test("shows the prompt and the tool call, and skips thinking, attachments and bookkeeping lines", () => {
    const messages = visibleMessages(readFileSync(FIXTURE, "utf8"), "/tmp/tmp.FFfWyYLPiX/.claude/worktrees/spike-bg");
    expect(messages).toEqual([
      { role: "user", text: "Use the Bash tool to run: touch spike.txt. Then reply done.", at: "2026-11-27T13:26:59.760Z" },
      { role: "tool", text: "Create spike.txt in the current worktree and confirm it exists", at: "2026-11-27T13:27:02.266Z" },
    ]);
  });
});

describe("visibleMessages", () => {
  test("keeps user and assistant text in full, paragraphs and code fences included", () => {
    const said = "First paragraph.\n\nSecond one:\n\n```ts\nconst x = 1;\n```\n";
    expect(visibleMessages(jsonl(user("Fix the retry cap.\nIt should be per tenant."), assistant([text(said)])), WT)).toEqual([
      { role: "user", text: "Fix the retry cap.\nIt should be per tenant.", at: AT },
      { role: "assistant", text: said, at: AT },
    ]);
  });

  test("takes content as a string or as blocks, on either side", () => {
    expect(visibleMessages(jsonl(user([text("as blocks")]), assistant("as a string")), WT)).toEqual([
      { role: "user", text: "as blocks", at: AT },
      { role: "assistant", text: "as a string", at: AT },
    ]);
  });

  test("shows each tool call as one line in the activity's words, with paths relative to the worktree", () => {
    const calls = assistant([
      text("Let me look."),
      toolUse("Read", { file_path: `${WT}/src/retry.ts` }),
      toolUse("Bash", { command: "npm test\nnpm run lint", description: "Run the test suite" }),
      toolUse("Bash", { command: "git status\ngit diff" }),
      toolUse("mcp__github__get_issue", { number: 3 }),
    ]);
    expect(visibleMessages(jsonl(calls), WT)).toEqual([
      { role: "assistant", text: "Let me look.", at: AT },
      { role: "tool", text: "Reading src/retry.ts", at: AT },
      { role: "tool", text: "Run the test suite", at: AT },
      { role: "tool", text: "git status", at: AT },
      { role: "tool", text: "mcp__github__get_issue", at: AT },
    ]);
  });

  test("hides thinking, tool results, meta lines, subagent lines and empty text", () => {
    const hidden = jsonl(
      assistant([{ type: "thinking", thinking: "secret reasoning", signature: "x" }]),
      user([{ type: "tool_result", tool_use_id: "toolu_1", content: "file contents" }]),
      user("<local-command-caveat>Caveat</local-command-caveat>", { isMeta: true }),
      assistant([text("a subagent talking")], { isSidechain: true }),
      user("a subagent's prompt", { isSidechain: true }),
      assistant([text("   \n ")]),
      user(""),
    );
    expect(visibleMessages(hidden, WT)).toEqual([]);
  });

  test("skips blank lines, lines that are not JSON, unknown types and unknown blocks, and keeps the rest", () => {
    const messy = [
      "",
      "   ",
      "not json",
      "42",
      "null",
      "[]",
      JSON.stringify({ type: "summary", summary: "x" }),
      JSON.stringify({ type: "system", content: "x", timestamp: AT }),
      JSON.stringify({ type: "user", timestamp: AT }),
      JSON.stringify({ type: "user", timestamp: 7, message: { content: "bad time" } }),
      JSON.stringify({ type: "assistant", timestamp: AT, message: { content: 5 } }),
      assistant([{ type: "server_tool_use", name: "web_search" }, text("kept"), { type: "image", source: {} }, "a bare string"]),
      assistant([{ type: "tool_use", name: "Bash" }, toolUse("Grep", { pattern: "TODO" })]),
    ].join("\n");
    expect(visibleMessages(messy, WT)).toEqual([
      { role: "assistant", text: "kept", at: AT },
      { role: "tool", text: "Searching for TODO", at: AT },
    ]);
  });

  test("skips a last line cut off mid-write", () => {
    const whole = assistant([text("whole")]);
    const cut = assistant([text("cut off")]).slice(0, 30);
    expect(visibleMessages(`${whole}\n${cut}`, WT)).toEqual([{ role: "assistant", text: "whole", at: AT }]);
  });

  test("hides the text Claude Code puts in a user line itself, on its own or as a block", () => {
    const tags = [
      "task-notification",
      "command-name",
      "command-message",
      "command-args",
      "local-command-stdout",
      "local-command-stderr",
      "local-command-caveat",
      "system-reminder",
      "bash-input",
      "bash-stdout",
      "bash-stderr",
      "user-prompt-submit-hook",
    ];
    const injected = tags.flatMap((tag) => [
      user(`\n  <${tag}>from Claude Code</${tag}>`, { origin: { kind: "task-notification" } }),
      user([text(`<${tag}>from Claude Code</${tag}>`), text("typed beside it")]),
    ]);
    expect(visibleMessages(jsonl(...injected), WT).map((m) => m.text)).toEqual(tags.map(() => "typed beside it"));
  });

  test("hides the summary a compaction writes as a user line", () => {
    const summary = user("This session is being continued from a previous conversation.", { isCompactSummary: true });
    expect(visibleMessages(jsonl(summary), WT)).toEqual([]);
  });

  test("keeps a typed prompt that carries an origin, or that names a tag after its start", () => {
    const typed = user("Fix the retry cap.", { origin: { kind: "human" }, promptSource: "typed" });
    const mentions = user("Why does <system-reminder> show up in the log?");
    expect(visibleMessages(jsonl(typed, mentions), WT).map((m) => m.text)).toEqual(["Fix the retry cap.", "Why does <system-reminder> show up in the log?"]);
  });

  test("keeps the latest 40 messages, oldest first", () => {
    const lines = Array.from({ length: 45 }, (_, i) => user(`message ${i}`));
    const messages = visibleMessages(jsonl(...lines), WT);
    expect(messages).toHaveLength(40);
    expect(messages[0]?.text).toBe("message 5");
    expect(messages.at(-1)?.text).toBe("message 44");
  });
});

describe("readTranscript", () => {
  test("reads a small file whole", () => {
    const file = join(tempDir(), "t.jsonl");
    writeFileSync(file, jsonl(user("first"), assistant([text("second")])));
    expect(readTranscript(file, WT).map((m) => m.text)).toEqual(["first", "second"]);
  });

  test("reads only the tail of a large file and drops the line the cut lands in", () => {
    const file = join(tempDir(), "t.jsonl");
    const old = user(`old ${"x".repeat(5000)}`);
    const recent = [user("recent one"), assistant([text("recent two")])];
    writeFileSync(file, jsonl(old, ...recent));
    const tail = recent.join("\n").length + 20;
    expect(readTranscript(file, WT, tail).map((m) => m.text)).toEqual(["recent one", "recent two"]);
  });

  test("keeps a whole line that starts exactly where the tail starts", () => {
    const file = join(tempDir(), "t.jsonl");
    const kept = user("starts at the cut");
    writeFileSync(file, jsonl(user("before"), kept));
    expect(readTranscript(file, WT, Buffer.byteLength(kept) + 1).map((m) => m.text)).toEqual(["starts at the cut"]);
  });

  test("reads back past lines of several MB until it has the latest 40 messages", () => {
    const file = join(tempDir(), "t.jsonl");
    const mb = (n: number) => "x".repeat(n * 1024 * 1024);
    const said = Array.from({ length: 45 }, (_, i) => user(`message ${i}`));
    const blobs = [
      JSON.stringify({ type: "api-request-blob", timestamp: AT, blob: mb(2.3) }),
      user([{ type: "tool_result", tool_use_id: "toolu_1", content: [{ type: "image", source: { data: mb(2.1) } }] }]),
      JSON.stringify({ type: "api-request-blob", timestamp: AT, blob: mb(1.3) }),
    ];
    writeFileSync(file, jsonl(...said.slice(0, 20), ...blobs, ...said.slice(20), ...blobs));
    const texts = readTranscript(file, WT).map((m) => m.text);
    expect(texts).toHaveLength(40);
    expect(texts[0]).toBe("message 5");
    expect(texts.at(-1)).toBe("message 44");
  });

  test("keeps each message whole when lines cross the chunks it reads", () => {
    const file = join(tempDir(), "t.jsonl");
    const said = Array.from({ length: 45 }, (_, i) => `message ${i} ${"y".repeat(300 * 1024)}`);
    writeFileSync(file, jsonl(...said.map((t) => user(t))));
    expect(readTranscript(file, WT)).toEqual(said.slice(5).map((t) => ({ role: "user", text: t, at: AT })));
  });

  test("throws for a file that does not exist", () => {
    expect(() => readTranscript(join(tempDir(), "missing.jsonl"), WT)).toThrow(expect.objectContaining({ code: "ENOENT" }));
  });
});
