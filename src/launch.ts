import { execFile, spawn } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { worktreePath } from "./hooks.js";
import { cleanEnv, createSession, deleteSession, prompt } from "./opencode.js";
import { type Graph, GraphError, type NodeId, SessionId, type Thread, blockers, isReady, replaceNode, upstream } from "./schema.js";
import * as store from "./store.js";

/** What `start` needs to start a claimed piece. `told`: the done pieces the prompt reports. */
export type Launch = { id: NodeId; mode: "discuss" | "build"; prompt: string; told: NodeId[] };

const TMUX_SESSION = "atree";

/** The branch a piece's worktree is on. */
export const branchFor = (id: NodeId) => `atree/${id}`;

export function planLaunch(graph: Graph, id: NodeId, brief: string | null, readSummary: (id: NodeId) => string | null, now: string): { graph: Graph; launch: Launch } {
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
  return {
    graph: replaceNode(graph, { ...n, status: "building", session_id: null, updated_at: now }),
    launch: { id, mode: n.mode, prompt: launchPrompt(graph.feature, n, brief, decided), told: before.map((t) => t.id) },
  };
}

/** planLaunch with the brief and summaries from .atree/. Call it inside store.update. */
export function claim(root: string, graph: Graph, id: NodeId): { graph: Graph; launch: Launch } {
  return planLaunch(graph, id, store.readBrief(root, id), (t) => store.readSummary(root, t), new Date().toISOString());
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
      `- You run in this piece's own git worktree, on the branch ${branchFor(n.id)}. Keep to the files and modules the brief names. Other pieces run in parallel and own the rest.`,
      "- Use this one branch and one PR for this piece, straight to main.",
      `- If this piece is too big for one session, split it into child pieces, each owning files of its own inside this piece's files. For each child run \`atree add <child-id> --parent ${n.id} --mode discuss|build --title "<title>" --brief "<what it does and the files it owns>"\`. Run \`atree depends <child-id> <other-child-id>\` where one child needs another's result, then \`atree launch <child-id>\` for each child that \`atree status\` marks ready. Keep this session going: this piece waits on its children, and each child's summary reaches you here as a message after it finishes.`,
      `- When the piece is finished, run \`atree done ${n.id} --summary "<what you decided or built, and what the next pieces must know, in a few lines>"\`.`,
    ].join("\n"),
  ].join("\n\n");
}

/** Claims a ready thread, then starts its session. A start that fails returns the thread to queued, and to the queue if it was in it. */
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

/**
 * Starts the session for a piece that `claim` has marked building: its worktree, then an OpenCode session there with
 * the piece's prompt. The session runs in the OpenCode service, so a build piece needs nothing else. A discuss piece
 * also gets a tmux window on its session, because it needs the user. Once the prompt is in, the piece has started,
 * even if that window cannot open.
 */
export async function start(root: string, plan: Launch, env: NodeJS.ProcessEnv, note = ""): Promise<string> {
  const { id } = plan;
  // Every piece upstream of a ready thread finished before its session starts, so later reports bring only what finishes later.
  store.writeTold(root, id, plan.told);
  const dir = await ensureWorktree(root, id, env);
  const model = env.ATREE_MODEL?.trim() || undefined;
  const sessionId = SessionId.parse(await createSession({ directory: dir, title: id, metadata: { atree: { id } }, model }, env));
  try {
    await prompt(sessionId, plan.prompt, "steer", dir, env);
  } catch (err) {
    await deleteSession(sessionId, dir, env).catch(() => {});
    throw err;
  }
  const at = new Date().toISOString();
  let thread: Thread | null = null;
  store.update(root, (g) => {
    const n = g.nodes.find((x) => x.id === id);
    if (n?.kind !== "thread" || n.status === "done" || n.session_id !== null) return g;
    thread = n;
    return replaceNode(g, { ...n, session_id: sessionId, updated_at: at });
  });
  const started = thread as Thread | null;
  if (started !== null) {
    // claim turned the piece building before its session existed; it counts from here, once the session has its prompt.
    store.logStatus(root, started, "queued", "building", at);
    store.appendLog(root, { at, kind: "started", id, text: `Started ${started.title}${note}`, data: { session_id: sessionId, mode: plan.mode } });
  }
  if (plan.mode === "build") return `atree: started ${id}${note} in the background (session ${sessionId}); see it with atree goto ${id}`;
  const where = await openWindow(id, dir, sessionId, env);
  return `atree: started ${id}${note} (session ${sessionId}); ${where}`;
}

/** Opens the discuss piece's tmux window. Never throws: the session already runs, so a missing window is only a note. */
async function openWindow(id: NodeId, dir: string, sessionId: SessionId, env: NodeJS.ProcessEnv): Promise<string> {
  const attach = ["opencode", "-s", sessionId, dir];
  const window = (where: "current" | "existing" | "new") => {
    const run = ["-n", id, "-c", dir, "--", ...attach];
    if (where === "current") return ["new-window", "-d", ...run];
    if (where === "existing") return ["new-window", "-d", "-t", `=${TMUX_SESSION}:`, ...run];
    return ["new-session", "-d", "-s", TMUX_SESSION, ...run];
  };
  // tmux finds the user's server and session through $TMUX, and sets its own for the window it opens.
  if (env.TMUX && (await run("tmux", window("current"), dir, { ...cleanEnv(env), TMUX: env.TMUX, TMUX_PANE: env.TMUX_PANE }).then(() => true, () => false))) {
    return `it is in tmux window ${id}`;
  }
  // A server started from tmux keeps its $TMUX after that tmux has gone; the atree session below still works.
  const plain = cleanEnv(env);
  try {
    const exists = await run("tmux", ["has-session", "-t", `=${TMUX_SESSION}`], dir, plain, "ignore").then(() => true, () => false);
    await run("tmux", window(exists ? "existing" : "new"), dir, plain);
    return `it is in tmux window ${TMUX_SESSION}:${id}; attach with: tmux attach -t ${TMUX_SESSION}`;
  } catch (err) {
    return `tmux could not open a window for it (${err instanceof Error ? err.message : String(err)}); open it with: ${attach.join(" ")}`;
  }
}

/**
 * The piece's git worktree at .atree/worktrees/<id>, on branch atree/<id> from the main checkout's HEAD. A relaunched
 * piece reuses its worktree, or its branch when the worktree was removed. Keeps .atree/worktrees/ out of git status.
 */
export async function ensureWorktree(root: string, id: NodeId, env: NodeJS.ProcessEnv): Promise<string> {
  const dir = worktreePath(root, id);
  await excludeWorktrees(root, env);
  if (existsSync(join(dir, ".git"))) return dir;
  mkdirSync(dirname(dir), { recursive: true });
  // A repo with no commits has no HEAD to branch from, and git's own message, "invalid reference: HEAD", does not say so.
  if (!(await git(root, env, "rev-parse", "--verify", "--quiet", "HEAD^{commit}").then(() => true, () => false))) {
    throw new Error("the repo has no commits yet, so the piece's worktree has nothing to branch from; make a first commit, then start it");
  }
  const branch = branchFor(id);
  const hasBranch = await git(root, env, "rev-parse", "--verify", "--quiet", `refs/heads/${branch}`).then(() => true, () => false);
  await git(root, env, "worktree", "add", ...(hasBranch ? [dir, branch] : ["-b", branch, dir, "HEAD"]));
  return dir;
}

const EXCLUDE = "/.atree/worktrees/";

async function excludeWorktrees(root: string, env: NodeJS.ProcessEnv): Promise<void> {
  const raw = (await git(root, env, "rev-parse", "--git-path", "info/exclude")).trim();
  const file = isAbsolute(raw) ? raw : join(root, raw);
  const text = existsSync(file) ? readFileSync(file, "utf8") : "";
  if (text.split("\n").some((l) => l.trim() === EXCLUDE)) return;
  mkdirSync(dirname(file), { recursive: true });
  appendFileSync(file, `${text === "" || text.endsWith("\n") ? "" : "\n"}${EXCLUDE}\n`);
}

function git(cwd: string, env: NodeJS.ProcessEnv, ...args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile("git", args, { cwd, env: cleanEnv(env), encoding: "utf8" }, (err, stdout, stderr) => {
      if (err) return reject(new Error(`git ${args[0]} failed: ${(stderr || err.message).trim().split("\n").at(-1)}`));
      resolve(stdout);
    });
  });
}

/**
 * Returns claimed pieces whose session did not start to queued; with `requeue`, also to the back of the build queue,
 * so one piece that keeps failing does not hold up the rest. A piece that already has a session did start, so it is
 * left alone. Returns the graph and the ids it released.
 */
export function release(root: string, plans: Launch[], requeue: boolean): { graph: Graph; released: NodeId[] } {
  const now = new Date().toISOString();
  const released: NodeId[] = [];
  const graph = store.update(root, (g) => {
    let next = g;
    for (const plan of plans) {
      const n = next.nodes.find((x) => x.id === plan.id);
      if (n?.kind !== "thread" || n.status !== "building" || n.session_id !== null) continue;
      next = replaceNode(next, { ...n, status: "queued", session_id: null, updated_at: now });
      released.push(n.id);
    }
    if (!requeue || released.length === 0) return next;
    return { ...next, build_queue: [...(next.build_queue ?? []).filter((id) => !released.includes(id)), ...released] };
  });
  return { graph, released };
}

const RUN_TIMEOUT_MS = 60_000;

/** Runs tmux. A failure carries its last stderr line. Settles on exit, not when stderr closes, in case a child keeps it open. */
function run(file: string, args: string[], cwd: string, env: NodeJS.ProcessEnv, stderr: "pass" | "ignore" = "pass"): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, { cwd, env, stdio: ["ignore", "ignore", stderr === "pass" ? "pipe" : "ignore"] });
    let said = "";
    child.stderr?.on("data", (chunk: Buffer) => {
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
