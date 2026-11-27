import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const CLI = fileURLToPath(new URL("../dist/cli.js", import.meta.url));

// Keep the user's git config (hooks, signing, templates) out of the temp repos.
const ENV = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };

export type Result = { code: number | null; stdout: string; stderr: string };

export function tempDir(): string {
  return realpathSync(mkdtempSync(join(tmpdir(), "agent-tree-")));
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

/** Runs the built CLI as a real child process. */
export function cli(cwd: string, args: string[], input?: string): Promise<Result> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI, ...args], { cwd, env: ENV });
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
  if (r.code !== 0) throw new Error(`agent-tree ${args.join(" ")} exited ${r.code}: ${r.stderr}`);
  return r;
}

export function graphPath(root: string): string {
  return join(root, ".agent-tree", "graph.json");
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

/**
 * The `mark` arguments plugin/hooks/hooks.json runs for a hook payload, or null when no entry
 * matches (an event it does not wire, or a Notification type its matcher leaves out).
 */
export function hookMarkArgs(raw: { hook_event_name: string; notification_type?: string }): string[] | null {
  const entry = (hooksJson.hooks[raw.hook_event_name] ?? []).find(
    (e) => e.matcher === undefined || new RegExp(`^(${e.matcher})$`).test(raw.notification_type ?? ""),
  );
  const command = entry?.hooks[0]?.command;
  return command ? command.split(" ").slice(1) : null;
}
