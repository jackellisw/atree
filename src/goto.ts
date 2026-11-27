import { execFile, spawn } from "node:child_process";
import { accessSync, constants } from "node:fs";
import { basename, delimiter, join } from "node:path";
import { z } from "zod";
import type { GotoOutcome, NodeId, Thread } from "./schema.js";
import * as store from "./store.js";

/** What the gatherers read from tmux, `claude agents`, `ps` and Hyprland. `hypr` holds the pids that own a window, or null when Hyprland cannot be asked. */
export type Facts = {
  root: string;
  windows: TmuxWindow[];
  clients: TmuxClient[];
  agents: unknown[];
  processes: Proc[];
  hypr: number[] | null;
};
export type TmuxWindow = { target: string; session: string; name: string; path: string };
export type TmuxClient = { pid: number; tty: string; session: string; activity: number };
export type Proc = { pid: number; ppid: number; tty: string; args: string };

export type Piece = Pick<Thread, "id" | "title" | "session_id">;

/** Commands to run in order and what they achieve, or a command that needs a new terminal. */
export type Plan = { run: string[][]; outcome: Extract<GotoOutcome, { result: "focused" | "found" }> } | { attach: string[] };

export type Refusal = "unknown" | "head" | "no-session";

export class GotoRefused extends Error {
  override name = "GotoRefused";
  constructor(
    readonly reason: Refusal,
    message: string,
  ) {
    super(message);
  }
}

/** T3 Code has no link that opens one thread, so atree can bring up its window but not the thread (DECISIONS.md). */
const T3_CLASS = "com.t3tools.T3Code";

/** The process itself, then its parent, up to but not including init. */
function lineage(processes: Proc[], pid: number): Proc[] {
  const byPid = new Map(processes.map((p) => [p.pid, p]));
  const chain: Proc[] = [];
  for (let p = byPid.get(pid); p && p.pid > 1 && chain.length < 64; p = byPid.get(p.ppid)) chain.push(p);
  return chain;
}

/** Window names and `claude --bg -n` names are not unique across repos, so a match must live in this repo. */
const inRepo = (root: string, path: string) => path === root || path.startsWith(`${root}/`);

const appName = (p: Proc) => basename(p.args.split(/\s+/)[0] ?? "") || `process ${p.pid}`;

/** The nearest process in the chain that owns a Hyprland window, with the command that focuses it. */
function windowOf(chain: Proc[], hypr: number[] | null): { app: string; focus: string[] } | null {
  if (!hypr) return null;
  const owner = chain.find((p) => hypr.includes(p.pid));
  return owner ? { app: appName(owner), focus: ["hyprctl", "dispatch", "focuswindow", `pid:${owner.pid}`] } : null;
}

/** A discuss piece runs in a tmux window named after it (src/launch.ts). Reuse a tmux client the user already has. */
function viaTmux(piece: Piece, facts: Facts): Plan | null {
  const w = facts.windows.find((x) => x.name === piece.id && inRepo(facts.root, x.path));
  if (!w) return null;
  const client = [...facts.clients].sort((a, b) => Number(b.session === w.session) - Number(a.session === w.session) || b.activity - a.activity)[0];
  if (!client) return { attach: ["tmux", "attach", "-t", w.target] };
  const run = [["tmux", "select-window", "-t", w.target]];
  if (client.session !== w.session) run.push(["tmux", "switch-client", "-c", client.tty, "-t", `=${w.session}`]);
  const shown = `Showing ${piece.title} in tmux on ${client.tty}.`;
  const win = windowOf(lineage(facts.processes, client.pid), facts.hypr);
  if (!win) return { run, outcome: { result: "found", note: shown } };
  return { run: [...run, win.focus], outcome: { result: "focused", window: "terminal", note: `Focused ${win.app}. ${shown}` } };
}

const InteractiveAgent = z.object({ kind: z.literal("interactive"), pid: z.number().int(), sessionId: z.string() });

/** A session started outside atree, which atree knows by the session id its hooks recorded. */
function viaInteractive(piece: Piece, facts: Facts): Plan | null {
  if (piece.session_id === null) return null;
  const agent = facts.agents.map((a) => InteractiveAgent.safeParse(a)).find((a) => a.success && a.data.sessionId === piece.session_id);
  if (!agent?.success) return null;
  const chain = lineage(facts.processes, agent.data.pid);
  const tty = chain[0] && chain[0].tty !== "?" ? chain[0].tty : null;
  if (chain.slice(1).some((p) => /t3code/i.test(appName(p)))) {
    const open = `Open the ${piece.title} thread there.`;
    if (!facts.hypr) return { run: [], outcome: { result: "found", note: `It runs in T3 Code. ${open}` } };
    return { run: [["hyprctl", "dispatch", "focuswindow", `class:${T3_CLASS}`]], outcome: { result: "focused", window: "t3code", note: `Focused T3 Code. ${open}` } };
  }
  const where = tty ? `on ${tty}` : `as process ${agent.data.pid}`;
  const win = windowOf(chain, facts.hypr);
  if (win) return { run: [win.focus], outcome: { result: "focused", window: "terminal", note: `Focused ${win.app}. The session runs ${where}.` } };
  const under = chain.slice(1).map(appName);
  const note = `It runs ${where}${under.length > 0 ? ` under ${under.join(" ← ")}` : ""}. atree can't bring that window up.`;
  return { run: [], outcome: { result: "found", note } };
}

/**
 * A background entry of `claude agents --json --all`, as Claude Code 2.1.332 prints it. `id` is the job id that
 * `claude attach` matches exactly; a name is matched by parts, and a name that looks like hex is read as an id.
 */
const BackgroundAgent = z.object({
  kind: z.literal("background"),
  id: z.string().regex(/^[0-9a-f]+$/),
  name: z.string(),
  cwd: z.string(),
  state: z.string().optional(),
  startedAt: z.number(),
});
type BackgroundAgent = z.infer<typeof BackgroundAgent>;

const LIVE_STATES = new Set(["working", "blocked"]);
const isLive = (a: BackgroundAgent) => (a.state !== undefined && LIVE_STATES.has(a.state) ? 1 : 0);

/** A build piece runs as `claude --bg -n <id>` and has no window. A relaunched piece has several; prefer a live one, then the newest. */
function viaBackground(piece: Piece, facts: Facts): Plan | null {
  const mine = facts.agents.flatMap((a) => {
    const parsed = BackgroundAgent.safeParse(a);
    return parsed.success && parsed.data.name === piece.id && inRepo(facts.root, parsed.data.cwd) ? [parsed.data] : [];
  });
  const best = mine.sort((a, b) => isLive(b) - isLive(a) || b.startedAt - a.startedAt)[0];
  return best ? { attach: ["claude", "attach", best.id] } : null;
}

/** Where a piece's live session is and how to bring it up: its tmux window, then a session it was adopted from, then `--bg`. */
export function planGoto(piece: Piece, facts: Facts): Plan | null {
  return viaTmux(piece, facts) ?? viaInteractive(piece, facts) ?? viaBackground(piece, facts);
}

function onPath(file: string, path: string | undefined): boolean {
  return (path ?? "").split(delimiter).some((dir) => {
    if (dir === "") return false;
    try {
      accessSync(join(dir, file), constants.X_OK);
      return true;
    } catch {
      return false;
    }
  });
}

/** The command prefix that runs a command in a new terminal window, or null when there is none to use. */
export function terminalFor(env: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform): string[] | null {
  const custom = env.ATREE_TERMINAL?.trim();
  if (custom) return custom.split(/\s+/);
  if (platform === "linux" && onPath("xdg-terminal-exec", env.PATH)) return ["xdg-terminal-exec"];
  return null;
}

export function shellCommand(argv: string[]): string {
  return argv.map((a) => (/^[\w@%+=:,./-]+$/.test(a) ? a : `'${a.replaceAll("'", "'\\''")}'`)).join(" ");
}

type Ran = { ok: true; stdout: string } | { ok: false; missing: boolean; message: string };

function capture(argv: string[], env: NodeJS.ProcessEnv, cwd: string): Promise<Ran> {
  return new Promise((resolve) => {
    execFile(argv[0]!, argv.slice(1), { env, cwd, timeout: 10_000, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (!err) return resolve({ ok: true, stdout });
      const missing = (err as NodeJS.ErrnoException).code === "ENOENT";
      resolve({ ok: false, missing, message: stderr.trim() || err.message });
    });
  });
}

/** Lines of tab-separated fields; a tool that is missing or fails (tmux with no server) gives none. */
async function rows(argv: string[], env: NodeJS.ProcessEnv, cwd: string, fields: number): Promise<string[][]> {
  const r = await capture(argv, env, cwd);
  if (!r.ok) return [];
  return r.stdout
    .split("\n")
    .map((l) => l.split("\t"))
    .filter((f) => f.length === fields);
}

/** `=` makes tmux match the session name exactly. tmux never allows `:` or `.` in a session name. */
async function tmuxWindows(env: NodeJS.ProcessEnv, cwd: string): Promise<TmuxWindow[]> {
  const found = await rows(["tmux", "list-windows", "-a", "-F", "=#{session_name}:#{window_index}\t#{session_name}\t#{window_name}\t#{pane_start_path}"], env, cwd, 4);
  return found.map(([target, session, name, path]) => ({ target: target!, session: session!, name: name!, path: path! }));
}

async function tmuxClients(env: NodeJS.ProcessEnv, cwd: string): Promise<TmuxClient[]> {
  const found = await rows(["tmux", "list-clients", "-F", "#{client_pid}\t#{client_tty}\t#{session_name}\t#{client_activity}"], env, cwd, 4);
  return found.map(([pid, tty, session, activity]) => ({ pid: Number(pid), tty: tty!, session: session!, activity: Number(activity) }));
}

/** A claude that is missing, fails or prints something else just has no sessions to offer; tmux may still have the window. */
async function claudeAgents(env: NodeJS.ProcessEnv, cwd: string): Promise<unknown[]> {
  const r = await capture(["claude", "agents", "--json", "--all"], env, cwd);
  if (!r.ok) return [];
  try {
    const list: unknown = JSON.parse(r.stdout);
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}

/** Every process, so the plan can walk from a session or tmux client up to the window that hosts it. */
async function processes(env: NodeJS.ProcessEnv, cwd: string): Promise<Proc[]> {
  const r = await capture(["ps", "-e", "-o", "pid=", "-o", "ppid=", "-o", "tty=", "-o", "args="], env, cwd);
  if (!r.ok) return [];
  return r.stdout.split("\n").flatMap((line) => {
    const m = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/.exec(line);
    return m ? [{ pid: Number(m[1]), ppid: Number(m[2]), tty: m[3]!, args: m[4]! }] : [];
  });
}

const HyprWindows = z.array(z.object({ pid: z.number().int() }));

/** Hyprland is asked only when it is the running compositor: hyprctl on PATH and HYPRLAND_INSTANCE_SIGNATURE set. */
async function hyprWindows(env: NodeJS.ProcessEnv, cwd: string): Promise<number[] | null> {
  if (!env.HYPRLAND_INSTANCE_SIGNATURE || !onPath("hyprctl", env.PATH)) return null;
  const r = await capture(["hyprctl", "clients", "-j"], env, cwd);
  if (!r.ok) return null;
  try {
    return HyprWindows.parse(JSON.parse(r.stdout)).map((w) => w.pid);
  } catch {
    return null;
  }
}

async function gather(env: NodeJS.ProcessEnv, root: string): Promise<Facts> {
  const cwd = root;
  const [windows, clients, agents, procs, hypr] = await Promise.all([
    tmuxWindows(env, cwd),
    tmuxClients(env, cwd),
    claudeAgents(env, cwd),
    processes(env, cwd),
    hyprWindows(env, cwd),
  ]);
  return { root, windows, clients, agents, processes: procs, hypr };
}

/** Finds how to reach a thread's live session. */
export async function findSession(root: string, id: NodeId, env: NodeJS.ProcessEnv): Promise<Plan> {
  const node = store.load(root).nodes.find((n) => n.id === id);
  if (!node) throw new GotoRefused("unknown", `unknown id "${id}"`);
  if (node.kind === "head") throw new GotoRefused("head", `"${id}" is a head; a head has no session`);
  const plan = planGoto(node, await gather(env, root));
  if (!plan) throw new GotoRefused("no-session", `No live session for ${id}`);
  return plan;
}

/** A terminal that exits non-zero this soon could not open; one still running, or exiting 0, opened its window. */
const TERMINAL_GRACE_MS = 500;

/** `tmux attach` refuses to run with TMUX set, and the server may have inherited it, or Claude Code's session variables. */
/** What marks a process as inside tmux or a Claude Code session. Other CLAUDE_CODE_* variables carry provider and login settings and must pass. */
const NESTING = new Set(["TMUX", "TMUX_PANE", "CLAUDECODE", "CLAUDE_CODE_ENTRYPOINT"]);

export function terminalEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(
    Object.entries(env).filter(([k]) => !NESTING.has(k)),
  );
}

function openTerminal(argv: string[], env: NodeJS.ProcessEnv, cwd: string): Promise<boolean> {
  return new Promise((resolve) => {
    const child = spawn(argv[0]!, argv.slice(1), { cwd, env: terminalEnv(env), detached: true, stdio: "ignore" });
    const timer = setTimeout(() => {
      child.unref();
      resolve(true);
    }, TERMINAL_GRACE_MS);
    child.once("error", () => {
      clearTimeout(timer);
      resolve(false);
    });
    child.once("exit", (code) => {
      clearTimeout(timer);
      resolve(code === 0);
    });
  });
}

/** Takes the user to a thread's live session: an existing window where there is one, else a new terminal. */
export async function goto(root: string, id: NodeId, env: NodeJS.ProcessEnv): Promise<GotoOutcome> {
  const plan = await findSession(root, id, env);
  if ("run" in plan) {
    for (const argv of plan.run) {
      const r = await capture(argv, env, root);
      if (!r.ok) throw new Error(`${shellCommand(argv)} failed: ${r.message}`);
    }
    return plan.outcome;
  }
  const command = shellCommand(plan.attach);
  const terminal = terminalFor(env);
  if (terminal && (await openTerminal([...terminal, ...plan.attach], env, root))) return { result: "opened", command };
  return { result: "copy", command };
}

/** What `--print` shows: the commands that bring the session up, one per line. */
export function planCommands(plan: Plan): string[] {
  return "run" in plan ? plan.run.map(shellCommand) : [shellCommand(plan.attach)];
}
