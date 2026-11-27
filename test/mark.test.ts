import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";
import { cli, graphText, hookMarkArgs, node, ok, payload, readGraph, tempDir, tempRepo, worktreeDir } from "./helpers.js";

const S1 = "11111111-1111-4111-8111-111111111111";
const S2 = "22222222-2222-4222-8222-222222222222";

async function repoWithThreads(...ids: string[]): Promise<string> {
  const root = tempRepo();
  await ok(root, ["init", "Feature"]);
  for (const id of ids) await ok(root, ["add", id, "--title", id, "--mode", "build"]);
  return root;
}

function expectQuietSuccess(r: { code: number | null; stdout: string; stderr: string }): void {
  expect(r).toEqual({ code: 0, stdout: "", stderr: "" });
}

describe("mark never breaks a session", () => {
  test("exits 0 silently in a git repo with no graph", async () => {
    const root = tempRepo();
    expectQuietSuccess(await cli(root, ["mark", "building"], payload("UserPromptSubmit", S1, root)));
  });

  test("exits 0 silently outside any git repo", async () => {
    const dir = tempDir();
    expectQuietSuccess(await cli(dir, ["mark", "building"], payload("UserPromptSubmit", S1, dir)));
  });

  test("exits 0 silently and leaves the graph alone when no node matches", async () => {
    const root = await repoWithThreads("a");
    const before = graphText(root);
    expectQuietSuccess(await cli(root, ["mark", "building"], payload("UserPromptSubmit", S1, root)));
    const elsewhere = worktreeDir(root, "not-in-graph");
    expectQuietSuccess(await cli(root, ["mark", "building"], payload("UserPromptSubmit", S1, elsewhere)));
    expect(graphText(root)).toBe(before);
  });

  test("exits 0 silently on stdin that is not a hook payload", async () => {
    const root = await repoWithThreads("a");
    const before = graphText(root);
    for (const input of ["", "not json", "{}", '{"session_id": 3}']) {
      expectQuietSuccess(await cli(root, ["mark", "building"], input));
    }
    expect(graphText(root)).toBe(before);
  });

  test("exits 0 on a bad status argument, reports it on stderr, and changes nothing", async () => {
    const root = await repoWithThreads("a");
    const before = graphText(root);
    for (const status of ["bogus", "done", "queued"]) {
      const r = await cli(root, ["mark", status], payload("UserPromptSubmit", S1, worktreeDir(root, "a")));
      expect(r.code).toBe(0);
      expect(r.stderr).toMatch(new RegExp(status));
    }
    expect(graphText(root)).toBe(before);
  });
});

describe("mark finds the node", () => {
  test("falls back to the worktree name in the payload cwd and records the session_id", async () => {
    const root = await repoWithThreads("a", "b");
    expectQuietSuccess(await cli(root, ["mark", "building"], payload("UserPromptSubmit", S1, worktreeDir(root, "a"))));
    expect(node(root, "a")).toMatchObject({ status: "building", session_id: S1 });
    expect(node(root, "b")).toMatchObject({ status: "queued", session_id: null });
  });

  test("the worktree fallback also matches a subfolder of the worktree", async () => {
    const root = await repoWithThreads("a");
    const sub = join(worktreeDir(root, "a"), "src", "deep");
    await ok(root, ["mark", "building"], payload("UserPromptSubmit", S1, sub));
    expect(node(root, "a")).toMatchObject({ status: "building", session_id: S1 });
  });

  test("matches by session_id once it is recorded, whatever the cwd", async () => {
    const root = await repoWithThreads("a", "b");
    await ok(root, ["mark", "building"], payload("UserPromptSubmit", S1, worktreeDir(root, "a")));
    expectQuietSuccess(await cli(root, ["mark", "needs_you"], payload("Stop", S1, root)));
    expect(node(root, "a")).toMatchObject({ status: "needs_you", session_id: S1 });
    expect(node(root, "b").status).toBe("queued");
  });

  test("a session_id match wins over the worktree in cwd", async () => {
    const root = await repoWithThreads("a", "b");
    await ok(root, ["mark", "building"], payload("UserPromptSubmit", S1, worktreeDir(root, "a")));
    await ok(root, ["mark", "needs_you"], payload("Stop", S1, worktreeDir(root, "b")));
    expect(node(root, "a").status).toBe("needs_you");
    expect(node(root, "b")).toMatchObject({ status: "queued", session_id: null });
  });

  test("a new session in a node's worktree takes the node over (DECISIONS.md change 1)", async () => {
    const root = await repoWithThreads("a");
    await ok(root, ["mark", "needs_you"], payload("Stop", S1, worktreeDir(root, "a")));
    expectQuietSuccess(await cli(root, ["mark", "building"], payload("UserPromptSubmit", S2, worktreeDir(root, "a"))));
    expect(node(root, "a")).toMatchObject({ status: "building", session_id: S2 });
  });

  test("leaves a done node unchanged for every hook event", async () => {
    const root = await repoWithThreads("a");
    await ok(root, ["mark", "building"], payload("UserPromptSubmit", S1, worktreeDir(root, "a")));
    await ok(root, ["done", "a"]);
    const before = graphText(root);
    for (const event of ["UserPromptSubmit", "Notification", "Stop"]) {
      expectQuietSuccess(await cli(root, hookMarkArgs({ hook_event_name: event, notification_type: "idle_prompt" })!, payload(event, S1, worktreeDir(root, "a"))));
      expectQuietSuccess(await cli(root, ["mark", "building"], payload(event, S1, root)));
    }
    expect(graphText(root)).toBe(before);
  });

  test("leaves a done node unchanged when matched by worktree with no session yet", async () => {
    const root = await repoWithThreads("a");
    await ok(root, ["done", "a"]);
    const before = graphText(root);
    await ok(root, ["mark", "building"], payload("UserPromptSubmit", S1, worktreeDir(root, "a")));
    expect(graphText(root)).toBe(before);
  });

  test("without a status, prints one line, exits 0 and changes nothing", async () => {
    const root = await repoWithThreads("a");
    const before = graphText(root);
    const r = await cli(root, ["mark"], payload("UserPromptSubmit", S1, worktreeDir(root, "a")));
    expect(r.code).toBe(0);
    expect(r.stderr.trim().split("\n")).toHaveLength(1);
    expect(graphText(root)).toBe(before);
  });
});

describe("concurrency", () => {
  test("20 parallel mark calls lose no update", async () => {
    const ids = Array.from({ length: 20 }, (_, i) => `n${i}`);
    const root = await repoWithThreads(...ids);
    const session = (i: number) => `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`;
    const results = await Promise.all(
      ids.map((id, i) => cli(root, ["mark", "building"], payload("UserPromptSubmit", session(i), worktreeDir(root, id)))),
    );
    for (const r of results) expectQuietSuccess(r);
    const nodes = readGraph(root).nodes;
    expect(nodes).toHaveLength(20);
    for (const [i, id] of ids.entries()) {
      expect(nodes.find((n) => n.id === id)).toMatchObject({ status: "building", session_id: session(i) });
    }
  });
});

describe("every phase 0 fixture maps to the right status", () => {
  // From the spec's status table: UserPromptSubmit -> building; Notification and Stop -> needs_you.
  const EXPECTED: Record<string, string> = {
    UserPromptSubmit: "building",
    Notification: "needs_you",
    Stop: "needs_you",
  };
  const dir = fileURLToPath(new URL("./fixtures/hooks/", import.meta.url));
  const fixtures = readdirSync(dir).filter((f) => f.endsWith(".json")).sort();

  test("there is at least one fixture of each event", () => {
    const events = new Set(fixtures.map((f) => JSON.parse(readFileSync(join(dir, f), "utf8")).hook_event_name));
    expect([...events].sort()).toEqual(Object.keys(EXPECTED).sort());
  });

  // Each fixture goes through the real wiring: the mark arguments plugin/hooks/hooks.json runs for it.
  test.each(fixtures)("%s", async (file) => {
    const raw = JSON.parse(readFileSync(join(dir, file), "utf8"));
    const root = await repoWithThreads("piece");
    // The captured cwd pointed at a deleted temp repo; point it at this repo's worktree for "piece".
    const input = JSON.stringify({ ...raw, cwd: worktreeDir(root, "piece") });
    const args = hookMarkArgs(raw);
    expect(args).not.toBeNull();
    expectQuietSuccess(await cli(root, args!, input));
    expect(node(root, "piece")).toMatchObject({ status: EXPECTED[raw.hook_event_name], session_id: raw.session_id });
  });
});
