import { type ChildProcess, execFileSync, spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";

export const CLI = fileURLToPath(new URL("../dist/cli.js", import.meta.url));

export const ENV = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };

export type Result = { code: number | null; stdout: string; stderr: string };

export function tempDir(): string {
  return realpathSync(mkdtempSync(join(tmpdir(), "atree-")));
}

export function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], {
    cwd,
    env: ENV,
    encoding: "utf8",
  });
}

export function tempRepo(): string {
  const root = tempDir();
  git(root, "init", "-q", "-b", "main");
  git(root, "commit", "-q", "--allow-empty", "--no-verify", "-m", "init");
  return root;
}

/** Starts the CLI without waiting for it, for a command that keeps running. The caller must kill `child`. */
export function startCli(cwd: string, args: string[], input?: string, env: Record<string, string> = {}): { child: ChildProcess; result: Promise<Result> } {
  const child = spawn(process.execPath, [CLI, ...args], { cwd, env: { ...ENV, ...env } });
  const result = new Promise<Result>((resolve, reject) => {
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d: Buffer) => (stdout += d.toString()));
    child.stderr.on("data", (d: Buffer) => (stderr += d.toString()));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
  child.stdin.end(input ?? "");
  return { child, result };
}

export function cli(cwd: string, args: string[], input?: string, env: Record<string, string> = {}): Promise<Result> {
  return startCli(cwd, args, input, env).result;
}

export async function ok(cwd: string, args: string[], input?: string): Promise<Result> {
  const r = await cli(cwd, args, input);
  if (r.code !== 0) throw new Error(`atree ${args.join(" ")} exited ${r.code}: ${r.stderr}`);
  return r;
}

export function graphPath(root: string): string {
  return join(root, ".atree", "graph.json");
}

export function graphText(root: string): string {
  return readFileSync(graphPath(root), "utf8");
}

export type RawNode = {
  id: string;
  kind: string;
  status?: string;
  session_id?: string | null;
  depends_on: string[];
  parent: string | null;
  [k: string]: unknown;
};

export function readGraph(root: string): { version: number; feature: string; nodes: RawNode[]; build_queue?: string[]; max_builds?: number } {
  return JSON.parse(graphText(root));
}

export function node(root: string, id: string): RawNode {
  const n = readGraph(root).nodes.find((x) => x.id === id);
  if (!n) throw new Error(`no node ${id} in graph`);
  return n;
}

export function payload(event: string, sessionId: string, cwd: string, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({ session_id: sessionId, cwd, hook_event_name: event, ...extra });
}

export function worktreeDir(root: string, id: string): string {
  return join(root, ".claude", "worktrees", id);
}

export type HooksFile = { hooks: Record<string, { matcher?: string; hooks: { type: string; command: string; async?: boolean; asyncRewake?: boolean; timeout?: number }[] }[]> };
/** `async`: the hook runs in the background, as `async` and `asyncRewake` hooks do. `rewake`: it may run until it wakes the session. */
export type HookCommand = { command: string; async: boolean; rewake: boolean };

export const pluginHooks: HooksFile = JSON.parse(
  readFileSync(fileURLToPath(new URL("../plugin/hooks/hooks.json", import.meta.url)), "utf8"),
);

/** Every command hooks.json runs for a payload. A matcher tests notification_type on Notification and tool_name on tool events. */
export function hookCommands(
  file: HooksFile,
  raw: { hook_event_name: string; notification_type?: string; tool_name?: string },
): HookCommand[] {
  const target = raw.notification_type ?? raw.tool_name ?? "";
  return (file.hooks[raw.hook_event_name] ?? [])
    .filter((e) => e.matcher === undefined || new RegExp(`^(${e.matcher})$`).test(target))
    .flatMap((e) => e.hooks.map((h) => ({ command: h.command, async: h.async === true || h.asyncRewake === true, rewake: h.asyncRewake === true })));
}

const PLUGIN_CLI = 'node "${CLAUDE_PLUGIN_ROOT}/bin/atree" ';

/** The hooks a replay runs to its end: a rewake hook waits for pieces to finish, so a replay that ran it could hang. */
export function replayable(commands: HookCommand[]): HookCommand[] {
  return commands.filter((c) => !c.rewake);
}

/** The CLI arguments of each plugin hook command a replay runs, so tests can run them through the built CLI. */
export function hookArgs(raw: { hook_event_name: string; notification_type?: string; tool_name?: string }): string[][] {
  return replayable(hookCommands(pluginHooks, raw)).map(({ command }) => {
    if (!command.startsWith(PLUGIN_CLI)) throw new Error(`hooks.json command does not run the plugin's CLI: ${command}`);
    return command.slice(PLUGIN_CLI.length).split(" ");
  });
}

export function hookMarkArgs(raw: { hook_event_name: string; notification_type?: string }): string[] | null {
  return hookArgs(raw).find((args) => args[0] === "mark") ?? null;
}

export function activityPath(root: string, id: string): string {
  return join(root, ".atree", "activity", `${id}.json`);
}

export function readActivity(root: string, id: string): { session_id: string; at: string; kind: string; text: string; transcript?: string } | null {
  return existsSync(activityPath(root, id)) ? JSON.parse(readFileSync(activityPath(root, id), "utf8")) : null;
}

export function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address() as { port: number };
      srv.close(() => resolve(port));
    });
  });
}

export type Health = { ok: true; root: string; pid: number };

export async function health(port: number): Promise<Health | null> {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(1000) });
    return (await res.json()) as Health;
  } catch {
    return null;
  }
}

export async function waitForHealth(port: number, timeoutMs = 10_000): Promise<Health> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const h = await health(port);
    if (h) return h;
    if (Date.now() > deadline) throw new Error(`nothing answered /health on port ${port}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

export async function startServe(cwd: string, port: number, env: Record<string, string> = {}): Promise<ChildProcess> {
  const child = spawn(process.execPath, [CLI, "serve"], {
    cwd,
    env: { ...ENV, ...env, ATREE_PORT: String(port) },
    stdio: "ignore",
  });
  try {
    await waitForHealth(port);
  } catch (err) {
    child.kill();
    throw err;
  }
  return child;
}

export function stopServe(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise((resolve) => {
    child.once("exit", () => resolve());
    child.kill();
  });
}

/** What a stub prints and how it exits, keyed by its first argument; `*` covers any other. */
export type StubReplies = Record<string, { stdout?: string; exit?: number }>;
export type StubCall = { argv: string[]; cwd: string };

/** The tools `goto` may run. Under a goto stub env each one is a stub or missing, never the real program. */
const SESSION_TOOLS = ["tmux", "claude", "ps", "hyprctl", "xdg-terminal-exec", "term"] as const;
export type SessionTool = (typeof SESSION_TOOLS)[number];

/**
 * Stub programs that log their argv and answer from `replies`, on a PATH that holds only the stubs and git,
 * so the real tmux, claude, ps, Hyprland and terminal cannot run. Throws when any tool resolves outside the stub folder.
 */
export function sessionStubs(
  tools: Partial<Record<SessionTool, StubReplies>>,
  env: { TMUX?: string; ATREE_TERMINAL?: string; HYPRLAND_INSTANCE_SIGNATURE?: string } = {},
): { env: Record<string, string>; calls: (tool: SessionTool) => StubCall[] } {
  const dir = tempDir();
  const log = (tool: string) => join(dir, `${tool}.log`);
  for (const [tool, replies] of Object.entries(tools)) {
    const file = join(dir, tool);
    writeFileSync(
      file,
      `#!${process.execPath}
const fs = require("node:fs");
const argv = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(log(tool))}, JSON.stringify({ argv, cwd: process.cwd() }) + "\\n");
const replies = ${JSON.stringify(replies)};
const reply = replies[argv[0]] ?? replies["*"] ?? {};
if (reply.stdout) process.stdout.write(reply.stdout);
process.exit(reply.exit ?? 0);
`,
    );
    chmodSync(file, 0o755);
  }
  symlinkSync(execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim(), join(dir, "git"));

  const full = {
    PATH: dir,
    TMUX: env.TMUX ?? "",
    ATREE_TERMINAL: env.ATREE_TERMINAL ?? "",
    HYPRLAND_INSTANCE_SIGNATURE: env.HYPRLAND_INSTANCE_SIGNATURE ?? "",
  };
  for (const tool of SESSION_TOOLS) {
    const r = spawnSync("/bin/sh", ["-c", `command -v ${tool}`], { env: { ...ENV, ...full }, encoding: "utf8" });
    const found = r.status === 0 ? r.stdout.trim() : null;
    const expected = tool in tools ? join(dir, tool) : null;
    if (found !== expected) throw new Error(`${tool} resolves to ${found ?? "nothing"}, expected ${expected ?? "nothing"}`);
  }
  const calls = (tool: SessionTool): StubCall[] =>
    existsSync(log(tool))
      ? readFileSync(log(tool), "utf8")
          .trim()
          .split("\n")
          .map((l) => JSON.parse(l) as StubCall)
      : [];
  return { env: full, calls };
}

/** One `claude agents --json --all` background entry, in the shape Claude Code 2.1.332 prints. */
export function backgroundAgent(name: string, id: string, state = "working", startedAt = 1795790000000, cwd = "/repo"): Record<string, unknown> {
  return { pid: 4242, id, cwd, kind: "background", startedAt, sessionId: "11111111-1111-4111-8111-111111111111", name, status: "idle", state };
}

/** One interactive entry, as a session started in a terminal or in T3 Code shows up. */
export function interactiveAgent(sessionId: string, pid: number): Record<string, unknown> {
  return { pid, cwd: "/repo", kind: "interactive", startedAt: 1795790000000, sessionId, name: "some chat", status: "idle" };
}

export const agentsReply = (agents: unknown[]): StubReplies => ({ agents: { stdout: JSON.stringify(agents, null, 2) + "\n" } });

const lines = (rows: (string | number)[][]) => rows.map((r) => r.join("\t") + "\n").join("");

/** tmux answers list-windows and list-clients in goto's formats. No windows and no clients is tmux with no server. */
export function tmuxReply(windows: [target: string, session: string, name: string, path: string][], clients: [pid: number, tty: string, session: string, activity: number][] = []): StubReplies {
  const noServer = { stdout: "", exit: 1 };
  return {
    "list-windows": windows.length === 0 ? noServer : { stdout: lines(windows) },
    "list-clients": windows.length === 0 && clients.length === 0 ? noServer : { stdout: lines(clients) },
  };
}

/** `ps -e -o pid= -o ppid= -o tty= -o args=` output. */
export const psReply = (procs: [pid: number, ppid: number, tty: string, args: string][]): StubReplies => ({
  "-e": { stdout: procs.map(([pid, ppid, tty, args]) => `${String(pid).padStart(7)} ${String(ppid).padStart(7)} ${tty.padEnd(8)} ${args}\n`).join("") },
});

/** `hyprctl clients -j` output, trimmed to the fields goto reads plus one it ignores. */
export const hyprReply = (windows: [pid: number, cls: string][]): StubReplies => ({
  clients: { stdout: JSON.stringify(windows.map(([pid, cls]) => ({ address: `0x${pid}`, pid, class: cls, title: "t" }))) },
  dispatch: { stdout: "ok\n" },
});

/** One run of a launch stub: its arguments, folder, and the names of the environment variables it was given. */
export type LaunchCall = { argv: string[]; cwd: string; envKeys: string[] };

export type LaunchStubs = {
  env: Record<string, string>;
  calls: (tool: "claude" | "tmux") => LaunchCall[];
};

/**
 * Stub claude and tmux, plus an `atree` shim, first on PATH, so launch and the build queue never start a real session
 * or touch the user's tmux server. Throws when any of them resolves elsewhere.
 */
export function launchStubs(
  opts: {
    TMUX?: string;
    tmuxHasSession?: boolean;
    /** The tmux server $TMUX names is gone: tmux fails whenever $TMUX is set. */
    tmuxGone?: boolean;
    claudeExit?: number;
    claudeFailFor?: string;
    claudeStderr?: string;
    /** claude leaves a child running that holds its stderr open, as a daemon that forgets to close it would. */
    claudeLeavesChild?: boolean;
    tmuxExit?: number;
  } = {},
): LaunchStubs {
  const dir = tempDir();
  const log = (tool: string) => join(dir, `${tool}.log`);
  const stub = (tool: string, exit: string, stderr = "", before = "") => {
    const file = join(dir, tool);
    writeFileSync(
      file,
      `#!${process.execPath}
const argv = process.argv.slice(2);
require("node:fs").appendFileSync(${JSON.stringify(log(tool))}, JSON.stringify({ argv, cwd: process.cwd(), envKeys: Object.keys(process.env) }) + "\\n");
${before}
const code = ${exit};
if (code !== 0) process.stderr.write(${JSON.stringify(stderr)});
process.exit(code);
`,
    );
    chmodSync(file, 0o755);
  };
  const failFor = opts.claudeFailFor === undefined ? "false" : `argv[argv.indexOf("-n") + 1] === ${JSON.stringify(opts.claudeFailFor)}`;
  const leaveChild = `require("node:child_process").spawn("sleep", ["30"], { detached: true, stdio: ["ignore", "ignore", "inherit"] }).unref();`;
  stub("claude", `${failFor} ? 3 : ${opts.claudeExit ?? 0}`, opts.claudeStderr, opts.claudeLeavesChild ? leaveChild : "");
  const gone = opts.tmuxGone ? `process.env.TMUX ? 1 : ` : "";
  stub("tmux", `${gone}argv[0] === "has-session" ? ${opts.tmuxHasSession ? 0 : 1} : ${opts.tmuxExit ?? 0}`, "no server running on /tmp/tmux-test/default\n");
  const shim = join(dir, "atree");
  writeFileSync(shim, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(CLI)} "$@"\n`);
  chmodSync(shim, 0o755);

  const env = {
    PATH: `${dir}${delimiter}${process.env.PATH ?? ""}`,
    TMUX: opts.TMUX ?? "/tmp/tmux-test/default,1,0",
  };
  const resolved = execFileSync("sh", ["-c", "command -v claude; command -v tmux; command -v atree"], {
    env: { ...ENV, ...env },
    encoding: "utf8",
  }).trim();
  const expected = ["claude", "tmux", "atree"].map((t) => join(dir, t)).join("\n");
  if (resolved !== expected) throw new Error(`stubs are not first on PATH:\n${resolved}\nexpected:\n${expected}`);

  const calls = (tool: string): LaunchCall[] =>
    existsSync(log(tool))
      ? readFileSync(log(tool), "utf8")
          .trim()
          .split("\n")
          .map((l) => JSON.parse(l) as LaunchCall)
      : [];
  return { env, calls };
}

export type Reply = { status: number; body: unknown };

/** A raw request, so the test controls Host and Origin as an attacker's page or a rebound DNS name would. */
export function post(port: number, path: string, headers: Record<string, string>, method = "POST"): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, path, method, headers, setHost: false }, (res) => {
      let text = "";
      res.on("data", (d: Buffer) => (text += d.toString()));
      res.on("end", () => resolve({ status: res.statusCode!, body: text ? JSON.parse(text) : null }));
    });
    req.on("error", reject);
    req.end();
  });
}
