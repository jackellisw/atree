import { spawn } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";
import { CLI, ENV, type Result, cli, graphPath, hookArgs, hookCommands, ok, payload, pluginHooks, readGraph, tempDir, tempRepo, worktreeDir } from "./helpers.js";

const S1 = "11111111-1111-4111-8111-111111111111";

const prompt = (root: string, cwd = root) => cli(root, ["context"], payload("UserPromptSubmit", S1, cwd, { prompt: "next" }));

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

describe("context rolls finished pieces into a running session", () => {
  test("a parent session hears about each child once, with the next prompt after it finishes", async () => {
    const root = await splitPiece();
    expectQuietSuccess(await prompt(root));

    await ok(root, ["done", "backoff", "--summary", "Backoff doubles from 1s to 1h.\nThe table is in src/backoff.ts."]);
    const first = await prompt(root);
    expect(first.code).toBe(0);
    expect(first.stderr).toBe("");
    expect(first.stdout).toContain("backoff (Backoff curve)");
    expect(first.stdout).toContain("Backoff doubles from 1s to 1h.\nThe table is in src/backoff.ts.");
    expect(first.stdout).not.toContain("drops");
    expectQuietSuccess(await prompt(root));

    await ok(root, ["done", "drops"]);
    const second = await prompt(root);
    expect(second.stdout).toContain("drops (When to drop)");
    expect(second.stdout).toMatch(/no summary/);
    expect(second.stdout).not.toContain("backoff");
    expectQuietSuccess(await prompt(root));
  });

  test("prints plain text, which Claude Code adds to the conversation, not a JSON object", async () => {
    const root = await splitPiece();
    await ok(root, ["done", "backoff", "--summary", "{\"looks\": \"like json\"}"]);
    const { stdout } = await prompt(root);
    expect(stdout.trimStart().startsWith("{")).toBe(false);
    expect(() => JSON.parse(stdout)).toThrow();
  });

  test("covers a dependency and a head's children, found by the worktree in cwd", async () => {
    const root = tempRepo();
    await ok(root, ["init", "Webhooks"]);
    await ok(root, ["add", "store", "--kind", "head", "--title", "Delivery store"]);
    await ok(root, ["add", "table", "--title", "Deliveries table", "--mode", "build", "--parent", "store"]);
    await ok(root, ["add", "worker", "--title", "Worker", "--mode", "build"]);
    await ok(root, ["depends", "worker", "store"]);
    await ok(root, ["done", "table", "--summary", "Deliveries live in the deliveries table."]);
    const r = await prompt(root, worktreeDir(root, "worker"));
    expect(r.stdout).toContain("table (Deliveries table)");
    expect(r.stdout).toContain("Deliveries live in the deliveries table.");
  });

  test("callers that race on one finish report it exactly once between them", async () => {
    const root = await splitPiece();
    // Many children the session already heard about make each caller take a few ms between reading told and writing it.
    const graph = readGraph(root);
    const at = new Date().toISOString();
    for (let i = 0; i < 2000; i++) {
      graph.nodes.push({ id: `old-${i}`, title: "Old", parent: "policy", depends_on: [], updated_at: at, kind: "thread", mode: "build", session_id: null, status: "done" });
    }
    writeFileSync(graphPath(root), JSON.stringify(graph));
    expect((await prompt(root)).stdout).toContain("old-1999");
    await ok(root, ["done", "backoff", "--summary", "Backoff doubles."]);

    // Each caller blocks on stdin, so ending every stdin at once releases them together.
    const callers = Array.from({ length: 16 }, () => spawn(process.execPath, [CLI, "context"], { cwd: root, env: ENV }));
    const outputs = callers.map(
      (child) =>
        new Promise<string>((resolve, reject) => {
          let stdout = "";
          child.stdout.on("data", (d: Buffer) => (stdout += d.toString()));
          child.on("error", reject);
          child.on("close", () => resolve(stdout));
        }),
    );
    await new Promise((r) => setTimeout(r, 1000));
    for (const child of callers) child.stdin.end(payload("UserPromptSubmit", S1, root, { prompt: "next" }));
    expect((await Promise.all(outputs)).filter((out) => out.includes("Backoff doubles.")).length).toBe(1);
  });

  test("runs as hooks.json wires it, on a captured UserPromptSubmit payload", async () => {
    const root = await splitPiece();
    await ok(root, ["done", "backoff", "--summary", "Backoff doubles."]);
    const dir = fileURLToPath(new URL("./fixtures/hooks/", import.meta.url));
    const raw = JSON.parse(readFileSync(join(dir, "tmux.UserPromptSubmit.2026-11-27T16-08-24-037Z.json"), "utf8"));
    const input = JSON.stringify({ ...raw, cwd: worktreeDir(root, "policy") });
    const outputs: Result[] = [];
    for (const args of hookArgs(raw)) outputs.push(await cli(root, args, input));
    expect(outputs.map((r) => r.code)).toEqual(outputs.map(() => 0));
    expect(outputs.map((r) => r.stdout).join("")).toContain("Backoff doubles.");
  });
});

describe("context never breaks a session", () => {
  test("exits 0 silently outside a git repo, with no graph, and when no thread matches", async () => {
    const dir = tempDir();
    expectQuietSuccess(await prompt(dir));
    const bare = tempRepo();
    expectQuietSuccess(await prompt(bare));
    const root = await splitPiece();
    await ok(root, ["done", "backoff", "--summary", "Decided."]);
    const other = "22222222-2222-4222-8222-222222222222";
    expectQuietSuccess(await cli(root, ["context"], payload("UserPromptSubmit", other, root)));
    expectQuietSuccess(await cli(root, ["context"], payload("UserPromptSubmit", other, worktreeDir(root, "not-in-graph"))));
  });

  test("exits 0 silently on stdin that is not a hook payload", async () => {
    const root = await splitPiece();
    await ok(root, ["done", "backoff", "--summary", "Decided."]);
    for (const input of ["", "not json", "{}", '{"session_id": 3}']) expectQuietSuccess(await cli(root, ["context"], input));
    expect((await prompt(root)).stdout).toContain("Decided.");
  });

  test("exits 0 silently when the graph is broken", async () => {
    const root = await splitPiece();
    await ok(root, ["done", "backoff", "--summary", "Decided."]);
    writeFileSync(join(root, ".atree", "graph.json"), "{ not json");
    expectQuietSuccess(await prompt(root));
  });
});

describe("hooks.json", () => {
  test("UserPromptSubmit runs mark and context, and context blocks, so its output reaches the conversation", () => {
    const commands = hookCommands(pluginHooks, { hook_event_name: "UserPromptSubmit" });
    expect(commands.map((c) => c.command)).toEqual(expect.arrayContaining([expect.stringMatching(/ mark building$/), expect.stringMatching(/ context$/)]));
    expect(commands.find((c) => / context$/.test(c.command))!.async).toBe(false);
  });

  test("context runs on no other event", () => {
    const events = Object.entries(pluginHooks.hooks)
      .filter(([, entries]) => entries.some((e) => e.hooks.some((h) => / context$/.test(h.command))))
      .map(([event]) => event);
    expect(events).toEqual(["UserPromptSubmit"]);
  });
});
