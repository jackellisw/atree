import { type HookPayload, findThread } from "./hooks.js";
import { isDone, upstream } from "./schema.js";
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

/**
 * Waits until something the payload's thread waits on finishes, then returns `rollUp`'s text for it. Null when there is
 * nothing to wait for: no thread, the thread is done, nothing upstream is open, a newer waiter replaced this one, or time ran out.
 */
export async function awaitRollUp(root: string, payload: HookPayload): Promise<string | null> {
  const thread = findThread(store.load(root), root, payload);
  if (!thread) return null;
  store.claimWaiter(root, thread.id, { pid: process.pid, session_id: payload.session_id, at: new Date().toISOString() });
  const giveUpAt = Date.now() + GIVE_UP_MS;
  try {
    for (;;) {
      if (store.waiterPid(root, thread.id) !== process.pid) return null;
      const graph = store.load(root);
      if (isDone(graph, thread.id)) return null;
      const text = rollUp(root, payload);
      // Woken with a bare report, a session acknowledged it and stopped (measured with a real session); it needs the ask.
      // A waiter from an earlier Stop can fire mid-turn, so the text does not say the session was idle.
      if (text !== "") {
        return `${text}\nA piece ${thread.id} waits on has finished. Carry on with ${thread.id} using it: fold it into your work, or ask the user what it leaves open. Do not just acknowledge it.\n`;
      }
      if (upstream(graph, thread.id).every((t) => t.status === "done") || Date.now() > giveUpAt) return null;
      await new Promise((r) => setTimeout(r, POLL_MS));
    }
  } finally {
    store.releaseWaiter(root, thread.id, process.pid);
  }
}
