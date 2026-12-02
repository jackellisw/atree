import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { ensureIntegrationWorktree, integrationPath, slugify } from "../src/integration.js";
import { ensureWorktree } from "../src/launch.js";
import type { NodeId } from "../src/schema.js";
import { ENV, type LaunchStubs, cli, git, graphPath, launchStubs, node, ok, readGraph, tempDir, tempRepo, worktreeDir } from "./helpers.js";

const FEATURE = "atree-feature/feature";
const head = (dir: string, ref = "HEAD") => git(dir, "rev-parse", ref).trim();
const integrationOf = (root: string) => (readGraph(root) as { integration?: { branch: string; base: string } }).integration;
const launch = (root: string, id: string, s: LaunchStubs) => cli(root, ["launch", id], undefined, s.env);

/** Commits one file on the checkout at `dir`. */
function commitFile(dir: string, file: string, text: string): string {
  writeFileSync(join(dir, file), text);
  git(dir, "add", file);
  git(dir, "commit", "-q", "--no-verify", "-m", `add ${file}`);
  return head(dir);
}

/** Drops Graph.integration, as a plan written before it has none. */
function dropIntegration(root: string): void {
  const { integration: _gone, ...rest } = JSON.parse(readFileSync(graphPath(root), "utf8"));
  writeFileSync(graphPath(root), JSON.stringify(rest, null, 2) + "\n");
}

describe("atree init cuts the feature branch", () => {
  test("cuts atree-feature/<slug> from HEAD, records it, and leaves the checkout where it was", async () => {
    const root = tempRepo();
    const r = await ok(root, ["init", "Feature"]);
    expect(integrationOf(root)).toEqual({ branch: FEATURE, base: head(root) });
    expect(head(root, FEATURE)).toBe(head(root));
    expect(git(root, "rev-parse", "--abbrev-ref", "HEAD").trim()).toBe("main");
    expect(r.stdout).toContain(FEATURE);
  });

  test("picks a free name when the branch exists already", async () => {
    const root = tempRepo();
    git(root, "branch", FEATURE);
    git(root, "branch", `${FEATURE}-2`);
    await ok(root, ["init", "Feature"]);
    expect(integrationOf(root)?.branch).toBe(`${FEATURE}-3`);
  });

  test("a second init is refused and leaves no new branch behind", async () => {
    const root = tempRepo();
    await ok(root, ["init", "Feature"]);
    const r = await cli(root, ["init", "Other"]);
    expect(r.code).toBe(1);
    expect(r.stderr).toMatch(/already exists/);
    expect(git(root, "branch", "--list", "atree-feature/*", "--format=%(refname:short)")).toBe(`${FEATURE}\n`);
  });

  test("in a repo with no commits, writes the plan with no feature branch and says so", async () => {
    const root = tempDir();
    git(root, "init", "-q", "-b", "main");
    const r = await ok(root, ["init", "Feature"]);
    expect(integrationOf(root)).toBeUndefined();
    expect(r.stdout).toMatch(/no commits yet.*atree config --integration/);
  });

  test("slugify makes a branch-safe slug of the feature's name", () => {
    expect(slugify("Webhook delivery v1")).toBe("webhook-delivery-v1");
    expect(slugify("  Résumé: export/import!  ")).toBe("resume-export-import");
    expect(slugify("***")).toBe("feature");
    expect(slugify("a".repeat(80))).toHaveLength(50);
  });
});

describe("pieces start from the feature branch", () => {
  async function twoPieces(): Promise<string> {
    const root = tempRepo();
    await ok(root, ["init", "Feature"]);
    await ok(root, ["add", "a", "--title", "A", "--mode", "build"]);
    await ok(root, ["add", "b", "--title", "B", "--mode", "build"]);
    await ok(root, ["depends", "b", "a"]);
    return root;
  }

  test("a piece launched after another piece's branch is merged into the feature branch has that piece's commit", async () => {
    const root = await twoPieces();
    const s = launchStubs();
    // The main checkout moves on; pieces must not pick that up.
    const mainOnly = commitFile(root, "main-only.txt", "m");

    expect((await launch(root, "a", s)).code).toBe(0);
    const a = worktreeDir(root, "a");
    expect(head(a)).toBe(integrationOf(root)!.base);
    const built = commitFile(a, "a.txt", "from a");

    const merge = await ensureIntegrationWorktree(root, ENV);
    git(merge, "merge", "--no-ff", "--quiet", "-m", "merge a", "atree/a");
    await ok(root, ["done", "a"]);

    const r = await launch(root, "b", s);
    expect(r.code, r.stderr).toBe(0);
    const b = worktreeDir(root, "b");
    expect(git(b, "rev-parse", "--abbrev-ref", "HEAD").trim()).toBe("atree/b");
    expect(head(b)).toBe(head(root, FEATURE));
    expect(git(b, "merge-base", "--is-ancestor", built, "HEAD")).toBe("");
    expect(readFileSync(join(b, "a.txt"), "utf8")).toBe("from a");
    expect(existsSync(join(b, "main-only.txt")), "HEAD's later commit is not on the piece").toBe(false);
    expect(head(root)).toBe(mainOnly);
  });

  test("a plan without integration branches pieces from HEAD, as before", async () => {
    const root = await twoPieces();
    commitFile(root, "main-only.txt", "m");
    const feature = await ensureIntegrationWorktree(root, ENV);
    commitFile(feature, "feature-only.txt", "f");
    dropIntegration(root);

    const dir = await ensureWorktree(root, "a" as NodeId, ENV);
    expect(head(dir)).toBe(head(root));
    expect(existsSync(join(dir, "main-only.txt"))).toBe(true);
    expect(existsSync(join(dir, "feature-only.txt"))).toBe(false);
    await expect(ensureIntegrationWorktree(root, ENV)).rejects.toThrow(/no feature branch/);
  });

  test("the launch prompt names the feature branch the piece was cut from, and a plan without one does not", async () => {
    const s = launchStubs();
    const root = await twoPieces();
    expect((await launch(root, "a", s)).code).toBe(0);
    const texts = () => s.api().flatMap((c) => (c.method === "post" && c.path.endsWith("/prompt") ? [(c.data as { text: string }).text] : []));
    expect(texts()[0]).toContain(`on the branch atree/a, cut from the feature branch ${FEATURE}`);

    const plain = await twoPieces();
    dropIntegration(plain);
    expect((await launch(plain, "a", s)).code).toBe(0);
    expect(texts()[1]).toContain("on the branch atree/a. Keep to");
  });

  test("a missing feature branch stops the launch with a reason and leaves the piece queued", async () => {
    const root = await twoPieces();
    git(root, "branch", "-D", FEATURE);
    const s = launchStubs();
    const r = await launch(root, "a", s);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain(`the feature branch ${FEATURE} is missing`);
    expect(node(root, "a").status).toBe("queued");
  });
});

describe("ensureIntegrationWorktree", () => {
  test("adds .atree/worktrees/_integration on the feature branch, reuses it, and keeps it out of git status", async () => {
    const root = tempRepo();
    await ok(root, ["init", "Feature"]);
    const dir = await ensureIntegrationWorktree(root, ENV);
    expect(dir).toBe(integrationPath(root));
    expect(dir).toBe(join(root, ".atree", "worktrees", "_integration"));
    expect(git(dir, "rev-parse", "--abbrev-ref", "HEAD").trim()).toBe(FEATURE);
    writeFileSync(join(dir, "wip.txt"), "x");
    expect(await ensureIntegrationWorktree(root, ENV)).toBe(dir);
    expect(readFileSync(join(dir, "wip.txt"), "utf8")).toBe("x");
    expect(git(root, "status", "--porcelain", "--untracked-files=all")).not.toContain("worktrees");
  });

  test("switches the worktree over when atree config moves the plan to another branch", async () => {
    const root = tempRepo();
    await ok(root, ["init", "Feature"]);
    const dir = await ensureIntegrationWorktree(root, ENV);
    await ok(root, ["config", "--integration", "other"]);
    expect(await ensureIntegrationWorktree(root, ENV)).toBe(dir);
    expect(git(dir, "rev-parse", "--abbrev-ref", "HEAD").trim()).toBe("other");
  });
});

describe("atree config", () => {
  test("with no options prints the feature branch and the check", async () => {
    const root = tempRepo();
    await ok(root, ["init", "Feature"]);
    const short = head(root).slice(0, 7);
    expect((await ok(root, ["config"])).stdout).toBe(`integration: ${FEATURE} (cut from ${short})\ncheck: none\n`);
    dropIntegration(root);
    expect((await ok(root, ["config"])).stdout).toBe("integration: none; pieces start from HEAD\ncheck: none\n");
  });

  test("--check sets the check, and an empty one removes it", async () => {
    const root = tempRepo();
    await ok(root, ["init", "Feature"]);
    await ok(root, ["config", "--check", "npm test"]);
    expect(readGraph(root)).toMatchObject({ check: "npm test", integration: { branch: FEATURE } });
    expect((await ok(root, ["config"])).stdout).toContain("check: npm test\n");
    await ok(root, ["config", "--check", ""]);
    expect(readGraph(root)).not.toHaveProperty("check");
  });

  test("--integration adopts an existing branch, with the commit it shares with HEAD as its base", async () => {
    const root = tempRepo();
    const shared = head(root);
    git(root, "switch", "-q", "-c", "mine");
    commitFile(root, "mine.txt", "x");
    git(root, "switch", "-q", "main");
    commitFile(root, "main.txt", "y");
    await ok(root, ["init", "Feature"]);
    await ok(root, ["config", "--integration", "mine"]);
    expect(integrationOf(root)).toEqual({ branch: "mine", base: shared });
  });

  test("--integration cuts a branch that does not exist from HEAD", async () => {
    const root = tempRepo();
    await ok(root, ["init", "Feature"]);
    dropIntegration(root);
    await ok(root, ["config", "--integration", "feature/new"]);
    expect(integrationOf(root)).toEqual({ branch: "feature/new", base: head(root) });
    expect(head(root, "feature/new")).toBe(head(root));
  });

  test("refuses a bad branch name, and a repo with no plan, without making a branch", async () => {
    const root = tempRepo();
    await ok(root, ["init", "Feature"]);
    const bad = await cli(root, ["config", "--integration", "no..dots"]);
    expect(bad.code).toBe(1);
    expect(bad.stderr).toContain('"no..dots" is not a valid branch name');

    const empty = tempRepo();
    const r = await cli(empty, ["config", "--integration", "x"]);
    expect(r.code).toBe(1);
    expect(r.stderr).toMatch(/atree init/);
    expect(git(empty, "branch", "--list", "x")).toBe("");
  });
});
