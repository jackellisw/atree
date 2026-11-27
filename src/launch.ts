import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { type Graph, GraphError, type NodeId, SessionId, type Thread, blockers, isReady, replaceNode, upstream } from "./schema.js";
import * as store from "./store.js";

/** Discuss sessions get a session id we choose; `--bg` picks its own. */
export type Launch =
  | { mode: "discuss"; id: NodeId; sessionId: SessionId; claudeArgs: string[] }
  | { mode: "build"; id: NodeId; claudeArgs: string[] };

const TMUX_SESSION = "atree";

export function planLaunch(
  graph: Graph,
  id: NodeId,
  brief: string | null,
  readSummary: (id: NodeId) => string | null,
  sessionId: SessionId,
  now: string,
): { graph: Graph; launch: Launch } {
  const n = graph.nodes.find((x) => x.id === id);
  if (!n) throw new GraphError(`unknown id "${id}"`);
  if (n.kind === "head") throw new GraphError(`"${id}" is a head; launch its threads instead`);
  if (!isReady(graph, id)) {
    if (n.status !== "queued") throw new GraphError(`"${id}" is ${n.status}; only a queued thread can be launched`);
    throw new GraphError(`"${id}" waits on ${blockers(graph, id).join(", ")}, not done yet`);
  }
  const decided = upstream(graph, id).flatMap((t) => {
    const summary = readSummary(t.id);
    return summary === null ? [] : [`${t.id} (${t.title}):\n${summary}`];
  });
  const prompt = launchPrompt(graph.feature, n, brief, decided);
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

function launchPrompt(feature: string, n: Thread, brief: string | null, decided: string[]): string {
  return [
    `You are working on one piece of the feature "${feature}", tracked by atree.`,
    `Piece: ${n.id} (${n.title})`,
    MODE_TEXT[n.mode],
    `Brief:\n${brief ?? "No brief was written for this piece. Ask the user which files it owns before you change any."}`,
    ...(decided.length > 0 ? [["What earlier pieces decided:", ...decided].join("\n\n")] : []),
    [
      "Rules:",
      "- Keep to the files and modules the brief names. Other pieces run in parallel and own the rest.",
      "- Use one branch and one PR for this piece, straight to main.",
      `- If this piece is too big for one session, split it into child pieces, each owning files of its own inside this piece's files. For each child run \`atree add <child-id> --parent ${n.id} --mode discuss|build --title "<title>" --brief "<what it does and the files it owns>"\`. Run \`atree depends <child-id> <other-child-id>\` where one child needs another's result, then \`atree launch <child-id>\` for each child that \`atree status\` marks ready. Keep this session going: this piece waits on its children, and each child's summary reaches you here with the next message after it finishes.`,
      `- When the piece is finished, run \`atree done ${n.id} --summary "<what you decided or built, and what the next pieces must know, in a few lines>"\`.`,
    ].join("\n"),
  ].join("\n\n");
}

/** With several arguments after `--`, tmux runs claude directly, so the prompt needs no quoting. */
function tmuxArgs(where: "current" | "existing" | "new", id: NodeId, root: string, claudeArgs: string[]): string[] {
  const run = ["-n", id, "-c", root, "--", "claude", ...claudeArgs];
  if (where === "current") return ["new-window", "-d", ...run];
  if (where === "existing") return ["new-window", "-d", "-t", `=${TMUX_SESSION}:`, ...run];
  return ["new-session", "-d", "-s", TMUX_SESSION, ...run];
}

export function launch(root: string, id: NodeId, env: NodeJS.ProcessEnv): string {
  const brief = store.readBrief(root, id);
  const sessionId = SessionId.parse(randomUUID());
  let plan!: Launch;
  const graph = store.update(root, (g) => {
    const next = planLaunch(g, id, brief, (t) => store.readSummary(root, t), sessionId, new Date().toISOString());
    plan = next.launch;
    return next.graph;
  });
  // Every piece upstream of a ready thread finished before its session starts, so context reports only what finishes later.
  store.writeTold(root, id, upstream(graph, id).map((t) => t.id));

  if (plan.mode === "build") {
    run("claude", plan.claudeArgs, root);
    return `atree: started ${id} with claude --bg`;
  }
  if (env.TMUX) {
    run("tmux", tmuxArgs("current", id, root, plan.claudeArgs), root);
    return `atree: started ${id} in tmux window ${id} (session ${plan.sessionId})`;
  }
  const exists = spawnSync("tmux", ["has-session", "-t", `=${TMUX_SESSION}`], { cwd: root, stdio: "ignore" }).status === 0;
  run("tmux", tmuxArgs(exists ? "existing" : "new", id, root, plan.claudeArgs), root);
  return `atree: started ${id} in tmux window ${TMUX_SESSION}:${id} (session ${plan.sessionId}); attach with: tmux attach -t ${TMUX_SESSION}`;
}

function run(file: string, args: string[], cwd: string): void {
  const r = spawnSync(file, args, { cwd, stdio: "inherit" });
  if (r.error) throw new Error(`could not run ${file}: ${r.error.message}`);
  if (r.status !== 0) throw new Error(`${file} exited ${r.status ?? r.signal}`);
}
