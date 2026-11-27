import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import lockfile from "proper-lockfile";
import { type Graph, GraphError, type NodeId, parseGraph } from "./schema.js";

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
const briefFile = (root: string, id: NodeId) => join(dir(root), "briefs", `${id}.md`);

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
  return withLock(root, () => {
    if (existsSync(graphFile(root))) throw new GraphError(`${graphFile(root)} already exists`);
    const graph = parseGraph({ version: 1, feature, nodes: [] });
    write(root, graph);
    return graph;
  });
}

export function update(root: string, fn: (graph: Graph) => Graph): Graph {
  if (!existsSync(graphFile(root))) throw new NoGraph(`no graph at ${graphFile(root)}; run atree init first`);
  return withLock(root, () => {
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

export function writeBrief(root: string, id: NodeId, text: string): void {
  mkdirSync(dirname(briefFile(root, id)), { recursive: true });
  writeThenRename(briefFile(root, id), text.trim() + "\n");
}

export function readBrief(root: string, id: NodeId): string | null {
  return existsSync(briefFile(root, id)) ? readFileSync(briefFile(root, id), "utf8").trim() : null;
}

function writeThenRename(file: string, text: string): void {
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, text);
  renameSync(tmp, file);
}

// proper-lockfile's sync API takes no retries, so lockSync retries by hand.
function withLock<T>(root: string, fn: () => T): T {
  const release = lockSync(root);
  try {
    return fn();
  } finally {
    release();
  }
}

function lockSync(root: string): () => void {
  const opts = { lockfilePath: join(dir(root), "graph.lock"), realpath: false, stale: 10_000 };
  const deadline = Date.now() + 15_000;
  for (;;) {
    try {
      return lockfile.lockSync(graphFile(root), opts);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ELOCKED" || Date.now() > deadline) throw err;
      sleepSync(5 + Math.random() * 20);
    }
  }
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}
