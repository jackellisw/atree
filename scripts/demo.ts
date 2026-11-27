// npm run demo: a throwaway repo with a sample plan, served and opened in the browser, with pretend
// sessions moving through it. Every write goes through the real CLI, as hooks would. No claude runs.
import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { type Graph, type Status, type Thread, isReady, parseGraph } from "../src/schema.ts";

const { values: opts } = parseArgs({
  options: {
    port: { type: "string" },
    static: { type: "boolean", default: false },
    every: { type: "string", default: "2500" },
    "no-open": { type: "boolean", default: false },
  },
});

const CLI = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const ENV = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };

function atree(root: string, args: string[], input = ""): string {
  const r = spawnSync(process.execPath, [CLI, ...args], { cwd: root, env: ENV, input, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`atree ${args.join(" ")} exited ${r.status}: ${r.stderr}`);
  return r.stdout;
}

const sessions = new Map<string, string>();

/** Sends the hook event Claude Code would, from the session working in the piece's worktree. */
function hook(root: string, id: string, event: string, status: "building" | "needs_you", notification?: string): void {
  if (!sessions.has(id)) sessions.set(id, randomUUID());
  const payload = {
    session_id: sessions.get(id),
    cwd: join(root, ".claude", "worktrees", id),
    hook_event_name: event,
    ...(notification ? { notification_type: notification } : {}),
  };
  atree(root, ["mark", status], JSON.stringify(payload));
}

function seed(root: string): void {
  atree(root, ["init", "Webhook delivery v1"]);
  const add = (id: string, title: string, ...extra: string[]) => atree(root, ["add", id, "--title", title, ...extra]);
  add("tenant-model", "Tenant model", "--kind", "head");
  add("delivery", "Webhook delivery", "--kind", "head");
  add("hardening", "Delivery hardening", "--kind", "head", "--parent", "delivery");
  add("tenant-schema", "Tenant table and migrations", "--mode", "build", "--parent", "tenant-model");
  add("api-key-scheme", "API key scheme", "--mode", "discuss", "--parent", "tenant-model");
  add("rate-limits", "Per-tenant rate limits", "--mode", "build", "--parent", "tenant-model");
  add("event-schema", "Event payload schema", "--mode", "discuss", "--parent", "delivery");
  add("delivery-api", "Delivery API", "--mode", "build", "--parent", "delivery");
  add("retry-worker", "Retry worker with backoff", "--mode", "build", "--parent", "delivery");
  add("signing", "Payload signing", "--mode", "build", "--parent", "hardening");
  add("auth-check", "Check API keys on delivery", "--mode", "build", "--parent", "hardening");
  add("docs", "Developer docs", "--mode", "discuss");
  for (const [id, on] of [
    ["rate-limits", "tenant-schema"],
    ["delivery-api", "tenant-schema"],
    ["signing", "tenant-schema"],
    ["retry-worker", "event-schema"],
    ["retry-worker", "delivery-api"],
    ["auth-check", "api-key-scheme"],
    ["docs", "delivery"],
  ]) {
    atree(root, ["depends", id!, on!]);
  }
  hook(root, "tenant-schema", "UserPromptSubmit", "building");
  atree(root, ["done", "tenant-schema"]);
  hook(root, "rate-limits", "UserPromptSubmit", "building");
  hook(root, "delivery-api", "UserPromptSubmit", "building");
  hook(root, "api-key-scheme", "Stop", "needs_you");
  hook(root, "event-schema", "Notification", "needs_you", "permission_prompt");
}

/** What a pretend session does next from each status, with weights. Queued pieces start only when ready. */
type Step = { weight: number; say: string; run: (root: string, id: string) => void };
const NEXT: Record<Exclude<Status, "done">, Step[]> = {
  queued: [{ weight: 1, say: "launched, building", run: (r, id) => hook(r, id, "UserPromptSubmit", "building") }],
  building: [
    { weight: 4, say: "asks permission", run: (r, id) => hook(r, id, "Notification", "needs_you", "permission_prompt") },
    { weight: 3, say: "ends its turn, waiting for you", run: (r, id) => hook(r, id, "Stop", "needs_you") },
    { weight: 3, say: "done", run: (r, id) => void atree(r, ["done", id]) },
  ],
  needs_you: [{ weight: 1, say: "you answered, building again", run: (r, id) => hook(r, id, "UserPromptSubmit", "building") }],
};

function pick<T>(items: T[], weight: (t: T) => number): T {
  let roll = Math.random() * items.reduce((sum, t) => sum + weight(t), 0);
  for (const t of items) if ((roll -= weight(t)) < 0) return t;
  return items[items.length - 1]!;
}

function load(root: string): Graph {
  return parseGraph(JSON.parse(readFileSync(join(root, ".atree", "graph.json"), "utf8")));
}

/** Moves one piece one step. Returns false when every piece is done. */
function tick(root: string): boolean {
  const graph = load(root);
  const movable = graph.nodes.filter(
    (n): n is Thread => n.kind === "thread" && n.status !== "done" && (n.status !== "queued" || isReady(graph, n.id)),
  );
  if (movable.length === 0) return false;
  const piece = pick(movable, () => 1);
  const step = pick(NEXT[piece.status as Exclude<Status, "done">], (s) => s.weight);
  step.run(root, piece.id);
  console.log(`  ${piece.id}: ${step.say}`);
  return true;
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const address = srv.address();
      srv.close(() => (typeof address === "object" && address ? resolve(address.port) : reject(new Error("no port"))));
    });
  });
}

const root = realpathSync(mkdtempSync(join(tmpdir(), "atree-demo-")));
spawnSync("git", ["init", "-q", "-b", "main"], { cwd: root, env: ENV });
seed(root);

const port = opts.port ?? String(await freePort());
const serveEnv = { ...ENV, ATREE_PORT: port };
const server = spawn(process.execPath, [CLI, "serve"], { cwd: root, env: serveEnv, stdio: "inherit" });
let timer: NodeJS.Timeout | undefined;

function quit(): void {
  clearInterval(timer);
  server.kill();
  rmSync(root, { recursive: true, force: true });
  process.exit(0);
}
process.on("SIGINT", quit);
process.on("SIGTERM", quit);

for (let tries = 0; tries < 50; tries++) {
  const up = await fetch(`http://127.0.0.1:${port}/health`).then((r) => r.ok, () => false);
  if (up) break;
  await new Promise((r) => setTimeout(r, 100));
}
if (!opts["no-open"]) spawnSync(process.execPath, [CLI, "open"], { cwd: root, env: serveEnv, stdio: "inherit" });

console.log(`atree demo: sample plan in ${root}`);
if (opts.static) {
  console.log("Static plan. Press Ctrl-C to stop and delete it.");
} else {
  console.log(`Pretend sessions move one piece every ${opts.every} ms. Press Ctrl-C to stop and delete it.`);
  timer = setInterval(() => {
    if (!tick(root)) {
      clearInterval(timer);
      console.log("Every piece is done. Press Ctrl-C to stop and delete the demo repo.");
    }
  }, Number(opts.every));
}
