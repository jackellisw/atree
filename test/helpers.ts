import { type ChildProcess, execFileSync, spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";

export const CLI = fileURLToPath(new URL("../dist/cli.js", import.meta.url));

/**
 * A folder of stand-ins that fail for opencode, claude, tmux and notify-send, first on every test's PATH, so a command a test runs
 * without stubs can never reach the user's OpenCode service, Claude Code, tmux server or desktop.
 */
const GUARD = (() => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "atree-guard-")));
  for (const tool of ["opencode", "claude", "tmux", "notify-send"]) {
    const file = join(dir, tool);
    writeFileSync(file, `#!/bin/sh\nprintf '%s\\n' '{"message":"${tool} is not stubbed in this test"}'\necho "HTTP 500" >&2\nexit 1\n`);
    chmodSync(file, 0o755);
  }
  return dir;
})();

/** The variables that tie a process to the session or terminal the tests run in. */
const NESTING = ["TMUX", "TMUX_PANE", "OPENCODE_SESSION_ID", "CLAUDECODE", "CLAUDE_CODE_ENTRYPOINT", "ATREE_MODEL", "ATREE_TERMINAL", "ATREE_PORT", "ATREE_PORT_BASE"];

/** Where the CLI keeps its registry of plans in tests, so no test writes the user's ~/.local/state/atree/plans.json. */
export const STATE_HOME = realpathSync(mkdtempSync(join(tmpdir(), "atree-state-")));

export const ENV: Record<string, string | undefined> = {
  ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !NESTING.includes(k))),
  XDG_STATE_HOME: STATE_HOME,
  PATH: `${GUARD}${delimiter}${process.env.PATH ?? ""}`,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
};

export type Result = { code: number | null; stdout: string; stderr: string };

/**
 * Folders tempDir made in this process. Each is a repo with worktrees, so thousands of runs fill /tmp's file slots.
 * test/cleanup.ts removes them after each test file; Vitest ends its workers without running exit handlers.
 */
const made: string[] = [];

export function removeTempDirs(): void {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
}
process.once("exit", removeTempDirs);

export function tempDir(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "atree-")));
  made.push(dir);
  return dir;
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

export function worktreeDir(root: string, id: string): string {
  return join(root, ".atree", "worktrees", id);
}

/** A session event as the plugin sends it to `atree record`. */
export type { SessionEvent } from "../src/hooks.js";
import type { SessionEvent } from "../src/hooks.js";

/** The JSON the plugin pipes to `atree record`: one event of one session. */
export function recorded(sessionId: string, cwd: string, event: SessionEvent, at = new Date().toISOString()): string {
  return JSON.stringify({ session_id: sessionId, cwd, at, event });
}

/** Records an event of a session in a piece's worktree, as the plugin would, and fails the test when record does not exit 0. */
export function recordIn(root: string, id: string, sessionId: string, event: SessionEvent, at?: string): Promise<Result> {
  return ok(root, ["record"], recorded(sessionId, worktreeDir(root, id), event, at));
}

/** Gives a thread a session, as the plugin's first events would: `building` from a working event, `needs_you` from its last words. */
export function startedIn(root: string, id: string, sessionId: string, status: "building" | "needs_you" = "building"): Promise<Result> {
  return recordIn(root, id, sessionId, status === "building" ? { kind: "working" } : { kind: "said", text: "Done for now." });
}

export function activityPath(root: string, id: string): string {
  return join(root, ".atree", "activity", `${id}.json`);
}

export function readActivity(root: string, id: string): { session_id: string; at: string; kind: string; text: string } | null {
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

/**
 * How the stub `opencode` answers `opencode api`. It reads this from a file on each run, so a test can change it while
 * a server it started keeps running. A failure exits 1 with the service's JSON body on stdout and `HTTP 500` on stderr.
 */
export type OpenCodeConfig = {
  /** POST /api/session fails. */
  failCreate?: boolean;
  /** POST .../prompt fails: every prompt, or only prompts with this delivery. */
  failPrompt?: boolean | "steer" | "queue";
  /** Every call fails whose session title, or whose folder's name, is this. */
  failFor?: string;
  /** The message a failure carries. */
  failMessage?: string;
  /** What GET /api/session/<id>/message lists, newest first, by session id. A session with no entry is not found. */
  messages?: Record<string, unknown[]>;
  /** GET .../message fails with this message, for every session. */
  messagesError?: string;
  /** The stub leaves a child running that holds its stdout and stderr open, as a service it starts might. */
  leavesChild?: boolean;
  /** POST /api/rpc/... fails, as when the atree plugin is not loaded. */
  failRpc?: boolean;
};

/** One `opencode api` call the stub answered, with the JSON it was sent. */
export type ApiCall = { method: string; path: string; data: unknown; cwd: string; envKeys: string[] };

/** A stub `opencode` that logs each run and answers `opencode api` the way the OpenCode service does. */
function writeOpenCodeStub(dir: string, config: OpenCodeConfig): { set: (c: OpenCodeConfig) => void } {
  const configFile = join(dir, "opencode.config.json");
  const set = (c: OpenCodeConfig) => writeFileSync(configFile, JSON.stringify(c));
  set(config);
  const file = join(dir, "opencode");
  writeFileSync(
    file,
    `#!${process.execPath}
const fs = require("node:fs");
const path = require("node:path");
const argv = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(join(dir, "opencode.log"))}, JSON.stringify({ argv, cwd: process.cwd(), envKeys: Object.keys(process.env) }) + "\\n");
const cfg = JSON.parse(fs.readFileSync(${JSON.stringify(configFile)}, "utf8"));
if (cfg.leavesChild) require("node:child_process").spawn("sleep", ["30"], { detached: true, stdio: ["ignore", "inherit", "inherit"] }).unref();
const answer = (body) => {
  if (body !== undefined) process.stdout.write(JSON.stringify(body) + "\\n");
  process.exit(0);
};
const fail = (message) => {
  process.stdout.write(JSON.stringify({ name: "UnknownError", message }) + "\\n");
  process.stderr.write("HTTP 500\\n");
  process.exit(1);
};
if (argv[0] !== "api") process.exit(0);
const [, method, url] = argv;
const data = argv[3] === "--data" ? JSON.parse(argv[4]) : undefined;
const failMessage = cfg.failMessage ?? "the stub service refused it";
if (cfg.failFor !== undefined && ((data && data.title === cfg.failFor) || path.basename(process.cwd()) === cfg.failFor)) fail(failMessage);
if (method === "post" && url === "/api/session") {
  if (cfg.failCreate) fail(failMessage);
  const ids = ${JSON.stringify(join(dir, "opencode.ids"))};
  fs.mkdirSync(ids, { recursive: true });
  for (let n = 1; ; n++) {
    try {
      fs.mkdirSync(path.join(ids, String(n)));
    } catch {
      continue;
    }
    answer({ data: { id: "ses_test" + n, title: data.title, location: data.location } });
  }
}
if (method === "post" && /^\\/api\\/rpc\\//.test(url ?? "")) {
  if (cfg.failRpc) fail(failMessage);
  answer({ output: {} });
}
const m = /^\\/api\\/session\\/([^/?]+)(\\/[^?]*)?(\\?.*)?$/.exec(url ?? "");
if (!m) fail("no route " + method + " " + url);
const sid = decodeURIComponent(m[1]);
if (method === "post" && m[2] === "/prompt") {
  if (cfg.failPrompt === true || cfg.failPrompt === data.delivery) fail(failMessage);
  answer({ data: { id: "msg_test", sessionID: sid } });
}
if (method === "delete" && m[2] === undefined) answer(undefined);
if (method === "get" && m[2] === "/message") {
  if (cfg.messagesError !== undefined) fail(cfg.messagesError);
  const list = (cfg.messages ?? {})[sid];
  if (list === undefined) fail("Session not found: " + sid);
  answer({ data: list });
}
fail("no route " + method + " " + url);
`,
  );
  chmodSync(file, 0o755);
  return { set };
}

function readLog<T>(file: string): T[] {
  return existsSync(file)
    ? readFileSync(file, "utf8")
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l) as T)
    : [];
}

/** The `opencode api` calls a stub folder's opencode answered, in order. */
function apiCalls(dir: string): ApiCall[] {
  return readLog<LaunchCall>(join(dir, "opencode.log")).flatMap(({ argv, cwd, envKeys }) => {
    if (argv[0] !== "api") return [];
    const data = argv[3] === "--data" ? JSON.parse(argv[4]!) : undefined;
    return [{ method: argv[1]!, path: argv[2]!, data, cwd, envKeys }];
  });
}

/** The tools `goto` and the server may run. Under a goto stub env each one is a stub or missing, never the real program. */
const SESSION_TOOLS = ["tmux", "opencode", "ps", "hyprctl", "xdg-terminal-exec", "term", "opencode-desktop"] as const;
export type SessionTool = (typeof SESSION_TOOLS)[number];

/**
 * Stub programs that log their argv and answer from `replies`, on a PATH that holds only the stubs, git and node,
 * so the real tmux, opencode, ps, Hyprland and terminal cannot run. `opencode` takes an OpenCodeConfig and answers
 * `opencode api`. Throws when any tool resolves outside the stub folder.
 */
export function sessionStubs(
  tools: Partial<Record<Exclude<SessionTool, "opencode">, StubReplies>> & { opencode?: OpenCodeConfig },
  env: { TMUX?: string; ATREE_TERMINAL?: string; HYPRLAND_INSTANCE_SIGNATURE?: string } = {},
): { env: Record<string, string>; calls: (tool: SessionTool) => StubCall[]; api: () => ApiCall[]; set: (c: OpenCodeConfig) => void } {
  const dir = tempDir();
  const log = (tool: string) => join(dir, `${tool}.log`);
  const { opencode, ...rest } = tools;
  for (const [tool, replies] of Object.entries(rest)) {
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
  const stub = opencode === undefined ? { set: () => {} } : writeOpenCodeStub(dir, opencode);
  symlinkSync(execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim(), join(dir, "git"));
  // The plugin and the stubs run node by name.
  symlinkSync(process.execPath, join(dir, "node"));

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
  const calls = (tool: SessionTool): StubCall[] => readLog<StubCall>(log(tool)).map(({ argv, cwd }) => ({ argv, cwd }));
  return { env: full, calls, api: () => apiCalls(dir), set: stub.set };
}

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

export type LaunchTool = "opencode" | "tmux" | "xdg-terminal-exec";

export type LaunchStubs = {
  env: Record<string, string>;
  calls: (tool: LaunchTool) => LaunchCall[];
  /** The `opencode api` calls, parsed. */
  api: () => ApiCall[];
  /** Changes how the stub opencode answers from now on. */
  set: (c: OpenCodeConfig) => void;
};

/**
 * Stub opencode, tmux and xdg-terminal-exec, plus an `atree` shim, first on PATH, so launch and the build queue never
 * reach the OpenCode service, the user's tmux server or a real terminal. Throws when any of them resolves elsewhere.
 */
export function launchStubs(
  opts: {
    TMUX?: string;
    tmuxHasSession?: boolean;
    /** The tmux server $TMUX names is gone: tmux fails whenever $TMUX is set. */
    tmuxGone?: boolean;
    tmuxExit?: number;
    opencode?: OpenCodeConfig;
  } = {},
): LaunchStubs {
  const dir = tempDir();
  const log = (tool: string) => join(dir, `${tool}.log`);
  const stub = (tool: string, exit: string, stderr = "") => {
    const file = join(dir, tool);
    writeFileSync(
      file,
      `#!${process.execPath}
const argv = process.argv.slice(2);
require("node:fs").appendFileSync(${JSON.stringify(log(tool))}, JSON.stringify({ argv, cwd: process.cwd(), envKeys: Object.keys(process.env) }) + "\\n");
const code = ${exit};
if (code !== 0) process.stderr.write(${JSON.stringify(stderr)});
process.exit(code);
`,
    );
    chmodSync(file, 0o755);
  };
  const { set } = writeOpenCodeStub(dir, opts.opencode ?? {});
  const gone = opts.tmuxGone ? `process.env.TMUX ? 1 : ` : "";
  stub("tmux", `${gone}argv[0] === "has-session" ? ${opts.tmuxHasSession ? 0 : 1} : ${opts.tmuxExit ?? 0}`, "no server running on /tmp/tmux-test/default\n");
  stub("xdg-terminal-exec", "0");
  const shim = join(dir, "atree");
  writeFileSync(shim, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(CLI)} "$@"\n`);
  chmodSync(shim, 0o755);

  const tools = ["opencode", "tmux", "xdg-terminal-exec", "atree"];
  const env = {
    PATH: `${dir}${delimiter}${ENV.PATH ?? ""}`,
    TMUX: opts.TMUX ?? "/tmp/tmux-test/default,1,0",
    ATREE_TERMINAL: "",
    HYPRLAND_INSTANCE_SIGNATURE: "",
  };
  const resolved = execFileSync("sh", ["-c", tools.map((t) => `command -v ${t}`).join("; ")], {
    env: { ...ENV, ...env },
    encoding: "utf8",
  }).trim();
  const expected = tools.map((t) => join(dir, t)).join("\n");
  if (resolved !== expected) throw new Error(`stubs are not first on PATH:\n${resolved}\nexpected:\n${expected}`);

  return { env, calls: (tool) => readLog<LaunchCall>(log(tool)), api: () => apiCalls(dir), set };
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
