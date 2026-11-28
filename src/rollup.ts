import { prompt } from "./opencode.js";
import { type Graph, type NodeId, type Thread, upstream } from "./schema.js";
import * as store from "./store.js";

/** The message that tells a session the pieces in `fresh` finished, with what each one decided. */
export function rollUpText(root: string, graph: Graph, thread: Thread, fresh: NodeId[]): string {
  const finished = fresh.map((id) => {
    const t = graph.nodes.find((n) => n.id === id);
    const title = t ? ` (${t.title})` : "";
    const summary = store.readSummary(root, id);
    return summary === null ? `${id}${title} is done. It left no summary.` : `${id}${title} is done. Its summary:\n${summary}`;
  });
  return [
    `atree: pieces that ${thread.id} waits on have finished.`,
    ...finished,
    // Woken with a bare report, a session acknowledged it and stopped (measured with a real session); it needs the ask.
    `Carry on with ${thread.id} using what they decided: fold it into your work, or ask the user what it leaves open. Do not just acknowledge it.`,
  ].join("\n\n");
}

/**
 * Tells each live session what finished upstream of its thread since it last heard: a queued prompt, so a busy
 * session reads it after its current turn and an idle one starts on it at once. The pieces are claimed as told before
 * the prompt goes, so two `done`s at once cannot both report one piece, and handed back if the service refuses it.
 * Returns a line per session told and an error per session that could not be.
 */
export async function tellWaiting(root: string, env: NodeJS.ProcessEnv): Promise<{ lines: string[]; errors: string[] }> {
  const graph = store.load(root);
  const lines: string[] = [];
  const errors: string[] = [];
  for (const thread of graph.nodes) {
    if (thread.kind !== "thread" || thread.session_id === null || (thread.status !== "building" && thread.status !== "needs_you")) continue;
    const done = upstream(graph, thread.id).filter((t) => t.status === "done").map((t) => t.id);
    const fresh = store.tell(root, thread.id, done);
    if (fresh.length === 0) continue;
    try {
      await prompt(thread.session_id, rollUpText(root, graph, thread, fresh), "queue", root, env);
      lines.push(`atree: told ${thread.id} that ${fresh.join(", ")} finished`);
    } catch (err) {
      store.untell(root, thread.id, fresh);
      errors.push(`atree: could not tell ${thread.id} that ${fresh.join(", ")} finished: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return { lines, errors };
}
