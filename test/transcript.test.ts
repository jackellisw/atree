import { describe, expect, test } from "vitest";
import { SHOWN, visibleMessages } from "../src/transcript.js";

const WT = "/repo/.atree/worktrees/api";
const T0 = Date.parse("2026-11-28T10:00:00.000Z");
const at = (i: number) => new Date(T0 + i * 1000).toISOString();

type Extra = Record<string, unknown>;
/** Messages in the shape GET /api/session/<id>/message lists them. `i` orders them and sets their time. */
const user = (i: number, text: string, extra: Extra = {}) => ({ id: `msg_${i}`, sessionID: "ses_api1", type: "user", text, time: { created: T0 + i * 1000 }, ...extra });
const assistant = (i: number, content: unknown[], extra: Extra = {}) => ({
  id: `msg_${i}`,
  sessionID: "ses_api1",
  type: "assistant",
  agent: "build",
  model: { id: "claude-opus-5-5", providerID: "anthropic" },
  content,
  time: { created: T0 + i * 1000, completed: T0 + i * 1000 + 500 },
  ...extra,
});
const text = (t: string) => ({ type: "text", text: t });
const reasoning = (t: string) => ({ type: "reasoning", text: t });
const toolCall = (name: string, input: Extra, status = "completed") => ({
  type: "tool",
  id: "call_1",
  name,
  state: { status, input, ...(status === "completed" ? { output: "the tool's output", title: "t" } : {}) },
});
/** The service lists newest first. */
const newestFirst = (...oldestFirst: unknown[]) => [...oldestFirst].reverse();

describe("visibleMessages", () => {
  test("turns a session's messages, newest first, into the conversation, oldest first", () => {
    const listed = newestFirst(
      user(0, "Use the shell tool to run: touch spike.txt. Then reply done."),
      assistant(1, [reasoning("The user wants a file."), toolCall("shell", { command: "touch spike.txt", description: "Create spike.txt" }), text("done")]),
    );
    expect(visibleMessages(listed, WT)).toEqual([
      { role: "user", text: "Use the shell tool to run: touch spike.txt. Then reply done.", at: at(0) },
      { role: "tool", text: "Create spike.txt", at: at(1) },
      { role: "assistant", text: "done", at: at(1) },
    ]);
  });

  test("keeps user and assistant text in full, paragraphs and code fences included", () => {
    const said = "First paragraph.\n\nSecond one:\n\n```ts\nconst x = 1;\n```\n";
    expect(visibleMessages(newestFirst(user(0, "Fix the retry cap.\nIt should be per tenant."), assistant(1, [text(said)])), WT)).toEqual([
      { role: "user", text: "Fix the retry cap.\nIt should be per tenant.", at: at(0) },
      { role: "assistant", text: said, at: at(1) },
    ]);
  });

  test("shows each tool call as one line in the activity's words, with paths relative to the worktree", () => {
    const calls = assistant(0, [
      text("Let me look."),
      toolCall("read", { filePath: `${WT}/src/retry.ts` }),
      toolCall("shell", { command: "npm test\nnpm run lint", description: "Run the test suite" }, "running"),
      toolCall("shell", { command: "git status\ngit diff" }, "pending"),
      toolCall("github_get_issue", { number: 3 }, "error"),
      { type: "tool", name: "grep" },
      { type: "tool", name: "glob", state: {} },
    ]);
    expect(visibleMessages([calls], WT)).toEqual([
      { role: "assistant", text: "Let me look.", at: at(0) },
      { role: "tool", text: "Reading src/retry.ts", at: at(0) },
      { role: "tool", text: "Run the test suite", at: at(0) },
      { role: "tool", text: "git status", at: at(0) },
      { role: "tool", text: "github_get_issue", at: at(0) },
      { role: "tool", text: "grep", at: at(0) },
      { role: "tool", text: "glob", at: at(0) },
    ]);
  });

  test("hides reasoning, other kinds of content, other kinds of message and empty text", () => {
    const hidden = newestFirst(
      assistant(0, [reasoning("secret reasoning"), { type: "file", url: "file:///x" }, { type: "step-start" }, text("   \n ")]),
      user(1, ""),
      user(2, "  \n"),
      { id: "msg_3", type: "compaction", text: "A summary of the session so far.", time: { created: T0 } },
      { id: "msg_4", type: "system", text: "You are an agent.", time: { created: T0 } },
      { id: "msg_5", type: "synthetic", text: "atree viewer: http://127.0.0.1:4317/", time: { created: T0 } },
    );
    expect(visibleMessages(hidden, WT)).toEqual([]);
  });

  test("skips anything that does not fit, and keeps the rest", () => {
    const messy = newestFirst(
      null,
      42,
      "a string",
      [],
      {},
      { type: "user", time: { created: T0 } },
      { type: "user", text: "bad time", time: { created: "yesterday" } },
      { type: "user", text: "no time" },
      { type: "assistant", content: "not an array", time: { created: T0 } },
      { type: "assistant", content: [text("no time")] },
      assistant(1, [{ type: "text" }, { type: "text", text: 5 }, text("kept"), "a bare string", null, { type: "tool", name: 7 }, toolCall("grep", { pattern: "TODO" })]),
    );
    expect(visibleMessages(messy, WT)).toEqual([
      { role: "assistant", text: "kept", at: at(1) },
      { role: "tool", text: "Searching for TODO", at: at(1) },
    ]);
  });

  test("ignores fields it does not name", () => {
    const extra = { parentID: "msg_0", cost: 0.01, tokens: { input: 3 }, error: null };
    expect(visibleMessages([user(0, "hi", extra), assistant(1, [text("hello")], extra)].reverse(), WT)).toEqual([
      { role: "user", text: "hi", at: at(0) },
      { role: "assistant", text: "hello", at: at(1) },
    ]);
  });

  test(`keeps the latest ${SHOWN} lines, oldest first`, () => {
    const listed = newestFirst(...Array.from({ length: 45 }, (_, i) => user(i, `message ${i}`)));
    const messages = visibleMessages(listed, WT);
    expect(SHOWN).toBe(40);
    expect(messages).toHaveLength(40);
    expect(messages[0]?.text).toBe("message 5");
    expect(messages.at(-1)?.text).toBe("message 44");
  });

  test("counts lines, not messages, so a message with many tool calls shows its latest ones", () => {
    const busy = assistant(1, Array.from({ length: 50 }, (_, i) => toolCall("shell", { command: `step ${i}` })));
    const messages = visibleMessages(newestFirst(user(0, "go"), busy), WT);
    expect(messages).toHaveLength(40);
    expect(messages[0]?.text).toBe("step 10");
    expect(messages.at(-1)?.text).toBe("step 49");
  });

  test("leaves the list it is given as it was", () => {
    const listed = newestFirst(user(0, "a"), user(1, "b"));
    const copy = structuredClone(listed);
    visibleMessages(listed, WT);
    expect(listed).toEqual(copy);
  });
});
