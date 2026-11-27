import { type ChildProcess, spawn } from "node:child_process";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { CLI, ENV, type Result, cli, graphPath, graphText, hookArgs, hookCommands, ok, payload, pluginHooks, startCli, tempDir, tempRepo, worktreeDir } from "./helpers.js";

const S1 = "11111111-1111-4111-8111-111111111111";
const S2 = "22222222-2222-4222-8222-222222222222";

const running: ChildProcess[] = [];
/** Waiters a test left running under a stand-in session it killed, so they are not this process's children. */
const orphans: number[] = [];
afterEach(() => {
  for (const child of running.splice(0)) if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  for (const pid of orphans.splice(0)) if (alive(pid)) process.kill(pid, "SIGKILL");
});

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

const stop = (cwd: string, session = S1) => payload("Stop", session, cwd, { stop_hook_active: false });

function startWaiter(root: string, cwd = root, session = S1): { pid: number; result: Promise<Result> } {
  const { child, result } = startCli(root, ["await-rollup"], stop(cwd, session));
  running.push(child);
  if (child.pid === undefined) throw new Error("await-rollup did not start");
  return { pid: child.pid, result };
}

async function until(what: string, check: () => boolean, ms = 10_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

function waiterPid(root: string, id: string): number | null {
  const file = join(root, ".atree", "waiters", `${id}.json`);
  if (!existsSync(file)) return null;
  try {
    const { pid } = JSON.parse(readFileSync(file, "utf8")) as { pid: number };
    return pid;
  } catch {
    return null;
  }
}

const waiting = (root: string, id: string, pid: number) => until(`await-rollup ${pid} to wait on ${id}`, () => waiterPid(root, id) === pid);

function within<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  return Promise.race([promise, new Promise<T>((_, reject) => setTimeout(() => reject(new Error(`${what} took over ${ms} ms`)), ms))]);
}

function expectQuietSuccess(r: Result): void {
  expect(r).toEqual({ code: 0, stdout: "", stderr: "" });
}

/** A running discuss piece, `policy`, that split itself into `backoff` and `drops`. Its session is S1. */
async function splitPiece(): Promise<string> {
  const root = tempRepo();
  await ok(root, ["init", "Webhooks"]);
  await ok(root, ["add", "policy", "--title", "Retry policy", "--mode", "discuss"]);
  await ok(root, ["mark", "building"], payload("UserPromptSubmit", S1, worktreeDir(root, "policy")));
  await ok(root, ["add", "backoff", "--title", "Backoff curve", "--mode", "build", "--parent", "policy"]);
  await ok(root, ["add", "drops", "--title", "When to drop", "--mode", "build", "--parent", "policy"]);
  return root;
}

const prompt = (root: string) => cli(root, ["context"], payload("UserPromptSubmit", S1, root, { prompt: "next" }));

describe("await-rollup wakes a session when a piece it waits on finishes", () => {
  test("waits while a child is open, then prints its summary on stderr and exits 2", async () => {
    const root = await splitPiece();
    const waiter = startWaiter(root);
    await waiting(root, "policy", waiter.pid);

    await ok(root, ["done", "backoff", "--summary", "Backoff doubles from 1s to 1h."]);
    const r = await within(waiter.result, 8_000, "the wake");
    expect(r.code).toBe(2);
    expect(r.stdout).toBe("");
    expect(r.stderr).toContain("backoff (Backoff curve)");
    expect(r.stderr).toContain("Backoff doubles from 1s to 1h.");
    expect(r.stderr).not.toContain("drops");
    expect(r.stderr).toContain("A piece policy waits on has finished. Carry on with policy using it");
    // A waiter from an earlier Stop can fire mid-turn, while someone is talking to the session.
    expect(r.stderr).not.toMatch(/nobody sent/i);
    expect(waiterPid(root, "policy")).toBeNull();
    // The wake counts as told, so the user's next message does not bring it again.
    expectQuietSuccess(await prompt(root));
  });

  test("wakes at once for a piece that finished during the turn", async () => {
    const root = await splitPiece();
    await ok(root, ["done", "backoff", "--summary", "Decided mid-turn."]);
    const r = await within(startWaiter(root).result, 8_000, "the wake");
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("Decided mid-turn.");
  });

  test("covers a dependency, for a thread found by its worktree", async () => {
    const root = tempRepo();
    await ok(root, ["init", "Webhooks"]);
    await ok(root, ["add", "table", "--title", "Deliveries table", "--mode", "build"]);
    await ok(root, ["add", "worker", "--title", "Worker", "--mode", "build"]);
    await ok(root, ["depends", "worker", "table"]);
    const waiter = startWaiter(root, worktreeDir(root, "worker"), S2);
    await waiting(root, "worker", waiter.pid);
    await ok(root, ["done", "table", "--summary", "Deliveries live in the deliveries table."]);
    const r = await within(waiter.result, 8_000, "the wake");
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("Deliveries live in the deliveries table.");
  });

  test("a newer Stop replaces the waiter, and the old one exits 0", async () => {
    const root = await splitPiece();
    const first = startWaiter(root);
    await waiting(root, "policy", first.pid);
    const second = startWaiter(root);
    await waiting(root, "policy", second.pid);
    expectQuietSuccess(await within(first.result, 8_000, "the replaced waiter's exit"));

    await ok(root, ["done", "drops"]);
    const r = await within(second.result, 8_000, "the wake");
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("drops (When to drop)");
  });

  test("exits 0 when the thread itself is done while it waits", async () => {
    const root = tempRepo();
    await ok(root, ["init", "Webhooks"]);
    await ok(root, ["add", "table", "--title", "Deliveries table", "--mode", "build"]);
    await ok(root, ["add", "worker", "--title", "Worker", "--mode", "build"]);
    await ok(root, ["depends", "worker", "table"]);
    const waiter = startWaiter(root, worktreeDir(root, "worker"), S2);
    await waiting(root, "worker", waiter.pid);
    await ok(root, ["done", "worker"]);
    expectQuietSuccess(await within(waiter.result, 8_000, "the waiter's exit"));
  });
});

describe("await-rollup copes with what happens while it waits", () => {
  test("keeps waiting through a graph.json that is broken for a poll, and still wakes after", async () => {
    const root = await splitPiece();
    const waiter = startWaiter(root);
    await waiting(root, "policy", waiter.pid);
    const good = graphText(root);
    writeFileSync(graphPath(root), "{ not json");
    await new Promise((r) => setTimeout(r, 2_500));
    writeFileSync(graphPath(root), good);
    await ok(root, ["done", "backoff", "--summary", "Decided after the glitch."]);
    const r = await within(waiter.result, 8_000, "the wake");
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("Decided after the glitch.");
  });

  test.each(["SIGTERM", "SIGHUP"] as const)("%s ends a waiting await-rollup with exit 0 and removes its record", async (signal) => {
    const root = await splitPiece();
    const waiter = startWaiter(root);
    await waiting(root, "policy", waiter.pid);
    process.kill(waiter.pid, signal);
    expectQuietSuccess(await within(waiter.result, 8_000, "the waiter's exit"));
    expect(existsSync(join(root, ".atree", "waiters", "policy.json"))).toBe(false);
  });

  test("a waiter whose session has exited stops without reporting, so the next session still hears it", async () => {
    const root = await splitPiece();
    const dir = tempDir();
    const code = join(dir, "code");
    const stderr = join(dir, "stderr");
    // A stand-in for Claude Code: a program named claude that runs the hook through sh -c, as hooks.json's shell form does.
    const claude = join(dir, "claude");
    const hook = `${JSON.stringify(process.execPath)} ${JSON.stringify(CLI)} await-rollup 2>${JSON.stringify(stderr)}; echo $? >${JSON.stringify(code)}`;
    writeFileSync(
      claude,
      `#!${process.execPath}
const child = require("node:child_process").spawn("/bin/sh", ["-c", ${JSON.stringify(hook)}], { cwd: ${JSON.stringify(root)}, stdio: ["pipe", "ignore", "ignore"] });
child.stdin.end(${JSON.stringify(stop(root))});
setInterval(() => {}, 60_000);
`,
    );
    chmodSync(claude, 0o755);
    const session = spawn(claude, [], { env: ENV, stdio: "ignore" });
    running.push(session);
    await until("the waiter to claim policy", () => waiterPid(root, "policy") !== null);
    const pid = waiterPid(root, "policy")!;
    orphans.push(pid);

    session.kill("SIGKILL");
    await until("the stand-in session to exit", () => session.exitCode !== null || session.signalCode !== null);
    await ok(root, ["done", "backoff", "--summary", "Decided after the session left."]);
    await until("the waiter to exit", () => existsSync(code) && readFileSync(code, "utf8").trim() !== "");
    expect(readFileSync(code, "utf8").trim()).toBe("0");
    expect(readFileSync(stderr, "utf8")).toBe("");
    expect(alive(pid)).toBe(false);
    expect(waiterPid(root, "policy")).toBeNull();
    expect((await prompt(root)).stdout).toContain("Decided after the session left.");
  });
});

describe("await-rollup never breaks a session", () => {
  test("exits 0 at once when nothing it waits on is open", async () => {
    const root = await splitPiece();
    expectQuietSuccess(await cli(root, ["await-rollup"], stop(worktreeDir(root, "backoff"), S2)));
    await ok(root, ["done", "backoff"]);
    await ok(root, ["done", "drops"]);
    await prompt(root);
    expectQuietSuccess(await cli(root, ["await-rollup"], stop(root)));
  });

  test("exits 0 at once outside a git repo, with no graph, and when no thread matches", async () => {
    const dir = tempDir();
    expectQuietSuccess(await cli(dir, ["await-rollup"], stop(dir)));
    const bare = tempRepo();
    expectQuietSuccess(await cli(bare, ["await-rollup"], stop(bare)));
    const root = await splitPiece();
    expectQuietSuccess(await cli(root, ["await-rollup"], stop(root, S2)));
    expectQuietSuccess(await cli(root, ["await-rollup"], stop(worktreeDir(root, "not-in-graph"), S2)));
  });

  test("exits 0 at once on stdin that is not a hook payload", async () => {
    const root = await splitPiece();
    for (const input of ["", "not json", "{}", '{"session_id": 3}']) expectQuietSuccess(await cli(root, ["await-rollup"], input));
  });
});

describe("hooks.json", () => {
  const entries = Object.entries(pluginHooks.hooks).flatMap(([event, list]) => list.flatMap((e) => e.hooks.map((h) => ({ event, ...h }))));

  test("Stop runs await-rollup in the background with asyncRewake, for up to a day", () => {
    const waiters = entries.filter((h) => / await-rollup$/.test(h.command));
    expect(waiters).toEqual([
      { event: "Stop", type: "command", command: 'node "${CLAUDE_PLUGIN_ROOT}/bin/atree" await-rollup', asyncRewake: true, timeout: 86400 },
    ]);
    expect(hookCommands(pluginHooks, { hook_event_name: "Stop" })).toContainEqual({ command: 'node "${CLAUDE_PLUGIN_ROOT}/bin/atree" await-rollup', async: true, rewake: true });
    // It waits until a piece finishes, so a replay of the Stop hooks leaves it out rather than hang.
    expect(hookArgs({ hook_event_name: "Stop" })).not.toContainEqual(["await-rollup"]);
    expect(hookArgs({ hook_event_name: "Stop" })).toContainEqual(["mark", "needs_you"]);
  });

  test("Stop still marks the thread needs_you, blocking", () => {
    expect(entries.filter((h) => h.event === "Stop" && / mark /.test(h.command))).toEqual([
      { event: "Stop", type: "command", command: 'node "${CLAUDE_PLUGIN_ROOT}/bin/atree" mark needs_you' },
    ]);
  });
});
