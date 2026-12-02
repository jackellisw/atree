import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import type { Context } from "../src/plugin/index.js";
import { CARRY_ON, reconcile } from "../src/plugin/reconcile.js";
import { CLI, graphPath, node, ok, readActivity, readGraph, startedIn, tempDir, tempRepo } from "./helpers.js";

/** A session as the service reports it: in a turn when `busy` is later than `idle`. */
type FakeSession = { busy?: number; idle?: number; updated: number };

/** The plugin context reconcile uses: sessions the test sets up, and what the plugin sent and stored. */
function fakeContext(directory: string, sessions: Record<string, FakeSession>, stored = new Map<string, unknown>()) {
  const prompts: { sessionID: string; text: string; delivery: string }[] = [];
  const ctx = {
    location: { directory },
    session: {
      async get({ sessionID }: { sessionID: string }) {
        const s = sessions[sessionID];
        if (!s) throw new Error(`no session ${sessionID}`);
        return { id: sessionID, location: { directory }, time: { created: 1, ...s } };
      },
      async prompt(i: { sessionID: string; text: string; delivery: string }) {
        prompts.push(i);
      },
    },
    storage: {
      get: async (key: string) => stored.get(key),
      set: async (key: string, value: unknown) => void stored.set(key, value),
      remove: async (key: string) => void stored.delete(key),
    },
  } as unknown as Context;
  return { ctx, prompts, stored };
}

const RUNNING: FakeSession = { busy: 2_000, idle: 1_000, updated: 2_000 };
const STOPPED: FakeSession = { busy: 2_000, idle: 3_000, updated: 3_000 };

/** A plan with pieces a, b and c, each building in its own session. */
async function plan(): Promise<string> {
  const root = tempRepo();
  await ok(root, ["init", "Feature"]);
  for (const id of ["a", "b", "c"]) {
    await ok(root, ["add", id, "--title", id.toUpperCase(), "--mode", "build"]);
    await startedIn(root, id, `ses_${id}`);
  }
  return root;
}

function editGraph(root: string, fn: (g: Record<string, unknown> & { nodes: Record<string, unknown>[] }) => void): void {
  const g = JSON.parse(readFileSync(graphPath(root), "utf8"));
  fn(g);
  writeFileSync(graphPath(root), JSON.stringify(g, null, 2) + "\n");
}

const statusLog = (root: string) =>
  readFileSync(join(root, ".atree", "log.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l))
    .filter((e) => e.kind === "status" && e.data.to === "needs_you");

describe("reconcile after OpenCode restarts", () => {
  test("leaves a piece whose session still runs, and marks a stopped one, building or checking, as needing you", async () => {
    const root = await plan();
    editGraph(root, (g) => {
      g.nodes.find((n) => n.id === "c")!.status = "checking";
    });
    const f = fakeContext(root, { ses_a: RUNNING, ses_b: STOPPED, ses_c: STOPPED });

    await reconcile(f.ctx, CLI, root);

    expect(node(root, "a").status).toBe("building");
    for (const id of ["b", "c"]) {
      expect(node(root, id)).toMatchObject({ status: "needs_you", session_id: `ses_${id}` });
      expect(readActivity(root, id)).toMatchObject({ kind: "said", text: "Stopped by a restart", session_id: `ses_${id}` });
    }
    expect(statusLog(root).map((e) => [e.id, e.data.from])).toEqual(
      expect.arrayContaining([
        ["b", "building"],
        ["c", "checking"],
      ]),
    );
    expect(statusLog(root)).toHaveLength(2);
    expect(f.prompts).toEqual([]);
  });

  test("with autopilot on, queues a carry on for a stopped session, once across every location's plugin", async () => {
    const root = await plan();
    editGraph(root, (g) => {
      g.autopilot = { on: true, budget: 0.8 };
    });
    const stored = new Map<string, unknown>();
    const sessions = { ses_a: RUNNING, ses_b: STOPPED, ses_c: { updated: 1_500 } };
    const here = fakeContext(root, sessions, stored);
    const there = fakeContext(join(root, ".atree", "worktrees", "b"), sessions, stored);

    await reconcile(here.ctx, CLI, root);
    await reconcile(there.ctx, CLI, root);

    expect(here.prompts.map((p) => p.sessionID).sort()).toEqual(["ses_b", "ses_c"]);
    expect(here.prompts.every((p) => p.text === CARRY_ON && p.delivery === "queue")).toBe(true);
    expect(there.prompts).toEqual([]);
    expect(readGraph(root).nodes.map((n) => n.status)).toEqual(["building", "building", "building"]);

    // A later stop of the same session is a new turn to carry on.
    sessions.ses_b = { busy: 4_000, idle: 5_000, updated: 5_000 };
    await reconcile(there.ctx, CLI, root);
    expect(there.prompts.map((p) => p.sessionID)).toEqual(["ses_b"]);
  });

  test("leaves a piece alone when the service cannot report its session, and does nothing without a plan", async () => {
    const root = await plan();
    const f = fakeContext(root, { ses_a: STOPPED });
    await reconcile(f.ctx, CLI, root);
    expect(readGraph(root).nodes.map((n) => n.status)).toEqual(["needs_you", "building", "building"]);

    const empty = tempDir();
    await expect(reconcile(fakeContext(empty, {}).ctx, CLI, empty)).resolves.toBeUndefined();
  });

  test("atree reconcile leaves a piece that has moved on or belongs to another session", async () => {
    const root = await plan();
    await ok(root, ["reconcile", "a", "ses_other"]);
    await startedIn(root, "b", "ses_b", "needs_you");
    await ok(root, ["reconcile", "b", "ses_b"]);
    expect(node(root, "a").status).toBe("building");
    expect(readActivity(root, "b")?.text).not.toBe("Stopped by a restart");
  });
});
