import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import lockfile from "proper-lockfile";
import { z } from "zod";
import { Activity, type Graph, GraphError, NodeId, type SessionId, parseGraph } from "./schema.js";

export class NotARepo extends Error {
  override name = "NotARepo";
}

export class NoGraph extends Error {
  override name = "NoGraph";
}

/**
 * The main repo's root, also from inside a linked worktree such as .claude/worktrees/<id>:
 * every worktree shares one common git dir, and the main repo is its parent.
 */
export function findRepoRoot(cwd: string): string {
  let commonDir: string;
  try {
    commonDir = execFileSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    throw new NotARepo(`not inside a git repository: ${cwd}`);
  }
  return realpathSync(dirname(commonDir));
}

const dir = (root: string) => join(root, ".atree");
const graphFile = (root: string) => join(dir(root), "graph.json");
/** A piece's brief, written when it is added, and its summary, written when its session finishes it. */
type Note = "briefs" | "summaries";
const noteFile = (root: string, note: Note, id: NodeId) => join(dir(root), note, `${id}.md`);

export function load(root: string): Graph {
  let text: string;
  try {
    text = readFileSync(graphFile(root), "utf8");
  } catch {
    throw new NoGraph(`no graph at ${graphFile(root)}; run atree init first`);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new GraphError(`${graphFile(root)} is not valid JSON`);
  }
  return parseGraph(raw);
}

export function init(root: string, feature: string): Graph {
  mkdirSync(dir(root), { recursive: true });
  return withLock(graphLock(root), () => {
    if (existsSync(graphFile(root))) throw new GraphError(`${graphFile(root)} already exists`);
    const graph = parseGraph({ version: 1, feature, nodes: [] });
    write(root, graph);
    return graph;
  });
}

export function update(root: string, fn: (graph: Graph) => Graph): Graph {
  if (!existsSync(graphFile(root))) throw new NoGraph(`no graph at ${graphFile(root)}; run atree init first`);
  return withLock(graphLock(root), () => {
    const before = load(root);
    const after = parseGraph(fn(before));
    if (JSON.stringify(after) === JSON.stringify(before)) return before;
    write(root, after);
    return after;
  });
}

function write(root: string, graph: Graph): void {
  writeThenRename(graphFile(root), JSON.stringify(graph, null, 2) + "\n");
}

function writeNote(root: string, note: Note, id: NodeId, text: string): void {
  mkdirSync(dirname(noteFile(root, note, id)), { recursive: true });
  writeThenRename(noteFile(root, note, id), text.trim() + "\n");
}

function readNote(root: string, note: Note, id: NodeId): string | null {
  return existsSync(noteFile(root, note, id)) ? readFileSync(noteFile(root, note, id), "utf8").trim() : null;
}

export const writeBrief = (root: string, id: NodeId, text: string) => writeNote(root, "briefs", id, text);
export const readBrief = (root: string, id: NodeId) => readNote(root, "briefs", id);
export const writeSummary = (root: string, id: NodeId, text: string) => writeNote(root, "summaries", id, text);
export const readSummary = (root: string, id: NodeId) => readNote(root, "summaries", id);

const toldDir = (root: string) => join(dir(root), "told");
const toldFile = (root: string, id: NodeId) => join(toldDir(root), `${id}.json`);
const toldLock = (root: string, id: NodeId) => join(toldDir(root), `${id}.lock`);

/** The done pieces a thread's session has been told about, by its launch prompt, by `context` or by a wake. */
function readTold(root: string, id: NodeId): NodeId[] {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(toldFile(root, id), "utf8"));
  } catch {
    return [];
  }
  const parsed = NodeId.array().safeParse(raw);
  return parsed.success ? parsed.data : [];
}

export function writeTold(root: string, id: NodeId, told: NodeId[]): void {
  mkdirSync(toldDir(root), { recursive: true });
  withLock(toldLock(root, id), () => writeThenRename(toldFile(root, id), JSON.stringify(told) + "\n"));
}

/**
 * Records as told each of `done` the thread's session has not been told about, and returns those. `context` and a
 * waiting `await-rollup` run this side by side, so the lock keeps two of them from both reporting one piece.
 */
export function tell(root: string, id: NodeId, done: NodeId[]): NodeId[] {
  mkdirSync(toldDir(root), { recursive: true });
  return withLock(toldLock(root, id), () => {
    const told = readTold(root, id);
    const fresh = done.filter((d) => !told.includes(d));
    if (fresh.length > 0) writeThenRename(toldFile(root, id), JSON.stringify([...told, ...fresh]) + "\n");
    return fresh;
  });
}

const waitersDir = (root: string) => join(dir(root), "waiters");
const waiterFile = (root: string, id: NodeId) => join(waitersDir(root), `${id}.json`);
const waiterLock = (root: string, id: NodeId) => join(waitersDir(root), `${id}.lock`);

/** The `await-rollup` process that waits for a thread's roll-up. Each Stop starts one, and the newest replaces the last. */
export type Waiter = { pid: number; session_id: SessionId; at: string };

export function claimWaiter(root: string, id: NodeId, waiter: Waiter): void {
  mkdirSync(waitersDir(root), { recursive: true });
  withLock(waiterLock(root, id), () => writeThenRename(waiterFile(root, id), JSON.stringify(waiter) + "\n"));
}

/** The pid of the thread's current waiter, or null when there is none. */
export function waiterPid(root: string, id: NodeId): number | null {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(waiterFile(root, id), "utf8"));
  } catch {
    return null;
  }
  const parsed = z.object({ pid: z.number().int() }).safeParse(raw);
  return parsed.success ? parsed.data.pid : null;
}

/** Removes the waiter record if `pid` still holds it. The lock keeps a release from removing a newer waiter's claim. */
export function releaseWaiter(root: string, id: NodeId, pid: number): void {
  if (!existsSync(waiterFile(root, id))) return;
  withLock(waiterLock(root, id), () => {
    if (waiterPid(root, id) === pid) rmSync(waiterFile(root, id));
  });
}

const activityDir = (root: string) => join(dir(root), "activity");
const activityFile = (root: string, id: NodeId) => join(activityDir(root), `${id}.json`);

/**
 * Async hooks of one session race: PermissionRequest starts about 44 ms after PreToolUse and can finish
 * first. So the write keeps whichever event started later, checked under the thread's own lock.
 * graph.json and its lock are never touched.
 */
export function writeActivity(root: string, id: NodeId, activity: Activity): void {
  mkdirSync(activityDir(root), { recursive: true });
  withLock(join(activityDir(root), `${id}.lock`), () => {
    const stored = loadActivity(root, id);
    if (stored !== null && Date.parse(stored.at) > Date.parse(activity.at)) return;
    writeThenRename(activityFile(root, id), JSON.stringify(activity) + "\n");
  });
}

/** The node id an activity file belongs to, or null for any other path, such as a temp file mid-write. */
export function activityId(root: string, path: string): NodeId | null {
  if (dirname(path) !== activityDir(root) || !path.endsWith(".json")) return null;
  const id = NodeId.safeParse(basename(path, ".json"));
  return id.success ? id.data : null;
}

/** A thread's latest activity, or null when there is none or the file is not one. */
export function loadActivity(root: string, id: NodeId): Activity | null {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(activityFile(root, id), "utf8"));
  } catch {
    return null;
  }
  const parsed = Activity.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

export function listActivity(root: string): { id: NodeId; activity: Activity }[] {
  const files = existsSync(activityDir(root)) ? readdirSync(activityDir(root)) : [];
  return files.flatMap((f) => {
    const id = activityId(root, join(activityDir(root), f));
    const activity = id && loadActivity(root, id);
    return id && activity ? [{ id, activity }] : [];
  });
}

function writeThenRename(file: string, text: string): void {
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, text);
  renameSync(tmp, file);
}

const graphLock = (root: string) => join(dir(root), "graph.lock");

// proper-lockfile's sync API takes no retries, so lockSync retries by hand.
function withLock<T>(lockfilePath: string, fn: () => T): T {
  const release = lockSync(lockfilePath);
  try {
    return fn();
  } finally {
    release();
  }
}

function lockSync(lockfilePath: string): () => void {
  const opts = { lockfilePath, realpath: false, stale: 10_000 };
  const deadline = Date.now() + 15_000;
  for (;;) {
    try {
      return lockfile.lockSync(lockfilePath, opts);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ELOCKED" || Date.now() > deadline) throw err;
      sleepSync(5 + Math.random() * 20);
    }
  }
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}
