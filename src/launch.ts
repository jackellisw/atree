import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { type Graph, GraphError, type NodeId, SessionId, type Thread, isDone, isReady, replaceNode } from "./schema.js";
import * as store from "./store.js";

/** How one ready thread starts. Discuss sessions get a session id we choose; `--bg` picks its own. */
export type Launch =
  | { mode: "discuss"; id: NodeId; sessionId: SessionId; claudeArgs: string[] }
  | { mode: "build"; id: NodeId; claudeArgs: string[] };

/** The tmux session discuss pieces open in when `launch` runs outside tmux. */
const TMUX_SESSION = "agent-tree";

/**
 * Plans the launch of `id` and returns the graph to save before spawning: a discuss thread gets
 * `sessionId` recorded on it. Refuses anything but a ready thread. Pure.
 */
export function planLaunch(
  graph: Graph,
  id: NodeId,
  brief: string | null,
  sessionId: SessionId,
  now: string,
): { graph: Graph; launch: Launch } {
  const n = graph.nodes.find((x) => x.id === id);
  if (!n) throw new GraphError(`unknown id "${id}"`);
  if (n.kind === "head") throw new GraphError(`"${id}" is a head; launch its threads instead`);
  if (!isReady(graph, id)) {
    if (n.status !== "queued") throw new GraphError(`"${id}" is ${n.status}; only a queued thread can be launched`);
    const waiting = n.depends_on.filter((d) => !isDone(graph, d));
    throw new GraphError(`"${id}" waits on ${waiting.join(", ")}, not done yet`);
  }
  const prompt = launchPrompt(graph.feature, n, brief);
  const named = ["-w", id, "-n", id];
  if (n.mode === "build") return { graph, launch: { mode: "build", id, claudeArgs: ["--bg", ...named, prompt] } };
  return {
    graph: replaceNode(graph, { ...n, session_id: sessionId, updated_at: now }),
    launch: { mode: "discuss", id, sessionId, claudeArgs: [...named, "--session-id", sessionId, prompt] },
  };
}

const MODE_TEXT = {
  discuss: "This is a discuss piece. Talk it through with the user and settle its open questions. Do not write code unless the user asks.",
  build: "This is a build piece. Implement it and test it.",
} as const;

function launchPrompt(feature: string, n: Thread, brief: string | null): string {
  return [
    `You are working on one piece of the feature "${feature}", tracked by agent-tree.`,
    `Piece: ${n.id} (${n.title})`,
    MODE_TEXT[n.mode],
    `Brief:\n${brief ?? "No brief was written for this piece. Ask the user which files it owns before you change any."}`,
    [
      "Rules:",
      "- Keep to the files and modules the brief names. Other pieces run in parallel and own the rest.",
      "- Use one branch and one PR for this piece, straight to main.",
      `- When the piece is finished, run \`agent-tree done ${n.id}\`.`,
    ].join("\n"),
  ].join("\n\n");
}

/**
 * The tmux command that runs claude in a new window named after the piece, without selecting it:
 * in the current tmux session, else in the `agent-tree` session, which is created when missing.
 * With several arguments after `--`, tmux runs claude directly, so the prompt needs no quoting.
 */
function tmuxArgs(where: "current" | "existing" | "new", id: NodeId, root: string, claudeArgs: string[]): string[] {
  const run = ["-n", id, "-c", root, "--", "claude", ...claudeArgs];
  if (where === "current") return ["new-window", "-d", ...run];
  if (where === "existing") return ["new-window", "-d", "-t", `=${TMUX_SESSION}:`, ...run];
  return ["new-session", "-d", "-s", TMUX_SESSION, ...run];
}

/** Records the session id under the lock, then starts the session from the repo root. Returns what to print. */
export function launch(root: string, id: NodeId, env: NodeJS.ProcessEnv): string {
  const brief = store.readBrief(root, id);
  const sessionId = SessionId.parse(randomUUID());
  const planned: { launch?: Launch } = {};
  store.update(root, (g) => {
    const next = planLaunch(g, id, brief, sessionId, new Date().toISOString());
    planned.launch = next.launch;
    return next.graph;
  });
  const plan = planned.launch;
  if (!plan) throw new Error("store.update did not run the launch plan");

  if (plan.mode === "build") {
    run("claude", plan.claudeArgs, root);
    return `agent-tree: started ${id} with claude --bg`;
  }
  if (env.TMUX) {
    run("tmux", tmuxArgs("current", id, root, plan.claudeArgs), root);
    return `agent-tree: started ${id} in tmux window ${id} (session ${plan.sessionId})`;
  }
  const exists = spawnSync("tmux", ["has-session", "-t", `=${TMUX_SESSION}`], { cwd: root, stdio: "ignore" }).status === 0;
  run("tmux", tmuxArgs(exists ? "existing" : "new", id, root, plan.claudeArgs), root);
  return `agent-tree: started ${id} in tmux window ${TMUX_SESSION}:${id} (session ${plan.sessionId}); attach with: tmux attach -t ${TMUX_SESSION}`;
}

function run(file: string, args: string[], cwd: string): void {
  const r = spawnSync(file, args, { cwd, stdio: "inherit" });
  if (r.error) throw new Error(`could not run ${file}: ${r.error.message}`);
  if (r.status !== 0) throw new Error(`${file} exited ${r.status ?? r.signal}`);
}
