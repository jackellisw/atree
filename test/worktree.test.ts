import { existsSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { cli, git, graphPath, node, ok, payload, readGraph, tempRepo, worktreeDir } from "./helpers.js";

const S1 = "33333333-3333-4333-8333-333333333333";

/** A repo with a real git worktree for node `id` at .claude/worktrees/<id>. */
function repoWithWorktree(id: string): { root: string; wt: string } {
  const root = tempRepo();
  const wt = worktreeDir(root, id);
  git(root, "worktree", "add", "-q", "-b", id, wt);
  return { root, wt };
}

describe("worktree paths resolve to the main repo", () => {
  test("init, add and status from inside a worktree use the main repo's graph", async () => {
    const { root, wt } = repoWithWorktree("piece");
    await ok(wt, ["init", "Feature"]);
    await ok(wt, ["add", "piece", "--title", "Piece", "--mode", "build"]);
    expect(existsSync(graphPath(root))).toBe(true);
    expect(existsSync(join(wt, ".agent-tree"))).toBe(false);
    expect(readGraph(root).nodes.map((n) => n.id)).toEqual(["piece"]);
    expect((await ok(wt, ["status"])).stdout).toMatch(/piece/);
  });

  test("mark run from inside a worktree updates that worktree's node in the main repo", async () => {
    const { root, wt } = repoWithWorktree("piece");
    await ok(root, ["init", "Feature"]);
    await ok(root, ["add", "piece", "--title", "Piece", "--mode", "build"]);
    const r = await cli(wt, ["mark", "building"], payload("UserPromptSubmit", S1, wt));
    expect(r).toEqual({ code: 0, stdout: "", stderr: "" });
    expect(node(root, "piece")).toMatchObject({ status: "building", session_id: S1 });
  });

  test("done run from inside a worktree updates the main repo", async () => {
    const { root, wt } = repoWithWorktree("piece");
    await ok(root, ["init", "Feature"]);
    await ok(root, ["add", "piece", "--title", "Piece", "--mode", "build"]);
    await ok(wt, ["done", "piece"]);
    expect(node(root, "piece").status).toBe("done");
  });
});
