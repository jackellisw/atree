import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { describe, expect, test } from "vitest";
import type { SessionEvent } from "../src/hooks.js";
import type { Activity, Thread } from "../src/schema.js";
import { NOTIFY_ENV, findNotifySend, notifyEnv, notifyNeedsYou, notifyOn } from "../src/notify.js";
import { type ShellCreateBefore, hookShell } from "../src/plugin/shell.js";
import { ENV, cli, node, ok, recorded, tempDir, tempRepo, worktreeDir } from "./helpers.js";

const S1 = "ses_1111aaaa";
const S2 = "ses_2222bbbb";
const T0 = Date.parse("2026-12-01T10:00:00.000Z");
const at = (seconds: number) => new Date(T0 + seconds * 1000).toISOString();

const WORKING: SessionEvent = { kind: "working" };
const said = (text: string): SessionEvent => ({ kind: "said", text });

/** A notify-send stand-in that writes each call's title and body as one line to `calls`. */
function stub(): { dir: string; calls: string } {
  const dir = tempDir();
  const calls = join(dir, "calls");
  const file = join(dir, "notify-send");
  writeFileSync(file, `#!/bin/sh\nprintf '%s | %s\\n' "$1" "$2" >> '${calls}'\n`);
  chmodSync(file, 0o755);
  return { dir, calls };
}

async function plan(...ids: string[]): Promise<{ root: string; calls: string; env: Record<string, string> }> {
  const root = tempRepo();
  await ok(root, ["init", "Feature"]);
  for (const id of ids) await ok(root, ["add", id, "--title", `Piece ${id}`, "--mode", "build"]);
  const s = stub();
  return { root, calls: s.calls, env: { PATH: `${s.dir}${delimiter}${ENV.PATH}` } };
}

async function record(root: string, env: Record<string, string>, id: string, session: string, event: SessionEvent, when: number): Promise<void> {
  const r = await cli(root, ["record"], recorded(session, worktreeDir(root, id), event, at(when)), env);
  expect(r).toEqual({ code: 0, stdout: "", stderr: "" });
}

const lines = (calls: string) => (existsSync(calls) ? readFileSync(calls, "utf8").split("\n").filter((l) => l !== "") : []);

/**
 * The calls notify-send got. record never waits on it, so this waits until `count` calls have landed, then a little
 * longer so a call that should not have happened has time to show.
 */
async function calls(file: string, count: number): Promise<string[]> {
  const until = Date.now() + 5_000;
  while (lines(file).length < count && Date.now() < until) await new Promise((r) => setTimeout(r, 25));
  await new Promise((r) => setTimeout(r, 300));
  return lines(file);
}

describe("desktop notifications", () => {
  test("a piece turning needs_you runs notify-send with its title and what it said", async () => {
    const { root, calls: file, env } = await plan("a");
    await record(root, env, "a", S1, WORKING, 0);
    await record(root, env, "a", S1, said("Shipped it.\nDetails follow."), 1);
    expect(node(root, "a").status).toBe("needs_you");
    expect(await calls(file, 1)).toEqual(["atree: Piece a needs you | Shipped it."]);
  });

  test("a permission asked is what the notification says", async () => {
    const { root, calls: file, env } = await plan("a");
    await record(root, env, "a", S1, WORKING, 0);
    await record(root, env, "a", S1, { kind: "question" }, 1);
    expect(await calls(file, 1)).toEqual(["atree: Piece a needs you | Asks you a question"]);
  });

  test("other changes send nothing: starting to build, a tool call, or more words while it already needs you", async () => {
    const { root, calls: file, env } = await plan("a");
    await record(root, env, "a", S1, WORKING, 0);
    await record(root, env, "a", S1, { kind: "tool", tool: "bash", input: { command: "ls" } }, 1);
    expect(await calls(file, 0)).toEqual([]);
    await record(root, env, "a", S1, said("Done."), 40);
    await record(root, env, "a", S1, said("Still here."), 80);
    await record(root, env, "a", S1, { kind: "tool", tool: "bash", input: { command: "ls" } }, 120);
    expect(await calls(file, 1)).toEqual(["atree: Piece a needs you | Done."]);
  });

  test("at most one per piece in 30 seconds, and each piece counts its own", async () => {
    const { root, calls: file, env } = await plan("a", "b");
    await record(root, env, "a", S1, WORKING, 0);
    await record(root, env, "a", S1, said("First."), 1);
    await record(root, env, "a", S1, WORKING, 5);
    await record(root, env, "a", S1, said("Second."), 30);
    await record(root, env, "b", S2, WORKING, 2);
    await record(root, env, "b", S2, said("Other piece."), 10);
    expect(await calls(file, 2)).toEqual(["atree: Piece a needs you | First.", "atree: Piece b needs you | Other piece."]);
    await record(root, env, "a", S1, WORKING, 31);
    await record(root, env, "a", S1, said("Third."), 31);
    expect(await calls(file, 3)).toEqual(["atree: Piece a needs you | First.", "atree: Piece b needs you | Other piece.", "atree: Piece a needs you | Third."]);
  });

  test("ATREE_NOTIFY=0, as the plugin's notify: false sets it, turns them off", async () => {
    const { root, calls: file, env } = await plan("a");
    await record(root, { ...env, [NOTIFY_ENV]: "0" }, "a", S1, WORKING, 0);
    await record(root, { ...env, [NOTIFY_ENV]: "0" }, "a", S1, said("Done."), 1);
    expect(node(root, "a").status).toBe("needs_you");
    expect(await calls(file, 0)).toEqual([]);
  });

  test("with no notify-send on PATH it does nothing, and does not use up the piece's 30 seconds", async () => {
    const { root, calls: file, env } = await plan("a");
    await record(root, env, "a", S1, WORKING, 0);
    const thread = node(root, "a") as unknown as Thread;
    const activity: Activity = { session_id: S1 as Activity["session_id"], at: at(1), kind: "said", text: "Done." };
    expect(findNotifySend({ PATH: tempDir() })).toBeNull();
    expect(() => notifyNeedsYou(root, "Feature", thread, activity, { PATH: tempDir() })).not.toThrow();
    notifyNeedsYou(root, "Feature", thread, { ...activity, at: at(2) }, env);
    expect(await calls(file, 1)).toEqual(["atree: Piece a needs you | Done."]);
  });
});

describe("the plugin's notify option", () => {
  test("notify: false sets ATREE_NOTIFY=0; anything else leaves notifications on", () => {
    expect(notifyEnv({ notify: false })).toEqual({ ATREE_NOTIFY: "0" });
    expect(notifyEnv({ notify: true })).toEqual({});
    expect(notifyEnv({})).toEqual({});
    expect(notifyEnv(undefined)).toEqual({});
    expect(notifyOn({})).toBe(true);
    expect(notifyOn({ ATREE_NOTIFY: "1" })).toBe(true);
    for (const off of ["0", "false", "off", "no", " OFF "]) expect(notifyOn({ ATREE_NOTIFY: off })).toBe(false);
  });

  test("the agent's shell gets ATREE_NOTIFY=0, so atree ask from a piece honours it too", async () => {
    let fn: ((e: ShellCreateBefore) => void) | undefined;
    await hookShell({ shell: { hook: async (_name, f) => void (fn = f) } }, "/bin/atree", undefined, notifyEnv({ notify: false }));
    const e: ShellCreateBefore = { env: { PATH: "/usr/bin" } };
    fn!(e);
    expect(e.env.ATREE_NOTIFY).toBe("0");
  });
});
