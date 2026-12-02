import type { Command } from "commander";
import { tellWaiting } from "../rollup.js";
import { GraphError, type Status, type Thread, markDone, parseNodeId } from "../schema.js";
import * as store from "../store.js";
import { command, now, printPump, repo } from "./shared.js";

export function register(program: Command): void {
  program
    .command("done")
    .argument("<id>")
    .option("--summary <text>", "what the piece decided or built; it reaches the pieces that wait on this one")
    .description("mark a thread done")
    .action(
      command(async (id: string, opts: { summary?: string }) => {
        const nodeId = parseNodeId(id);
        if (opts.summary !== undefined && opts.summary.trim() === "") throw new GraphError("--summary needs text");
        const root = repo();
        const summary = opts.summary;
        const at = now();
        let finished: { thread: Thread; from: Status } | null = null;
        store.update(root, (g) => {
          const next = markDone(g, nodeId, at);
          const before = g.nodes.find((n) => n.id === nodeId);
          finished = next !== g && before?.kind === "thread" ? { thread: before, from: before.status } : null;
          if (summary === undefined) return next;
          // Sessions already told this piece is done would never hear a later summary, so it comes with the first done only.
          if (next === g) throw new GraphError(`"${nodeId}" is already done; give --summary with the first done`);
          // Written under the graph lock, before the piece turns done, so whoever sees it done can read what it decided.
          store.writeSummary(root, nodeId, summary);
          return next;
        });
        const change = finished as { thread: Thread; from: Status } | null;
        if (change !== null) store.logStatus(root, change.thread, change.from, "done", at);
        // The piece is done whatever happens next: a failed tell or pump must not fail done, or a retry would be refused as already done.
        try {
          const told = await tellWaiting(root, process.env);
          for (const line of told.lines) console.log(line);
          for (const error of told.errors) console.error(error);
        } catch (err) {
          console.error(`atree: ${nodeId} is done, but the sessions that wait on it could not be told: ${err instanceof Error ? err.message : String(err)}`);
        }
        try {
          await printPump(root);
        } catch (err) {
          console.error(`atree: ${nodeId} is done, but the build queue could not start the next piece: ${err instanceof Error ? err.message : String(err)}; run atree pump`);
        }
      }),
    );
}
