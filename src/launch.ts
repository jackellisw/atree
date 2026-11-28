import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { terminalEnv } from "./goto.js";
import { type Graph, GraphError, type NodeId, SessionId, type Thread, blockers, isReady, replaceNode, upstream } from "./schema.js";
import * as store from "./store.js";

/** Discuss sessions get a session id we choose; `--bg` picks its own. `told`: the done pieces the prompt reports. */
export type Launch = { id: NodeId; claudeArgs: string[]; told: NodeId[] } & (
  | { mode: "discuss"; sessionId: SessionId }
  | { mode: "build" }
);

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
  const before = upstream(graph, id);
  const decided = before.flatMap((t) => {
    const summary = readSummary(t.id);
    return summary === null ? [] : [`${t.id} (${t.title}):\n${summary}`];
  });
  const prompt = launchPrompt(graph.feature, n, brief, decided);
  const named = ["-w", id, "-n", id];
  const told = before.map((t) => t.id);
  if (n.mode === "build") {
    return {
      graph: replaceNode(graph, { ...n, status: "building", updated_at: now }),
      launch: { mode: "build", id, told, claudeArgs: ["--bg", ...named, prompt] },
    };
  }
  return {
    graph: replaceNode(graph, { ...n, status: "building", session_id: sessionId, updated_at: now }),
    launch: { mode: "discuss", id, told, sessionId, claudeArgs: [...named, "--session-id", sessionId, prompt] },
  };
}

/** planLaunch with the brief and summaries from .atree/ and a new session id. Call it inside store.update. */
export function claim(root: string, graph: Graph, id: NodeId): { graph: Graph; launch: Launch } {
  const sessionId = SessionId.parse(randomUUID());
  return planLaunch(graph, id, store.readBrief(root, id), (t) => store.readSummary(root, t), sessionId, new Date().toISOString());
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

/** Claims a ready thread, then starts its session. A spawn that fails returns the thread to queued, and to the queue if it was in it. */
export async function launch(root: string, id: NodeId, env: NodeJS.ProcessEnv): Promise<string> {
  let plan!: Launch;
  let wasQueued = false;
  store.update(root, (g) => {
    wasQueued = (g.build_queue ?? []).includes(id);
    const next = claim(root, g, id);
    plan = next.launch;
    return next.graph;
  });
  try {
    return await start(root, plan, env);
  } catch (err) {
    release(root, [plan], wasQueued);
    throw err;
  }
}

/** Starts the session for a piece that `claim` has marked building. */
export async function start(root: string, plan: Launch, env: NodeJS.ProcessEnv, note = ""): Promise<string> {
  const { id } = plan;
  // Every piece upstream of a ready thread finished before its session starts, so context reports only what finishes later.
  store.writeTold(root, id, plan.told);
  if (plan.mode === "build") {
    await run("claude", plan.claudeArgs, root, terminalEnv(env));
    return `atree: started ${id}${note} with claude --bg`;
  }
  if (env.TMUX) {
    // tmux finds the user's server and session through $TMUX, and sets its own for the window it opens.
    const ok = await run("tmux", tmuxArgs("current", id, root, plan.claudeArgs), root, { ...terminalEnv(env), TMUX: env.TMUX, TMUX_PANE: env.TMUX_PANE }).then(
      () => true,
      // A server started from tmux keeps its $TMUX after that tmux has gone; the atree session below still works.
      () => false,
    );
    if (ok) return `atree: started ${id}${note} in tmux window ${id} (session ${plan.sessionId})`;
  }
  const tmuxEnv = terminalEnv(env);
  const exists = await run("tmux", ["has-session", "-t", `=${TMUX_SESSION}`], root, tmuxEnv, "ignore").then(
    () => true,
    () => false,
  );
  await run("tmux", tmuxArgs(exists ? "existing" : "new", id, root, plan.claudeArgs), root, tmuxEnv);
  return `atree: started ${id}${note} in tmux window ${TMUX_SESSION}:${id} (session ${plan.sessionId}); attach with: tmux attach -t ${TMUX_SESSION}`;
}

/**
 * Returns claimed pieces whose session did not start to queued; with `requeue`, also to the back of the build queue,
 * so one piece that keeps failing does not hold up the rest. A piece a hook has already given a session did start,
 * whatever the spawn reported, so it is left alone. Returns the graph and the ids it released.
 */
export function release(root: string, plans: Launch[], requeue: boolean): { graph: Graph; released: NodeId[] } {
  const now = new Date().toISOString();
  const released: NodeId[] = [];
  const graph = store.update(root, (g) => {
    let next = g;
    for (const plan of plans) {
      const n = next.nodes.find((x) => x.id === plan.id);
      if (n?.kind !== "thread" || n.status !== "building") continue;
      const untouched = plan.mode === "discuss" ? n.session_id === plan.sessionId : n.session_id === null;
      if (!untouched) continue;
      next = replaceNode(next, { ...n, status: "queued", session_id: null, updated_at: now });
      released.push(n.id);
    }
    if (!requeue || released.length === 0) return next;
    return { ...next, build_queue: [...(next.build_queue ?? []).filter((id) => !released.includes(id)), ...released] };
  });
  return { graph, released };
}

const RUN_TIMEOUT_MS = 60_000;

/**
 * The viewer starts pieces from a server with no terminal, so a failure carries the program's last stderr line, such
 * as claude's "Workspace not trusted". Settles on exit, not when stderr closes, in case a child it forks keeps it open.
 */
function run(file: string, args: string[], cwd: string, env: NodeJS.ProcessEnv, stderr: "pass" | "ignore" = "pass"): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, { cwd, env, stdio: ["inherit", "inherit", stderr === "pass" ? "pipe" : "ignore"] });
    let said = "";
    child.stderr?.on("data", (chunk: Buffer) => {
      process.stderr.write(chunk);
      said = (said + chunk.toString()).slice(-4096);
    });
    const timer = setTimeout(() => child.kill(), RUN_TIMEOUT_MS);
    child.once("error", (err) => {
      clearTimeout(timer);
      reject(new Error(`could not run ${file}: ${err.message}`));
    });
    child.once("exit", (code, signal) => {
      clearTimeout(timer);
      child.stderr?.destroy();
      if (code === 0) return resolve();
      const why = said.trim().split("\n").at(-1);
      const how = signal === "SIGTERM" ? `did not finish within ${RUN_TIMEOUT_MS / 1000}s` : `exited ${code ?? signal}`;
      reject(new Error(`${file} ${how}${why ? `: ${why}` : ""}`));
    });
  });
}
