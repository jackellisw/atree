import { type HookPayload, findThread } from "./hooks.js";
import { upstream } from "./schema.js";
import * as store from "./store.js";

/**
 * What a running session has not heard yet: each piece whose result reaches its thread and that finished since the
 * session was last told, with its summary. Records them as told, so the next prompt brings only newer ones.
 */
export function rollUp(root: string, payload: HookPayload): string {
  const graph = store.load(root);
  const thread = findThread(graph, root, payload);
  if (!thread) return "";
  const told = store.readTold(root, thread.id);
  const fresh = upstream(graph, thread.id).filter((t) => t.status === "done" && !told.includes(t.id));
  if (fresh.length === 0) return "";
  store.writeTold(root, thread.id, [...told, ...fresh.map((t) => t.id)]);
  const finished = fresh.map((t) => {
    const summary = store.readSummary(root, t.id);
    return summary === null ? `${t.id} (${t.title}) is done. It left no summary.` : `${t.id} (${t.title}) is done. Its summary:\n${summary}`;
  });
  return [`atree: pieces that ${thread.id} waits on finished since your last message.`, ...finished].join("\n\n") + "\n";
}
