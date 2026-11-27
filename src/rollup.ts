import { execFileSync } from "node:child_process";
import { basename } from "node:path";
import { type HookPayload, findThread } from "./hooks.js";
import { type NodeId, isDone, upstream } from "./schema.js";
import * as store from "./store.js";

/**
 * What a running session has not heard yet: each piece whose result reaches its thread and that finished since the
 * session was last told, with its summary. Records them as told, so the next prompt brings only newer ones.
 */
export function rollUp(root: string, payload: HookPayload): string {
  const graph = store.load(root);
  const thread = findThread(graph, root, payload);
  if (!thread) return "";
  const done = upstream(graph, thread.id).filter((t) => t.status === "done");
  const fresh = store.tell(root, thread.id, done.map((t) => t.id));
  if (fresh.length === 0) return "";
  const finished = done.filter((t) => fresh.includes(t.id)).map((t) => {
    const summary = store.readSummary(root, t.id);
    return summary === null ? `${t.id} (${t.title}) is done. It left no summary.` : `${t.id} (${t.title}) is done. Its summary:\n${summary}`;
  });
  return [`atree: pieces that ${thread.id} waits on finished since your last message.`, ...finished].join("\n\n") + "\n";
}

const POLL_MS = 2000;
/** Just under the await-rollup hook's timeout in plugin/hooks/hooks.json, so the waiter gives up before Claude Code kills it. */
const GIVE_UP_MS = (86_400 - 60) * 1000;

/** One look at the graph: wake the session with `text`, stop waiting, or look again after the next poll. */
type Look = { kind: "wake"; text: string } | { kind: "stop" } | { kind: "wait" };

/**
 * Waits until something the payload's thread waits on finishes, then returns `rollUp`'s text for it. Null when there is
 * nothing to wait for: no thread, the thread is done or gone, nothing upstream is open, a newer waiter replaced this one,
 * the session that started it has exited, a signal ended it, or time ran out.
 */
export async function awaitRollUp(root: string, payload: HookPayload): Promise<string | null> {
  const thread = findThread(store.load(root), root, payload);
  if (!thread) return null;
  const session = sessionPid();
  const release = () => store.releaseWaiter(root, thread.id, process.pid);
  const quit = () => {
    release();
    process.exit(0);
  };
  process.once("SIGTERM", quit);
  process.once("SIGHUP", quit);
  store.claimWaiter(root, thread.id, { pid: process.pid, session_id: payload.session_id, at: new Date().toISOString() });
  const giveUpAt = Date.now() + GIVE_UP_MS;
  try {
    for (;;) {
      const look = lookOnce(root, payload, thread.id, session);
      if (look.kind === "wake") return look.text;
      if (look.kind === "stop" || Date.now() > giveUpAt) return null;
      await new Promise((r) => setTimeout(r, POLL_MS));
    }
  } finally {
    process.off("SIGTERM", quit);
    process.off("SIGHUP", quit);
    release();
  }
}

/** A graph that cannot be read right now, or a lock that times out, is worth another look; a graph that is gone is not. */
function lookOnce(root: string, payload: HookPayload, id: NodeId, session: number | null): Look {
  try {
    if (store.waiterPid(root, id) !== process.pid) return { kind: "stop" };
    // rollUp records what it reports as told, so a waiter whose session has gone must not call it.
    if (session !== null && !alive(session)) return { kind: "stop" };
    const graph = store.load(root);
    if (!graph.nodes.some((n) => n.id === id) || isDone(graph, id)) return { kind: "stop" };
    const text = rollUp(root, payload);
    // Woken with a bare report, a session acknowledged it and stopped (measured with a real session); it needs the ask.
    // A waiter from an earlier Stop can fire mid-turn, so the text does not say the session was idle.
    if (text !== "") {
      return { kind: "wake", text: `${text}\nA piece ${id} waits on has finished. Carry on with ${id} using it: fold it into your work, or ask the user what it leaves open. Do not just acknowledge it.\n` };
    }
    return upstream(graph, id).every((t) => t.status === "done") ? { kind: "stop" } : { kind: "wait" };
  } catch (err) {
    return err instanceof store.NoGraph ? { kind: "stop" } : { kind: "wait" };
  }
}

/**
 * The pid of the Claude Code session that ran this hook: the nearest ancestor whose program, or the script node runs,
 * is named claude. Hooks run through sh -c, so it is usually two hops up. Null when there is none within a few hops.
 */
function sessionPid(): number | null {
  let pid = process.ppid;
  for (let hop = 0; hop < 6 && pid > 1; hop++) {
    let line: string;
    try {
      line = execFileSync("ps", ["-o", "ppid=", "-o", "args=", "-p", String(pid)], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    } catch {
      return null;
    }
    const match = /^(\d+)\s+(.*)$/.exec(line);
    if (!match?.[1] || match[2] === undefined) return null;
    const [program, script] = match[2].split(/\s+/);
    if ([program, script].some((arg) => arg !== undefined && basename(arg) === "claude")) return pid;
    pid = Number(match[1]);
  }
  return null;
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM: the process exists but belongs to someone else.
    return err instanceof Error && "code" in err && err.code === "EPERM";
  }
}
