import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { integrationPath } from "../src/integration.js";
import { ensureWorktree } from "../src/launch.js";
import { DONE_TIMEOUT_MS, type ShellCreateBefore, hookShell } from "../src/plugin/shell.js";
import type { NodeId } from "../src/schema.js";
import { ENV, cli, git, graphPath, node, ok, tempDir, tempRepo, worktreeDir } from "./helpers.js";

const FEATURE = "atree-feature/feature";
const rev = (dir: string, ref = "HEAD") => git(dir, "rev-parse", ref).trim();
const checkNote = (root: string, id: string) => JSON.parse(readFileSync(join(root, ".atree", "checks", `${id}.json`), "utf8"));
const logOf = (root: string) =>
  readFileSync(join(root, ".atree", "log.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l) as { kind: string; id?: string; text: string; data?: Record<string, unknown> });

function commitFile(dir: string, file: string, text: string): string {
  writeFileSync(join(dir, file), text);
  git(dir, "add", file);
  git(dir, "commit", "-q", "--no-verify", "-m", `add ${file}`);
  return rev(dir);
}

/** A repo with a plan and a feature branch, the check `check`, and build pieces with worktrees, as launch leaves them. */
async function plan(check: string | null, ...ids: string[]): Promise<string> {
  const root = tempRepo();
  // The gate's merge commits need a committer; the tests' git has no global config.
  git(root, "config", "user.name", "t");
  git(root, "config", "user.email", "t@example.com");
  commitFile(root, "shared.txt", "base\n");
  await ok(root, ["init", "Feature"]);
  if (check !== null) await ok(root, ["config", "--check", check]);
  for (const id of ids) {
    await ok(root, ["add", id, "--title", id.toUpperCase(), "--mode", "build"]);
    await ensureWorktree(root, id as NodeId, ENV);
  }
  return root;
}

const done = (root: string, id: string, ...args: string[]) => cli(worktreeDir(root, id), ["done", id, ...args]);

describe("atree done checks the piece and merges it into the feature branch", () => {
  test("a passing check merges with --no-ff and marks the piece done", async () => {
    const root = await plan("test -f a.txt", "a");
    const mainHead = rev(root);
    const mainStatus = git(root, "status", "--porcelain", "--untracked-files=no");
    const before = rev(root, FEATURE);
    const tip = commitFile(worktreeDir(root, "a"), "a.txt", "a\n");

    const r = await done(root, "a", "--summary", "Built a.");
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout).toMatch(/merged atree\/a into atree-feature\/feature at [0-9a-f]{12}, and the check passed/);
    expect(node(root, "a").status).toBe("done");
    const merged = rev(root, FEATURE);
    expect(git(root, "rev-list", "--parents", "-n1", merged).trim().split(" ").slice(1)).toEqual([before, tip]);
    expect(checkNote(root, "a")).toMatchObject({ ok: true, merged });
    const log = logOf(root).filter((e) => e.id === "a");
    expect(log.map((e) => e.kind === "status" ? `status:${e.data?.to}` : e.kind)).toEqual(["status:checking", "checked", "merged", "status:done"]);
    expect(readFileSync(join(root, ".atree", "summaries", "a.md"), "utf8")).toBe("Built a.\n");
    // The main checkout is untouched; the feature branch's worktree sits on it, clean.
    expect(rev(root)).toBe(mainHead);
    expect(git(root, "status", "--porcelain", "--untracked-files=no")).toBe(mainStatus);
    expect(git(root, "rev-parse", "--abbrev-ref", "HEAD").trim()).toBe("main");
    expect(git(integrationPath(root), "rev-parse", "--abbrev-ref", "HEAD").trim()).toBe(FEATURE);
    expect(git(integrationPath(root), "status", "--porcelain")).toBe("");
  });

  test("a failing check leaves the feature branch where it was and the piece building", async () => {
    const root = await plan("echo checking; echo 'test 3 failed: boom' >&2; touch junk.txt; exit 3", "a");
    const before = rev(root, FEATURE);
    commitFile(worktreeDir(root, "a"), "a.txt", "a\n");

    const r = await done(root, "a", "--summary", "Built a.");
    expect(r.code).toBe(1);
    expect(r.stderr).toMatch(/"a" is not done: the check `.*` exited 3/);
    expect(r.stderr).toContain("test 3 failed: boom");
    expect(rev(root, FEATURE)).toBe(before);
    expect(node(root, "a").status).toBe("building");
    expect(checkNote(root, "a")).toMatchObject({ ok: false, reason: "check" });
    expect(existsSync(join(root, ".atree", "summaries", "a.md"))).toBe(false);
    expect(logOf(root).find((e) => e.kind === "checked")?.data).toEqual({ ok: false, reason: "check" });
    expect(git(integrationPath(root), "rev-parse", "--abbrev-ref", "HEAD").trim()).toBe(FEATURE);
    expect(git(integrationPath(root), "status", "--porcelain")).toBe("");

    // Fixed, the next done goes through and replaces the failed note.
    await ok(root, ["config", "--check", "true"]);
    const again = await done(root, "a", "--summary", "Built a.");
    expect(again.code, again.stderr).toBe(0);
    expect(node(root, "a").status).toBe("done");
    expect(checkNote(root, "a").ok).toBe(true);
  });

  test("a conflict is reported with the conflicting files, and the feature branch keeps the first piece", async () => {
    const root = await plan(null, "a", "b");
    commitFile(worktreeDir(root, "a"), "shared.txt", "from a\n");
    commitFile(worktreeDir(root, "b"), "shared.txt", "from b\n");
    commitFile(worktreeDir(root, "b"), "b.txt", "b\n");
    expect((await done(root, "a")).code).toBe(0);
    const afterA = rev(root, FEATURE);

    const r = await done(root, "b");
    expect(r.code).toBe(1);
    expect(r.stderr).toMatch(/atree\/b conflicts with atree-feature\/feature in shared\.txt\. Merge atree-feature\/feature into atree\/b/);
    expect(r.stderr).not.toContain("b.txt,");
    expect(rev(root, FEATURE)).toBe(afterA);
    expect(node(root, "b").status).toBe("building");
    expect(checkNote(root, "b")).toMatchObject({ ok: false, reason: "conflict" });
    expect(git(integrationPath(root), "status", "--porcelain")).toBe("");
    expect(existsSync(join(integrationPath(root), ".git", "MERGE_HEAD"))).toBe(false);
  });

  test("uncommitted work is refused before anything is merged", async () => {
    const root = await plan("true", "a");
    const before = rev(root, FEATURE);
    commitFile(worktreeDir(root, "a"), "a.txt", "a\n");
    writeFileSync(join(worktreeDir(root, "a"), "forgot.txt"), "x\n");

    const r = await done(root, "a");
    expect(r.code).toBe(1);
    expect(r.stderr).toMatch(/uncommitted changes; commit them on atree\/a/);
    expect(r.stderr).toContain("forgot.txt");
    expect(rev(root, FEATURE)).toBe(before);
    expect(node(root, "a").status).toBe("building");
    expect(checkNote(root, "a")).toMatchObject({ ok: false, reason: "dirty" });
  });

  test("two dones at once merge one after the other", async () => {
    const busy = join(tempDir(), "busy");
    // mkdir fails when the other check is still running, so overlapping checks fail.
    const root = await plan(`mkdir '${busy}' || exit 9; sleep 1; rmdir '${busy}'`, "a", "b");
    const before = rev(root, FEATURE);
    commitFile(worktreeDir(root, "a"), "a.txt", "a\n");
    commitFile(worktreeDir(root, "b"), "b.txt", "b\n");

    const [ra, rb] = await Promise.all([done(root, "a"), done(root, "b")]);
    expect(ra.code, ra.stderr).toBe(0);
    expect(rb.code, rb.stderr).toBe(0);
    expect(node(root, "a").status).toBe("done");
    expect(node(root, "b").status).toBe("done");
    const merges = git(root, "rev-list", "--first-parent", "--merges", `${before}..${FEATURE}`).trim().split("\n");
    expect(merges).toHaveLength(2);
    const files = git(root, "ls-tree", "--name-only", FEATURE).trim().split("\n");
    expect(files).toEqual(expect.arrayContaining(["a.txt", "b.txt", "shared.txt"]));
  });

  test("a piece with nothing new passes without a merge or a check", async () => {
    const root = await plan("false", "a");
    const before = rev(root, FEATURE);
    const r = await done(root, "a");
    expect(r.code, r.stderr).toBe(0);
    expect(node(root, "a").status).toBe("done");
    expect(rev(root, FEATURE)).toBe(before);
    expect(logOf(root).map((e) => e.kind)).not.toContain("merged");
  });

  test("a piece never launched is marked done with no gate", async () => {
    const root = await plan("false");
    await ok(root, ["add", "a", "--title", "A", "--mode", "build"]);
    await ok(root, ["done", "a"]);
    expect(node(root, "a").status).toBe("done");
    expect(existsSync(join(root, ".atree", "checks", "a.json"))).toBe(false);
  });

  test("a plan with no feature branch runs the check in the piece's worktree and merges nothing", async () => {
    const out = join(tempDir(), "where");
    const root = await plan(`test -f a.txt && pwd > '${out}'`, "a");
    const { integration: _gone, ...rest } = JSON.parse(readFileSync(graphPath(root), "utf8"));
    writeFileSync(graphPath(root), JSON.stringify(rest, null, 2) + "\n");
    const before = rev(root, FEATURE);
    const tip = commitFile(worktreeDir(root, "a"), "a.txt", "a\n");

    const r = await done(root, "a");
    expect(r.code, r.stderr).toBe(0);
    expect(readFileSync(out, "utf8").trim()).toBe(worktreeDir(root, "a"));
    expect(rev(root, FEATURE)).toBe(before);
    expect(existsSync(integrationPath(root))).toBe(false);
    expect(checkNote(root, "a")).toMatchObject({ ok: true, merged: tip });
    expect(node(root, "a").status).toBe("done");
  });
});

describe("the plugin's shell hook", () => {
  async function hooked(command: string, timeout = 120_000): Promise<ShellCreateBefore> {
    let fn: ((e: ShellCreateBefore) => void) | undefined;
    await hookShell({ shell: { hook: async (_name, f) => void (fn = f) } }, "/bin/atree", undefined);
    const e: ShellCreateBefore = { command, timeout, env: { PATH: "/usr/bin" } };
    fn!(e);
    return e;
  }

  test("raises the time limit to 30 minutes for atree done", async () => {
    expect((await hooked("atree done gate --summary 'x'")).timeout).toBe(DONE_TIMEOUT_MS);
    expect((await hooked("  atree done a")).timeout).toBe(DONE_TIMEOUT_MS);
  });

  test("leaves other commands, and longer limits, alone", async () => {
    expect((await hooked("npm test && atree done a")).timeout).toBe(120_000);
    expect((await hooked("atree status")).timeout).toBe(120_000);
    expect((await hooked("atree donex")).timeout).toBe(120_000);
    expect((await hooked("atree done a", 2 * DONE_TIMEOUT_MS)).timeout).toBe(2 * DONE_TIMEOUT_MS);
  });
});
