import RULES from "../docs/lead.md";
import type { GateResult } from "./gate.js";
import { createSession, deleteSession, prompt } from "./opencode.js";
import { type Graph, GraphError, type NodeId, SessionId, type Thread, blockers } from "./schema.js";
import * as store from "./store.js";

/**
 * The lead: one OpenCode session per plan, in the repo root, that takes failed checks, merge conflicts and questions
 * before the user. Its rules are docs/lead.md, built into the CLI. The graph records it as `lead_session_id`.
 */

/** The title of the lead's session, as OpenCode lists it. */
export const LEAD_TITLE = "lead";

/** How many times each piece has failed `atree done`, from the `checked` entries in the log. */
export function failedDones(root: string): Map<NodeId, number> {
  const counts = new Map<NodeId, number>();
  for (const e of store.readLog(root)) {
    if (e.kind === "checked" && e.id !== undefined && e.data?.ok === false) counts.set(e.id, (counts.get(e.id) ?? 0) + 1);
  }
  return counts;
}

/** The plan as the lead first sees it: every piece with its status, what it waits on, and its failed dones. */
export function planStatus(graph: Graph, failed: ReadonlyMap<NodeId, number>, openAsks: readonly string[]): string {
  const lines = [`Feature: ${graph.feature}`];
  if (graph.integration !== undefined) lines.push(`Feature branch: ${graph.integration.branch}`);
  lines.push(`Check: ${graph.check === undefined || graph.check.trim() === "" ? "none" : `\`${graph.check}\``}`);
  lines.push("Pieces:");
  const walk = (parent: NodeId | null, depth: number) => {
    for (const n of graph.nodes.filter((x) => x.parent === parent)) {
      const parts = [`${n.id} (${n.title})`];
      if (n.kind === "head") parts.push("head");
      else parts.push(`${n.mode}, ${n.status}`);
      const waiting = blockers(graph, n.id);
      if (waiting.length > 0) parts.push(`waits on ${waiting.join(", ")}`);
      const times = failed.get(n.id) ?? 0;
      if (times > 0) parts.push(`failed atree done ${times} time${times === 1 ? "" : "s"}`);
      lines.push(`${"  ".repeat(depth)}- ${parts.join("; ")}`);
      walk(n.id, depth + 1);
    }
  };
  walk(null, 0);
  if (graph.nodes.length === 0) lines.push("- none yet");
  lines.push(openAsks.length === 0 ? "Open questions to you: none" : `Open questions to you: ${openAsks.join(", ")}`);
  return lines.join("\n");
}

/** The lead's first prompt: who it is, docs/lead.md, and the plan as it stands. */
export function leadPrompt(graph: Graph, status: string, rules = RULES): string {
  return [
    `You are the lead session for the feature "${graph.feature}", tracked by atree. You run in the repo root, not in a piece's worktree.`,
    rules.trim(),
    `## The plan now\n\n${status}`,
    [
      "## Now",
      "Read the plan above, then wait. Questions, failed checks and merge conflicts reach you here as messages, each saying what to do with it.",
      "Run `atree status` for the plan as it stands, and read `.atree/log.jsonl`, `.atree/checks/<id>.json`, `.atree/briefs/` and `.atree/summaries/` for its record.",
      "Do not reply to the user unless docs/lead.md says to: escalate with `atree ask user`.",
    ].join("\n"),
  ].join("\n\n");
}

/** Starts the plan's lead session in the repo root and records it in the graph. Refuses a second lead. */
export async function startLead(root: string, env: NodeJS.ProcessEnv): Promise<string> {
  const graph = store.load(root);
  if (graph.lead_session_id !== undefined) {
    throw new GraphError(`the lead is already running (session ${graph.lead_session_id}); stop it with atree lead stop first`);
  }
  const open = store
    .listAsks(root)
    .filter((a) => a.to === "lead" && a.answer === null)
    .map((a) => a.id);
  const text = leadPrompt(graph, planStatus(graph, failedDones(root), open));
  const model = env.ATREE_MODEL?.trim() || undefined;
  const session = SessionId.parse(await createSession({ directory: root, title: LEAD_TITLE, metadata: { atree: { lead: true } }, model }, env));
  try {
    await prompt(session, text, "steer", root, env);
  } catch (err) {
    await deleteSession(session, root, env).catch(() => {});
    throw err;
  }
  let raced: SessionId | null = null;
  store.update(root, (g) => {
    if (g.lead_session_id !== undefined) {
      raced = g.lead_session_id;
      return g;
    }
    return { ...g, lead_session_id: session };
  });
  if (raced !== null) {
    await deleteSession(session, root, env).catch(() => {});
    throw new GraphError(`another lead started while this one did (session ${raced}); kept that one`);
  }
  const at = new Date().toISOString();
  store.appendLog(root, { at, kind: "started", to: "lead", text: "Started the lead", data: { session_id: session, lead: true } });
  return `atree: started the lead (session ${session}) in ${root}; see it with opencode -s ${session}`;
}

/** Ends the lead's session and clears it from the graph, so questions and reports go to the user again. */
export async function stopLead(root: string, env: NodeJS.ProcessEnv): Promise<string> {
  const session = store.load(root).lead_session_id;
  if (session === undefined) throw new GraphError("no lead is running; start one with atree lead start");
  try {
    await deleteSession(session, root, env);
  } catch (err) {
    const why = err instanceof Error ? err.message : String(err);
    // A session the user already deleted is as stopped as it gets.
    if (!/not found/i.test(why)) throw new GraphError(`could not end the lead's session ${session}: ${why}`);
  }
  store.update(root, (g) => {
    if (g.lead_session_id !== session) return g;
    const { lead_session_id: _, ...rest } = g;
    return rest;
  });
  store.appendLog(root, { at: new Date().toISOString(), kind: "status", to: "lead", text: "Stopped the lead", data: { session_id: session, lead: true } });
  return `atree: stopped the lead (session ${session}); questions and failed checks go to the user again`;
}

type GateFailure = Extract<GateResult, { ok: false }>;

const WHAT: Record<GateFailure["reason"], string> = {
  dirty: "has uncommitted changes",
  conflict: "conflicts with the feature branch",
  check: "failed the check",
};

/** The report the lead receives when a piece fails the gate. `times` counts this failure. */
export function failureText(thread: Thread, failure: GateFailure, times: number): string {
  const third = times >= 3 ? " That is 3 or more, so per docs/lead.md it goes to the user." : "";
  return [
    `atree: piece ${thread.id} (${thread.title}) ${WHAT[failure.reason]} on atree done. It has failed atree done ${times} time${times === 1 ? "" : "s"}.${third}`,
    failure.detail,
    `The piece got this report too and fixes it in its own worktree. Send it only context it cannot see, with \`atree ask ${thread.id} "<message>"\`: which piece it clashes with, and which side gives way by file ownership. Bring it to the user with \`atree ask user --about ${thread.id} "<question>"\` if the check fails on the feature branch itself, or the piece is stuck.`,
  ].join("\n\n");
}

/**
 * Sends a failed check or merge conflict to the lead as a queued message and logs `told`. Does nothing without a
 * lead, or for uncommitted work, which is the piece's alone to fix. Never throws: the piece already has the report.
 */
export async function reportFailure(root: string, graph: Graph, id: NodeId, failure: GateFailure, env: NodeJS.ProcessEnv): Promise<void> {
  const session = graph.lead_session_id;
  if (session === undefined || failure.reason === "dirty") return;
  const thread = graph.nodes.find((n): n is Thread => n.id === id && n.kind === "thread");
  if (thread === undefined) return;
  try {
    // done logs this failure's `checked` after the gate returns, so it is not in the log yet.
    const times = (failedDones(root).get(id) ?? 0) + 1;
    await prompt(session, failureText(thread, failure, times), "queue", root, env);
    store.appendLog(root, {
      at: new Date().toISOString(),
      kind: "told",
      id,
      to: "lead",
      text: `The lead heard that ${thread.title} ${WHAT[failure.reason]}`,
      data: { reason: failure.reason, failed: times },
    });
  } catch (err) {
    console.error(`atree: could not send the report to the lead: ${err instanceof Error ? err.message : String(err)}`);
  }
}
