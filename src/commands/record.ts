import type { Command } from "commander";
import { Recorded, applyMark, record } from "../hooks.js";
import * as store from "../store.js";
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
  // The plugin runs record from the session's own location, so the repo is found as for any other command.
  const root = repo();
  const found = record(root, store.load(root), r.data);
  if (found === null) return;
  const { status, thread, activity } = found;
  if (status !== null) store.update(root, (g) => applyMark(g, root, { session_id: r.data.session_id, cwd: r.data.cwd }, status, r.data.at));
  store.writeActivity(root, thread.id, activity);
}
