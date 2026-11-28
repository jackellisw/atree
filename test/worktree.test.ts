import { existsSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { cli, git, graphPath, launchStubs, node, ok, readGraph, recorded, tempRepo, worktreeDir } from "./helpers.js";

const S1 = "ses_worktree1";

function repoWithWorktree(id: string): { root: string; wt: string } {
  const root = tempRepo();
  const wt = worktreeDir(root, id);
  git(root, "worktree", "add", "-q", "-b", `atree/${id}`, wt);
  return { root, wt };
}

describe("worktree paths resolve to the main repo", () => {
  test("init, add and status from inside a worktree use the main repo's graph", async () => {
    const { root, wt } = repoWithWorktree("piece");
    await ok(wt, ["init", "Feature"]);
    await ok(wt, ["add", "piece", "--title", "Piece", "--mode", "build"]);
    expect(existsSync(graphPath(root))).toBe(true);
    expect(existsSync(join(wt, ".atree"))).toBe(false);
    expect(readGraph(root).nodes.map((n) => n.id)).toEqual(["piece"]);
    expect((await ok(wt, ["status"])).stdout).toMatch(/piece/);
  });

  test("record run from inside a worktree updates that worktree's node in the main repo", async () => {
    const { root, wt } = repoWithWorktree("piece");
    await ok(root, ["init", "Feature"]);
    await ok(root, ["add", "piece", "--title", "Piece", "--mode", "build"]);
    const r = await cli(wt, ["record"], recorded(S1, wt, { kind: "working" }));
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

  test("a child launched from inside its parent's worktree gets its own worktree under the main repo", async () => {
    const { root, wt } = repoWithWorktree("parent");
    await ok(root, ["init", "Feature"]);
    await ok(root, ["add", "parent", "--title", "Parent", "--mode", "build"]);
    await ok(wt, ["add", "child", "--title", "Child", "--mode", "build", "--parent", "parent"]);
    const s = launchStubs();
    const r = await cli(wt, ["launch", "child"], undefined, s.env);
    expect(r.code, r.stderr).toBe(0);
    expect(git(worktreeDir(root, "child"), "rev-parse", "--abbrev-ref", "HEAD").trim()).toBe("atree/child");
    expect(existsSync(join(wt, ".atree"))).toBe(false);
    expect(s.calls("opencode")[0]!.cwd).toBe(worktreeDir(root, "child"));
  });
});
