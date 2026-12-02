import { spawn } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import lockfile from "proper-lockfile";
import { worktreePath } from "./hooks.js";
import { ensureIntegrationWorktree, integrationPath } from "./integration.js";
import { branchFor } from "./launch.js";
import { reportFailure } from "./lead.js";
import { cleanEnv } from "./opencode.js";
import { type Graph, GraphError, type NodeId } from "./schema.js";

/**
 * What the gate found. `merged`: the feature branch's tip after the piece went in, or, in a plan with no feature
 * branch, the piece's own tip. `ran`: whether it made a merge commit and ran a check. `detail` says what went wrong and
 * ends with the end of the output.
 */
export type GateResult =
  | { ok: true; merged: string; ran: { merge: boolean; check: boolean } }
  | { ok: false; reason: "dirty" | "conflict" | "check"; detail: string };

/** How long `done` waits for another piece's merge and check to finish. */
export const LOCK_WAIT_MS = 30 * 60_000;
/** How much of a failed check's output the reason carries. */
const TAIL_LINES = 40;
const TAIL_CHARS = 4000;

const NOTHING = { merge: false, check: false } as const;

const lockPath = (root: string) => join(root, ".atree", "integration.lock");

/** The command the gate runs for a piece: its own, else the plan's. Null when there is none, or it is "". */
export function checkFor(graph: Graph, id: NodeId): string | null {
  const n = graph.nodes.find((x) => x.id === id);
  const check = (n?.kind === "thread" ? n.check : undefined) ?? graph.check;
  return check === undefined || check.trim() === "" ? null : check;
}

/** Whether a piece has anything for the gate to look at: a worktree or a branch. A piece never launched has neither. */
export async function hasWork(root: string, id: NodeId, env: NodeJS.ProcessEnv): Promise<boolean> {
  if (existsSync(join(worktreePath(root, id), ".git"))) return true;
  return (await run("git", ["rev-parse", "--verify", "--quiet", `refs/heads/${branchFor(id)}`], root, env)).code === 0;
}

/**
 * Checks a finished piece and merges it into the feature branch, so a piece counts as done only when the combined code
 * passes the project's check:
 *
 * 1. Refuses uncommitted work in the piece's worktree.
 * 2. Takes .atree/integration.lock, waiting up to 30 minutes, so merges go in one after the other.
 * 3. Merges atree/<id> with --no-ff in the _integration worktree, on a detached HEAD at the feature branch's tip.
 * 4. Runs the check there with sh -c, on the combined code.
 * 5. Moves the feature branch to the merge only when both pass. On a conflict or a failed check the branch never
 *    moved, so it stays where it was; so does it when the process dies half way.
 *
 * A piece whose branch holds nothing the feature branch lacks changes nothing, so it passes without a merge or a check.
 * A plan with no feature branch runs the check in the piece's worktree and merges nothing. Never touches the main
 * checkout. Throws on a failure that is not the piece's fault, such as a missing feature branch. A failed check or a
 * conflict is also sent to the plan's lead session, when one runs.
 */
export async function gate(root: string, graph: Graph, id: NodeId, env: NodeJS.ProcessEnv): Promise<GateResult> {
  const result = await checkAndMerge(root, graph, id, env);
  // A failed check or a conflict also goes to the lead, once the lock is released.
  if (!result.ok) await reportFailure(root, graph, id, result, env);
  return result;
}

async function checkAndMerge(root: string, graph: Graph, id: NodeId, env: NodeJS.ProcessEnv): Promise<GateResult> {
  const piece = worktreePath(root, id);
  const hasTree = existsSync(join(piece, ".git"));
  if (hasTree) {
    const dirty = await uncommitted(piece, env);
    if (dirty.length > 0) {
      return {
        ok: false,
        reason: "dirty",
        detail: `${piece} has uncommitted changes; commit them on ${branchFor(id)}, then run atree done again:\n${tail(dirty.join("\n"))}`,
      };
    }
  }
  const check = checkFor(graph, id);
  if (graph.integration === undefined) {
    if (!hasTree) {
      if (check !== null) throw new GraphError(`"${id}" has no worktree at ${piece} to run its check in`);
      return { ok: true, merged: (await gitOk(root, env, "rev-parse", `refs/heads/${branchFor(id)}`)).trim(), ran: NOTHING };
    }
    const tip = (await gitOk(piece, env, "rev-parse", "HEAD")).trim();
    if (check === null) return { ok: true, merged: tip, ran: NOTHING };
    const result = await runCheck(check, piece, env);
    return result === null ? { ok: true, merged: tip, ran: { merge: false, check: true } } : { ok: false, reason: "check", detail: result };
  }
  const release = await takeLock(root);
  try {
    return await mergeAndCheck(root, graph.integration.branch, id, check, env);
  } finally {
    await release();
  }
}

async function mergeAndCheck(root: string, feature: string, id: NodeId, check: string | null, env: NodeJS.ProcessEnv): Promise<GateResult> {
  const branch = branchFor(id);
  const dir = integrationPath(root);
  // A gate that died half way leaves a merge, or a detached HEAD; the branch never moved, so dropping both loses nothing.
  if (existsSync(join(dir, ".git"))) {
    await run("git", ["merge", "--abort"], dir, env);
    await gitOk(dir, env, "reset", "--quiet", "--hard");
    await gitOk(dir, env, "clean", "-fdq");
  }
  await ensureIntegrationWorktree(root, env);
  const before = (await gitOk(dir, env, "rev-parse", `refs/heads/${feature}`)).trim();
  const tip = (await gitOk(root, env, "rev-parse", "--verify", "--quiet", `refs/heads/${branch}`).catch(() => {
    throw new GraphError(`"${id}" has no branch ${branch} to merge`);
  })).trim();
  if ((await run("git", ["merge-base", "--is-ancestor", tip, before], dir, env)).code === 0) return { ok: true, merged: before, ran: NOTHING };

  await gitOk(dir, env, "switch", "--quiet", "--detach", before);
  try {
    const merge = await run("git", ["merge", "--no-ff", "--no-edit", "-m", `Merge ${branch} into ${feature}`, branch], dir, env);
    if (merge.code !== 0) {
      const conflicts = (await run("git", ["diff", "--name-only", "--diff-filter=U"], dir, env)).stdout.trim();
      await run("git", ["merge", "--abort"], dir, env);
      if (conflicts === "") throw new Error(`git merge of ${branch} into ${feature} failed: ${tail(merge.output)}`);
      const files = conflicts.split("\n");
      return {
        ok: false,
        reason: "conflict",
        detail: `${branch} conflicts with ${feature} in ${files.join(", ")}. Merge ${feature} into ${branch}, resolve, commit, and run atree done again.\n${tail(merge.output)}`,
      };
    }
    const merged = (await gitOk(dir, env, "rev-parse", "HEAD")).trim();
    if (check !== null) {
      const failed = await runCheck(check, dir, env);
      if (failed !== null) return { ok: false, reason: "check", detail: `${failed}\nThe feature branch ${feature} is unchanged.` };
    }
    // Only now does the feature branch move, and only from where it was when the merge began.
    await gitOk(dir, env, "update-ref", "-m", `atree: merge ${branch}`, `refs/heads/${feature}`, merged, before);
    return { ok: true, merged, ran: { merge: true, check: check !== null } };
  } finally {
    // Back onto the feature branch, at its new tip after a merge or where it was after a failure.
    await run("git", ["reset", "--quiet", "--hard"], dir, env);
    await run("git", ["clean", "-fdq"], dir, env);
    await run("git", ["switch", "--quiet", feature], dir, env);
  }
}

/** Runs the check with sh -c in `cwd`. Null when it passes, else why it failed with the end of its output. */
async function runCheck(check: string, cwd: string, env: NodeJS.ProcessEnv): Promise<string | null> {
  const r = await run("sh", ["-c", check], cwd, env);
  if (r.code === 0) return null;
  const how = r.code === null ? "was stopped" : `exited ${r.code}`;
  return `the check \`${check}\` ${how} in ${cwd}. The end of its output:\n${tail(r.output)}`;
}

/** The worktree's uncommitted changes, untracked files included, as `git status --short` lists them. */
async function uncommitted(dir: string, env: NodeJS.ProcessEnv): Promise<string[]> {
  return (await gitOk(dir, env, "status", "--porcelain", "--untracked-files=all"))
    .split("\n")
    .filter((l) => l.trim() !== "");
}

/** Takes .atree/integration.lock, waiting up to LOCK_WAIT_MS. Resolves to its release. */
async function takeLock(root: string): Promise<() => Promise<void>> {
  mkdirSync(join(root, ".atree"), { recursive: true });
  const file = lockPath(root);
  // A held lock's mtime is refreshed every 10 seconds; one not refreshed for a minute belongs to a process that died.
  const opts = { lockfilePath: file, realpath: false, stale: 60_000, update: 10_000, onCompromised: () => {} };
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    try {
      return await lockfile.lock(file, opts);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ELOCKED") throw err;
      if (Date.now() > deadline) throw new Error(`another piece held ${file} for ${LOCK_WAIT_MS / 60_000} minutes; run atree done again later`);
      await new Promise((r) => setTimeout(r, 200 + Math.random() * 300));
    }
  }
}

type Run = { code: number | null; stdout: string; output: string };

/** Runs a program to the end. `output` holds stdout and stderr as they came. */
function run(cmd: string, args: string[], cwd: string, env: NodeJS.ProcessEnv): Promise<Run> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { cwd, env: cleanEnv(env), stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let output = "";
    child.stdout.on("data", (d: Buffer) => {
      stdout += d.toString();
      output += d.toString();
    });
    child.stderr.on("data", (d: Buffer) => (output += d.toString()));
    child.once("error", reject);
    child.once("close", (code) => resolve({ code, stdout, output }));
  });
}

async function gitOk(cwd: string, env: NodeJS.ProcessEnv, ...args: string[]): Promise<string> {
  const r = await run("git", args, cwd, env);
  if (r.code !== 0) throw new Error(`git ${args[0]} failed: ${r.output.trim().split("\n").at(-1) ?? ""}`);
  return r.stdout;
}

/** The last lines of some output, short enough to read in an agent's shell. */
function tail(text: string): string {
  const lines = text.trimEnd().split("\n");
  const end = lines.slice(-TAIL_LINES).join("\n");
  const cut = end.length > TAIL_CHARS ? `…${end.slice(-TAIL_CHARS)}` : end;
  return lines.length > TAIL_LINES ? `…\n${cut}` : cut;
}
