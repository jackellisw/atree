import type { Command } from "commander";
import { Recorded, applyMark, findThread, record } from "../hooks.js";
import { notifyNeedsYou } from "../notify.js";
import type { Status, Thread } from "../schema.js";
import * as store from "../store.js";
import { recordSubagent } from "../subagents.js";
import { recordLimits, recordUsage } from "../usage.js";
import { neverFail, readStdin, repo } from "./shared.js";

export function register(program: Command): void {
  program
    .command("record")
    .description("plugin entry point: read a session event on stdin and update the matching thread's status and activity")
    .allowExcessArguments()
    .allowUnknownOption()
    .action(neverFail(recordEvent));
}

/** The plugin runs one record at a time per location, in the order the service sent the events. */
async function recordEvent(): Promise<void> {
  const r = Recorded.safeParse(JSON.parse(await readStdin()));
  if (!r.success) return;
  const { session_id, cwd, at, event } = r.data;
  // The plugin runs record from the session's own location, so the repo is found as for any other command.
  const root = repo();
  const graph = store.load(root);
  // Model limits are the user's, whichever session reports them, so they count from a session of no piece too.
  if (event.kind === "limits") return recordLimits(root, event, at);
  const found = record(root, graph, r.data);
  if (found === null) return;
  if ("side" in found) {
    if (found.side.kind === "usage") recordUsage(root, found.thread.id, session_id, found.side, at);
    if (found.side.kind === "subagent") recordSubagent(root, found.thread.id, found.side, at);
    return;
  }
  const { thread, status, activity } = found;
  if (status !== null) {
    const session = { session_id, cwd };
    let moved: { thread: Thread; from: Status } | null = null;
    store.update(root, (g) => {
      const before = findThread(g, root, session);
      const after = applyMark(g, root, session, status, at);
      if (before !== undefined && after !== g && before.status !== status) moved = { thread: before, from: before.status };
      return after;
    });
    // Read back through a const: TypeScript does not see the assignment inside the callback.
    const change = moved as { thread: Thread; from: Status } | null;
    if (change !== null) {
      store.logStatus(root, change.thread, change.from, status, at);
      if (status === "needs_you") notifyNeedsYou(root, graph.feature, change.thread, activity, process.env);
    }
  }
  store.writeActivity(root, thread.id, activity);
}
