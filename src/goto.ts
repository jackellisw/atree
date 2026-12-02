import { execFile, spawn } from "node:child_process";
import { accessSync, constants, existsSync } from "node:fs";
import { basename, delimiter, join } from "node:path";
import { z } from "zod";
import { worktreePath } from "./hooks.js";
import { api, cleanEnv } from "./opencode.js";
import type { GotoOutcome, NodeId, OpenIn, SessionId, Thread } from "./schema.js";
import * as store from "./store.js";
import { findSubagent } from "./subagents.js";

/** What the gatherers read from tmux, `ps` and Hyprland. `hypr` holds the pids that own a window, or null when Hyprland cannot be asked. */
export type Facts = {
  root: string;
  windows: TmuxWindow[];
  clients: TmuxClient[];
  processes: Proc[];
  hypr: number[] | null;
};
export type TmuxWindow = { target: string; session: string; name: string; path: string };
export type TmuxClient = { pid: number; tty: string; session: string; activity: number };
export type Proc = { pid: number; ppid: number; tty: string; args: string };

/** `dir` is where a new terminal opens the session: the piece's worktree when it has one. */
export type Piece = Pick<Thread, "id" | "title" | "session_id"> & { dir: string };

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

/** The process itself, then its parent, up to but not including init. */
function lineage(processes: Proc[], pid: number): Proc[] {
  const byPid = new Map(processes.map((p) => [p.pid, p]));
  const chain: Proc[] = [];
  for (let p = byPid.get(pid); p && p.pid > 1 && chain.length < 64; p = byPid.get(p.ppid)) chain.push(p);
  return chain;
}

/** Window names are not unique across repos, so a match must live in this repo. */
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

/** Whether a command line is an OpenCode client opened on this session, as `opencode -s <id>` or `--session <id>`. */
export function opensSession(args: string, sessionId: string): boolean {
  const words = args.split(/\s+/);
  if (!words.some((w) => /(^|\/)opencode(\.exe)?$/.test(w))) return false;
  return words.some((w, i) => w === `--session=${sessionId}` || ((w === "-s" || w === "--session") && words[i + 1] === sessionId));
}

/** An OpenCode window the user already has open on this session, outside tmux: focus it when Hyprland can. */
function viaOpenClient(piece: Piece, facts: Facts): Plan | null {
  if (piece.session_id === null) return null;
  const sid = piece.session_id;
  const client = facts.processes.find((p) => opensSession(p.args, sid));
  if (!client) return null;
  const chain = lineage(facts.processes, client.pid);
  const where = client.tty !== "?" ? `on ${client.tty}` : `as process ${client.pid}`;
  const win = windowOf(chain, facts.hypr);
  if (win) return { run: [win.focus], outcome: { result: "focused", window: "terminal", note: `Focused ${win.app}. The session is open ${where}.` } };
  return null;
}

/**
 * Where a piece's live session is and how to bring it up: its tmux window, an OpenCode window already open on it,
 * else a new terminal with `opencode -s`. Any OpenCode client can open any session the service runs, so every piece
 * with a session can be brought up.
 */
export function planGoto(piece: Piece, facts: Facts): Plan | null {
  const found = viaTmux(piece, facts) ?? viaOpenClient(piece, facts);
  if (found) return found;
  return piece.session_id === null ? null : { attach: ["opencode", "-s", piece.session_id, piece.dir] };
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
  const [windows, clients, procs, hypr] = await Promise.all([tmuxWindows(env, cwd), tmuxClients(env, cwd), processes(env, cwd), hyprWindows(env, cwd)]);
  return { root, windows, clients, processes: procs, hypr };
}

/**
 * The session to bring up: the thread's own, or with `subagent`, one its session started, as
 * .atree/subagents/<id>.json records it. A request can only name a session the piece recorded.
 */
function target(root: string, id: NodeId, subagent?: SessionId): { piece: Piece; subagent: boolean } {
  const node = store.load(root).nodes.find((n) => n.id === id);
  if (!node) throw new GotoRefused("unknown", `unknown id "${id}"`);
  if (node.kind === "head") throw new GotoRefused("head", `"${id}" is a head; a head has no session`);
  const wt = worktreePath(root, id);
  const dir = existsSync(wt) ? wt : root;
  if (subagent === undefined) return { piece: { ...node, dir }, subagent: false };
  const found = findSubagent(root, id, subagent);
  if (!found) throw new GotoRefused("no-session", `${id} recorded no subagent ${subagent}`);
  return { piece: { id, title: found.title || "the subagent", session_id: found.session_id, dir }, subagent: true };
}

/** Finds how to reach a thread's live session, or with `subagent`, one of its subagents' sessions. */
export async function findSession(root: string, id: NodeId, env: NodeJS.ProcessEnv, subagent?: SessionId): Promise<Plan> {
  const { piece, subagent: isSubagent } = target(root, id, subagent);
  const facts = await gather(env, root);
  // The tmux window named after the piece holds its own session, not a subagent's.
  const plan = isSubagent ? (viaOpenClient(piece, facts) ?? { attach: ["opencode", "-s", piece.session_id!, piece.dir] }) : planGoto(piece, facts);
  if (!plan) throw new GotoRefused("no-session", `No session for ${id} yet`);
  return plan;
}

/** A terminal that exits non-zero this soon could not open; one still running, or exiting 0, opened its window. */
const TERMINAL_GRACE_MS = 500;

function openTerminal(argv: string[], env: NodeJS.ProcessEnv, cwd: string): Promise<boolean> {
  return new Promise((resolve) => {
    const child = spawn(argv[0]!, argv.slice(1), { cwd, env: cleanEnv(env), detached: true, stdio: "ignore" });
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

/** The Hyprland window class of OpenCode Desktop. */
const DESKTOP_CLASS = "ai.opencode.desktop";

/** Whether OpenCode Desktop is running: its Electron main process runs `opencode-desktop/ai.opencode` with no `--type`. */
export function desktopRunning(processes: Proc[]): boolean {
  return processes.some((p) => /(^|\/)opencode-desktop(\/ai\.opencode)?(\s|$)/.test(p.args) && !/\s--type=/.test(p.args));
}

/**
 * Opens the piece's session as a tab in OpenCode Desktop, through the atree plugin's RPC, which its Desktop part
 * listens for. Starts Desktop when it is not running; it opens the tab once it loads. Brings it to the front under
 * Hyprland, where a window cannot raise itself.
 */
async function gotoDesktop(root: string, id: NodeId, env: NodeJS.ProcessEnv, subagent?: SessionId): Promise<GotoOutcome> {
  const { piece: node } = target(root, id, subagent);
  if (node.session_id === null) throw new GotoRefused("no-session", `No session for ${id} yet`);
  await api("post", "/api/rpc/atree/open", { input: { sessionID: node.session_id } }, root, env);
  const [procs, hypr] = await Promise.all([processes(env, root), hyprWindows(env, root)]);
  if (!desktopRunning(procs)) {
    if (!onPath("opencode-desktop", env.PATH)) throw new Error("OpenCode Desktop is not installed: there is no opencode-desktop on PATH");
    if (!(await openTerminal(["opencode-desktop"], env, root))) throw new Error("opencode-desktop did not start");
    return { result: "focused", window: "desktop", note: `Starting OpenCode Desktop on ${node.title}. It opens the session once it loads.` };
  }
  if (hypr !== null) await capture(["hyprctl", "dispatch", "focuswindow", `class:${DESKTOP_CLASS}`], env, root);
  return { result: "focused", window: "desktop", note: `Opened ${node.title} in OpenCode Desktop.` };
}

/**
 * Takes the user to a thread's session. In a terminal: an existing window where there is one, else a new terminal
 * running the OpenCode TUI. In Desktop: a tab in OpenCode Desktop. With `subagent`, the same for one of the
 * subagents the thread's session started.
 */
export async function goto(root: string, id: NodeId, env: NodeJS.ProcessEnv, where: OpenIn = "terminal", subagent?: SessionId): Promise<GotoOutcome> {
  if (where === "desktop") return gotoDesktop(root, id, env, subagent);
  const plan = await findSession(root, id, env, subagent);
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
