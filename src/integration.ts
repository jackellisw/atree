import { execFile } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { cleanEnv } from "./opencode.js";
import { type Graph, GraphError } from "./schema.js";
import * as store from "./store.js";

/** The feature branch: the branch pieces start from and merge into. */
export type Integration = NonNullable<Graph["integration"]>;

/** The feature branch's worktree. Node ids cannot start with `_`, so it never collides with a piece's. */
export const integrationPath = (root: string) => join(root, ".atree", "worktrees", "_integration");

const PREFIX = "atree-feature/";
const MAX_SLUG = 50;

/** The feature's name as a branch-safe slug: lowercase letters, digits and single hyphens. */
export function slugify(feature: string): string {
  const slug = feature
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .slice(0, MAX_SLUG)
    .replace(/^-+|-+$/g, "");
  return slug === "" ? "feature" : slug;
}

/**
 * Cuts `atree-feature/<slug>` from HEAD, adding -2, -3, ... when a branch of that name exists. Null when the repo has
 * no commits, so there is nothing to cut from.
 */
export async function cutFeatureBranch(root: string, feature: string, env: NodeJS.ProcessEnv): Promise<Integration | null> {
  const base = await headCommit(root, env);
  if (base === null) return null;
  const slug = slugify(feature);
  for (let n = 1; ; n++) {
    const branch = `${PREFIX}${slug}${n === 1 ? "" : `-${n}`}`;
    if (await hasBranch(root, branch, env)) continue;
    await git(root, env, "branch", branch, base);
    return { branch, base };
  }
}

/** Deletes a feature branch that was just cut and is not used. Never throws. */
export async function dropBranch(root: string, branch: string, env: NodeJS.ProcessEnv): Promise<void> {
  await git(root, env, "branch", "--quiet", "-D", branch).catch(() => {});
}

/**
 * The feature branch for `atree config --integration <branch>`: an existing branch, with the commit it shares with
 * HEAD as its base, or a new one cut from HEAD.
 */
export async function adoptFeatureBranch(root: string, branch: string, env: NodeJS.ProcessEnv): Promise<Integration> {
  await git(root, env, "check-ref-format", "--branch", branch).catch(() => {
    throw new GraphError(`"${branch}" is not a valid branch name`);
  });
  const head = await headCommit(root, env);
  if (await hasBranch(root, branch, env)) {
    const tip = (await git(root, env, "rev-parse", `refs/heads/${branch}`)).trim();
    const shared = head === null ? null : await git(root, env, "merge-base", head, tip).then((s) => s.trim(), () => null);
    return { branch, base: shared ?? tip };
  }
  if (head === null) throw new GraphError(`the repo has no commits yet, so ${branch} has nothing to be cut from; make a first commit, then set it`);
  await git(root, env, "branch", branch, head);
  return { branch, base: head };
}

/**
 * What a new piece's branch starts from: the feature branch's tip when the plan has one, else HEAD. A repo with no
 * graph is treated as a plan without one.
 */
export async function pieceBase(root: string, env: NodeJS.ProcessEnv): Promise<string> {
  const integration = readIntegration(root);
  if (integration === undefined) return "HEAD";
  if (!(await hasBranch(root, integration.branch, env))) {
    throw new Error(`the feature branch ${integration.branch} is missing; recreate it, or pick another with atree config --integration <branch>`);
  }
  return `refs/heads/${integration.branch}`;
}

/**
 * The feature branch's worktree at .atree/worktrees/_integration, on the feature branch, created when missing. One
 * left on another branch, after `atree config --integration` changed it, is switched over.
 */
export async function ensureIntegrationWorktree(root: string, env: NodeJS.ProcessEnv): Promise<string> {
  const integration = readIntegration(root);
  if (integration === undefined) throw new GraphError("this plan has no feature branch; set one with atree config --integration <branch>");
  const { branch } = integration;
  const dir = integrationPath(root);
  await excludeWorktrees(root, env);
  if (!(await hasBranch(root, branch, env))) {
    throw new Error(`the feature branch ${branch} is missing; recreate it, or pick another with atree config --integration <branch>`);
  }
  if (existsSync(join(dir, ".git"))) {
    const on = (await git(dir, env, "rev-parse", "--abbrev-ref", "HEAD")).trim();
    if (on !== branch) await git(dir, env, "switch", "--quiet", branch);
    return dir;
  }
  mkdirSync(dirname(dir), { recursive: true });
  await git(root, env, "worktree", "add", "--quiet", dir, branch);
  return dir;
}

function readIntegration(root: string): Integration | undefined {
  try {
    return store.load(root).integration;
  } catch (err) {
    if (err instanceof store.NoGraph) return undefined;
    throw err;
  }
}

async function headCommit(root: string, env: NodeJS.ProcessEnv): Promise<string | null> {
  return git(root, env, "rev-parse", "--verify", "--quiet", "HEAD^{commit}").then((s) => s.trim(), () => null);
}

const hasBranch = (root: string, branch: string, env: NodeJS.ProcessEnv) =>
  git(root, env, "rev-parse", "--verify", "--quiet", `refs/heads/${branch}`).then(() => true, () => false);

const EXCLUDE = "/.atree/worktrees/";

/** Keeps .atree/worktrees/ out of git status, adding the line to .git/info/exclude once. */
export async function excludeWorktrees(root: string, env: NodeJS.ProcessEnv): Promise<void> {
  const raw = (await git(root, env, "rev-parse", "--git-path", "info/exclude")).trim();
  const file = isAbsolute(raw) ? raw : join(root, raw);
  const text = existsSync(file) ? readFileSync(file, "utf8") : "";
  if (text.split("\n").some((l) => l.trim() === EXCLUDE)) return;
  mkdirSync(dirname(file), { recursive: true });
  appendFileSync(file, `${text === "" || text.endsWith("\n") ? "" : "\n"}${EXCLUDE}\n`);
}

/** Runs git. A failure carries git's last stderr line. */
export function git(cwd: string, env: NodeJS.ProcessEnv, ...args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile("git", args, { cwd, env: cleanEnv(env), encoding: "utf8" }, (err, stdout, stderr) => {
      if (err) return reject(new Error(`git ${args[0]} failed: ${(stderr || err.message).trim().split("\n").at(-1)}`));
      resolve(stdout);
    });
  });
}
