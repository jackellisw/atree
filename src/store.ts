import { execFileSync } from "node:child_process";
import { appendFileSync, closeSync, existsSync, fstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import lockfile from "proper-lockfile";
import { z } from "zod";
import {
  Activity,
  Ask,
  AskId,
  CheckNote,
  type Graph,
  GraphError,
  Limits,
  LogEntry,
  NodeId,
  PieceUsage,
  type SessionId,
  type Status,
  Subagents,
  type Thread,
  parseGraph,
} from "./schema.js";

export class NotARepo extends Error {
  override name = "NotARepo";
}

export class NoGraph extends Error {
  override name = "NoGraph";
}

/**
 * The main repo's root, also from inside a linked worktree such as .atree/worktrees/<id>:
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

export function init(root: string, feature: string, integration?: Graph["integration"]): Graph {
  mkdirSync(dir(root), { recursive: true });
  return withLock(graphLock(root), () => {
    if (existsSync(graphFile(root))) throw new GraphError(`${graphFile(root)} already exists`);
    const graph = parseGraph({ version: 1, feature, nodes: [], ...(integration === undefined ? {} : { integration }) });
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

/** The done pieces a thread's session has been told about, by its launch prompt or by a message after `done`. */
export function readTold(root: string, id: NodeId): NodeId[] {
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
 * Records as told each of `done` the thread's session has not been told about, and returns those. Two `done`s can
 * finish at once, so the lock keeps both from reporting one piece.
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

/** Takes back pieces `tell` recorded, when the message that reported them never reached the session. */
export function untell(root: string, id: NodeId, ids: NodeId[]): void {
  mkdirSync(toldDir(root), { recursive: true });
  withLock(toldLock(root, id), () => {
    const told = readTold(root, id);
    writeThenRename(toldFile(root, id), JSON.stringify(told.filter((t) => !ids.includes(t))) + "\n");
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

const logFile = (root: string) => join(dir(root), "log.jsonl");

/** Adds one entry to .atree/log.jsonl. One write of one line, so writers in other processes never interleave inside it. */
export function appendLog(root: string, entry: LogEntry): void {
  mkdirSync(dir(root), { recursive: true });
  appendFileSync(logFile(root), JSON.stringify(LogEntry.parse(entry)) + "\n");
}

/** The log, oldest first; with `since`, only entries after that ISO time. A line that is not an entry is skipped. */
export function readLog(root: string, opts: { since?: string } = {}): LogEntry[] {
  let text: string;
  try {
    text = readFileSync(logFile(root), "utf8");
  } catch {
    return [];
  }
  const after = opts.since === undefined ? null : Date.parse(opts.since);
  return parseLog(text).filter((e) => after === null || Number.isNaN(after) || Date.parse(e.at) > after);
}

/**
 * The entries appended since byte `offset`, and the offset to read from next. A line still being written is left for
 * the next read. A log shorter than `offset` was replaced, so it is read from the start.
 */
export function readLogFrom(root: string, offset: number): { entries: LogEntry[]; offset: number } {
  let fd: number;
  try {
    fd = openSync(logFile(root), "r");
  } catch {
    return { entries: [], offset: 0 };
  }
  try {
    const size = fstatSync(fd).size;
    const from = size < offset ? 0 : offset;
    if (size === from) return { entries: [], offset: from };
    const buf = Buffer.alloc(size - from);
    readSync(fd, buf, 0, buf.length, from);
    const end = buf.lastIndexOf(0x0a);
    if (end === -1) return { entries: [], offset: from };
    return { entries: parseLog(buf.subarray(0, end + 1).toString("utf8")), offset: from + end + 1 };
  } finally {
    closeSync(fd);
  }
}

/** The size of the log in bytes, where a reader that wants only new entries starts. */
export function logSize(root: string): number {
  return statSync(logFile(root), { throwIfNoEntry: false })?.size ?? 0;
}

function parseLog(text: string): LogEntry[] {
  return text.split("\n").flatMap((line) => {
    if (line.trim() === "") return [];
    try {
      const parsed = LogEntry.safeParse(JSON.parse(line));
      return parsed.success ? [parsed.data] : [];
    } catch {
      return [];
    }
  });
}

const STATUS_WORDS: Record<Status, string> = {
  queued: "is back in the queue",
  building: "is building",
  needs_you: "needs you",
  checking: "is being checked",
  done: "is done",
};

/** Logs a thread's move from one status to another. */
export function logStatus(root: string, thread: Thread, from: Status, to: Status, at: string): void {
  appendLog(root, { at, kind: "status", id: thread.id, text: `${thread.title} ${STATUS_WORDS[to]}`, data: { from, to } });
}

/** A JSON file per piece and kind: what the gate found, the session's cost, and its subagents. */
type PieceNote = "checks" | "usage" | "subagents";
const pieceNoteFile = (root: string, note: PieceNote, id: NodeId) => join(dir(root), note, `${id}.json`);

function writeJson(file: string, value: unknown): void {
  mkdirSync(dirname(file), { recursive: true });
  writeThenRename(file, JSON.stringify(value) + "\n");
}

function readJson<T>(file: string, schema: z.ZodType<T>): T | null {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return null;
  }
  const parsed = schema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

/** The ids of the pieces with a note of this kind. */
function listPieceNotes(root: string, note: PieceNote): NodeId[] {
  const folder = join(dir(root), note);
  const files = existsSync(folder) ? readdirSync(folder) : [];
  return files.flatMap((f) => {
    if (!f.endsWith(".json")) return [];
    const id = NodeId.safeParse(basename(f, ".json"));
    return id.success ? [id.data] : [];
  });
}

export const writeCheck = (root: string, id: NodeId, check: CheckNote) => writeJson(pieceNoteFile(root, "checks", id), CheckNote.parse(check));
export const readCheck = (root: string, id: NodeId) => readJson(pieceNoteFile(root, "checks", id), CheckNote);
export const clearCheck = (root: string, id: NodeId) => rmSync(pieceNoteFile(root, "checks", id), { force: true });

export const writePieceUsage = (root: string, id: NodeId, usage: PieceUsage) => writeJson(pieceNoteFile(root, "usage", id), PieceUsage.parse(usage));
export const readPieceUsage = (root: string, id: NodeId) => readJson(pieceNoteFile(root, "usage", id), PieceUsage);
export function listPieceUsage(root: string): { id: NodeId; usage: PieceUsage }[] {
  return listPieceNotes(root, "usage").flatMap((id) => {
    const usage = readPieceUsage(root, id);
    return usage === null ? [] : [{ id, usage }];
  });
}

const subagentsLock = (root: string, id: NodeId) => join(dir(root), "subagents", `${id}.lock`);

export const readSubagents = (root: string, id: NodeId): Subagents => readJson(pieceNoteFile(root, "subagents", id), Subagents) ?? [];
/** Changes a piece's subagents under its own lock, so two records of one piece cannot lose each other's change. */
export function updateSubagents(root: string, id: NodeId, fn: (subagents: Subagents) => Subagents): Subagents {
  mkdirSync(join(dir(root), "subagents"), { recursive: true });
  return withLock(subagentsLock(root, id), () => {
    const next = Subagents.parse(fn(readSubagents(root, id)));
    writeJson(pieceNoteFile(root, "subagents", id), next);
    return next;
  });
}

const limitsFile = (root: string) => join(dir(root), "usage.json");
export const writeLimits = (root: string, limits: Limits) => writeJson(limitsFile(root), Limits.parse(limits));
export const readLimits = (root: string) => readJson(limitsFile(root), Limits);

const askFile = (root: string, id: AskId) => join(dir(root), "asks", `${id}.json`);
export const writeAsk = (root: string, ask: Ask) => writeJson(askFile(root, ask.id), Ask.parse(ask));
export const readAsk = (root: string, id: AskId) => readJson(askFile(root, id), Ask);
/** Every question asked in this plan, oldest first. */
export function listAsks(root: string): Ask[] {
  const folder = join(dir(root), "asks");
  const files = existsSync(folder) ? readdirSync(folder) : [];
  return files
    .flatMap((f) => {
      const id = AskId.safeParse(basename(f, ".json"));
      const ask = f.endsWith(".json") && id.success ? readAsk(root, id.data) : null;
      return ask === null ? [] : [ask];
    })
    .sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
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
