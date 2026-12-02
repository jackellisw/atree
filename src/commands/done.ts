import type { Command } from "commander";
import { type GateResult, gate, hasWork } from "../gate.js";
import { branchFor } from "../launch.js";
import { touch } from "../registry.js";
import { tellWaiting } from "../rollup.js";
import { GraphError, type NodeId, type Status, type Thread, markDone, parseNodeId, replaceNode } from "../schema.js";
import * as store from "../store.js";
import { command, now, printPump, repo } from "./shared.js";

export function register(program: Command): void {
  program
    .command("done")
    .argument("<id>")
    .option("--summary <text>", "what the piece decided or built; it reaches the pieces that wait on this one")
    .description("check a thread, merge it into the feature branch, and mark it done")
    .action(
      command(async (id: string, opts: { summary?: string }) => {
        const nodeId = parseNodeId(id);
        if (opts.summary !== undefined && opts.summary.trim() === "") throw new GraphError("--summary needs text");
        const root = repo();
        const summary = opts.summary;
        // A piece never launched has no worktree or branch, so there is nothing to check or merge.
        const gated = await hasWork(root, nodeId, process.env);
        const at = now();
        let finished: { thread: Thread; from: Status } | null = null;
        let checking: { thread: Thread; from: Status } | null = null;
        store.update(root, (g) => {
          const next = markDone(g, nodeId, at);
          const before = g.nodes.find((n) => n.id === nodeId);
          if (before?.kind !== "thread") return next;
          if (next === g) {
            // Sessions already told this piece is done would never hear a later summary, so it comes with the first done only.
            if (summary !== undefined) throw new GraphError(`"${nodeId}" is already done; give --summary with the first done`);
            return g;
          }
          if (before.status === "checking") throw new GraphError(`"${nodeId}" is being checked by another atree done; wait for it to finish`);
          if (gated) {
            checking = { thread: before, from: before.status };
            return replaceNode(g, { ...before, status: "checking", updated_at: at });
          }
          finished = { thread: before, from: before.status };
          // Written under the graph lock, before the piece turns done, so whoever sees it done can read what it decided.
          if (summary !== undefined) store.writeSummary(root, nodeId, summary);
          return next;
        });
        const toCheck = checking as { thread: Thread; from: Status } | null;
        if (toCheck !== null) {
          store.logStatus(root, toCheck.thread, toCheck.from, "checking", at);
          finished = await check(root, toCheck.thread, summary);
        }
        const change = finished as { thread: Thread; from: Status } | null;
        if (change === null) return;
        if (toCheck === null) store.logStatus(root, change.thread, change.from, "done", at);
        await touch(root);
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

/**
 * Runs the gate on a piece that is `checking`. On a pass the piece turns done, with its summary; on a fail, or any
 * error, it goes back to `building` and this throws why, so `atree done` exits 1 with the reason.
 */
async function check(root: string, thread: Thread, summary: string | undefined): Promise<{ thread: Thread; from: Status }> {
  const id = thread.id;
  let result: GateResult;
  try {
    result = await gate(root, store.load(root), id, process.env);
  } catch (err) {
    backToBuilding(root, id);
    throw err;
  }
  const at = now();
  if (!result.ok) {
    backToBuilding(root, id);
    store.writeCheck(root, id, { at, ok: false, reason: result.reason, detail: result.detail });
    store.appendLog(root, { at, kind: "checked", id, text: `${thread.title} ${FAILED[result.reason]}`, data: { ok: false, reason: result.reason } });
    throw new GraphError(`"${id}" is not done: ${result.detail}`);
  }
  try {
    store.update(root, (g) => {
      const next = markDone(g, id, at);
      if (summary !== undefined) store.writeSummary(root, id, summary);
      return next;
    });
  } catch (err) {
    backToBuilding(root, id);
    throw err;
  }
  store.writeCheck(root, id, { at, ok: true, merged: result.merged });
  const graph = store.load(root);
  const feature = graph.integration?.branch;
  if (result.ran.check) store.appendLog(root, { at, kind: "checked", id, text: `${thread.title} passed the check`, data: { ok: true } });
  if (result.ran.merge && feature !== undefined) {
    store.appendLog(root, { at, kind: "merged", id, text: `${thread.title} merged into ${feature}`, data: { branch: feature, commit: result.merged } });
    console.log(`merged ${branchFor(id)} into ${feature} at ${result.merged.slice(0, 12)}${result.ran.check ? ", and the check passed" : ""}`);
  } else if (result.ran.check) {
    console.log(`the check passed`);
  }
  store.logStatus(root, thread, "checking", "done", at);
  return { thread, from: "checking" };
}

const FAILED: Record<Exclude<GateResult, { ok: true }>["reason"], string> = {
  dirty: "has uncommitted changes",
  conflict: "conflicts with the feature branch",
  check: "failed the check",
};

/** Returns a piece the gate turned down to `building`, for its session to fix. */
function backToBuilding(root: string, id: NodeId): void {
  let from: { thread: Thread; status: Status } | null = null;
  const at = now();
  store.update(root, (g) => {
    const n = g.nodes.find((x) => x.id === id);
    if (n?.kind !== "thread" || n.status !== "checking") return g;
    from = { thread: n, status: n.status };
    return replaceNode(g, { ...n, status: "building", updated_at: at });
  });
  const change = from as { thread: Thread; status: Status } | null;
  if (change !== null) store.logStatus(root, change.thread, change.status, "building", at);
}
