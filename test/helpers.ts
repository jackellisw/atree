import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export const CLI = fileURLToPath(new URL("../dist/cli.js", import.meta.url));

// Keep the user's git config (hooks, signing, templates) out of the temp repos.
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

/** A fresh git repo with one commit, so `git worktree add` works in it. */
export function tempRepo(): string {
  const root = tempDir();
  git(root, "init", "-q", "-b", "main");
  git(root, "commit", "-q", "--allow-empty", "--no-verify", "-m", "init");
  return root;
}

/** Runs the built CLI as a real child process. `env` adds to the test environment. */
export function cli(cwd: string, args: string[], input?: string, env: Record<string, string> = {}): Promise<Result> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI, ...args], { cwd, env: { ...ENV, ...env } });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d: Buffer) => (stdout += d.toString()));
    child.stderr.on("data", (d: Buffer) => (stderr += d.toString()));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
    child.stdin.end(input ?? "");
  });
}

/** Runs the CLI and fails the test unless it exits 0. */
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

export function readGraph(root: string): { version: number; feature: string; nodes: RawNode[] } {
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

type HookEntry = { matcher?: string; hooks: { command: string }[] };
const hooksJson: { hooks: Record<string, HookEntry[]> } = JSON.parse(
  readFileSync(fileURLToPath(new URL("../plugin/hooks/hooks.json", import.meta.url)), "utf8"),
);

/** How every hooks.json command starts: the plugin's bundled CLI, found through CLAUDE_PLUGIN_ROOT. */
const PLUGIN_CLI = 'node "${CLAUDE_PLUGIN_ROOT}/bin/atree" ';

/**
 * The CLI arguments plugin/hooks/hooks.json runs for a hook payload, or null when no entry
 * matches (an event it does not wire, or a Notification type its matcher leaves out).
 */
export function hookMarkArgs(raw: { hook_event_name: string; notification_type?: string }): string[] | null {
  const entry = (hooksJson.hooks[raw.hook_event_name] ?? []).find(
    (e) => e.matcher === undefined || new RegExp(`^(${e.matcher})$`).test(raw.notification_type ?? ""),
  );
  const command = entry?.hooks[0]?.command;
  if (command === undefined) return null;
  if (!command.startsWith(PLUGIN_CLI)) throw new Error(`hooks.json command does not run the plugin's CLI: ${command}`);
  return command.slice(PLUGIN_CLI.length).split(" ");
}

/** A port nothing listens on right now, so tests never use 4317 or each other's servers. */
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

/** GET /health, or null when nothing answers. */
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

/** Starts `atree serve` on `port` in `cwd` and waits until /health answers. Stop it with stopServe. */
export async function startServe(cwd: string, port: number): Promise<ChildProcess> {
  const child = spawn(process.execPath, [CLI, "serve"], {
    cwd,
    env: { ...ENV, ATREE_PORT: String(port) },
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

/** Kills a server process and waits for it to exit. */
export function stopServe(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise((resolve) => {
    child.once("exit", () => resolve());
    child.kill();
  });
}
