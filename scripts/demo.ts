// npm run demo: a throwaway repo with a sample plan, served and opened in the browser, with pretend
// sessions moving through it and reporting what they do. Every write goes through the real CLI, as hooks would. No claude runs.
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { type Graph, type Status, type Thread, isReady, parseGraph } from "../src/schema.ts";
import { PLANS, type SamplePlan } from "./plans.ts";

const { values: opts } = parseArgs({
  options: {
    port: { type: "string" },
    static: { type: "boolean", default: false },
    every: { type: "string", default: "2500" },
    "no-open": { type: "boolean", default: false },
    plan: { type: "string", default: "demo" },
  },
});

if (!Object.hasOwn(PLANS, opts.plan)) {
  console.error(`npm run demo: unknown --plan ${opts.plan}; pick one of ${Object.keys(PLANS).join(", ")}`);
  process.exit(1);
}
const plan = PLANS[opts.plan as keyof typeof PLANS];

const CLI = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const ENV = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };

function atree(root: string, args: string[], input = ""): string {
  const r = spawnSync(process.execPath, [CLI, ...args], { cwd: root, env: ENV, input, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`atree ${args.join(" ")} exited ${r.status}: ${r.stderr}`);
  return r.stdout;
}

const sessions = new Map<string, string>();

/**
 * Sends the hook event Claude Code would, from the session working in the piece's worktree: to mark when
 * the event sets a status, and always to activity, which ignores the events hooks.json does not wire to it.
 */
function hook(root: string, id: string, event: string, fields: { status?: "building" | "needs_you"; [k: string]: unknown } = {}): void {
  if (!sessions.has(id)) sessions.set(id, randomUUID());
  const { status, ...extra } = fields;
  const payload = JSON.stringify({ session_id: sessions.get(id), cwd: worktree(root, id), hook_event_name: event, ...extra });
  if (status) atree(root, ["mark", status], payload);
  atree(root, ["activity"], payload);
}

const worktree = (root: string, id: string) => join(root, ".claude", "worktrees", id);

/** A pretend tool call, the way a building session's PreToolUse payload carries it. */
function toolCall(root: string, id: string): { tool_name: string; tool_input: Record<string, string> } {
  const file = (name: string) => join(worktree(root, id), "src", id, name);
  const calls = [
    { tool_name: "Read", tool_input: { file_path: file("index.ts") } },
    { tool_name: "Edit", tool_input: { file_path: file("index.ts"), old_string: "", new_string: "" } },
    { tool_name: "Write", tool_input: { file_path: file(`${id}.test.ts`), content: "" } },
    { tool_name: "Grep", tool_input: { pattern: id.replace(/-/g, "_") } },
    { tool_name: "Bash", tool_input: { command: "npm test", description: "Run the test suite" } },
    { tool_name: "Bash", tool_input: { command: "npm run typecheck", description: "Check types" } },
    { tool_name: "Agent", tool_input: { description: `Find the callers of ${id}`, prompt: "", subagent_type: "Explore" } },
    { tool_name: "WebFetch", tool_input: { url: "https://code.claude.com/docs/en/hooks", prompt: "" } },
  ];
  return calls[Math.floor(Math.random() * calls.length)]!;
}

const ASKS = [
  { tool_name: "Bash", tool_input: { command: "npm install", description: "Install the new dependency" } },
  { tool_name: "Bash", tool_input: { command: "git push -u origin HEAD", description: "Push the branch" } },
  { tool_name: "Bash", tool_input: { command: "psql -f migrate.sql", description: "Run the migration on the dev database" } },
];

const SAYS = [
  "Should the retry cap be per tenant or global? I have both drafted.",
  "The tests pass. I left one TODO for the error copy, which needs your wording.",
  "I found two callers that still pass the old shape. Do you want them in this piece or the next?",
];

const randomOf = <T>(items: T[]): T => items[Math.floor(Math.random() * items.length)]!;

function seed(root: string, plan: SamplePlan): void {
  atree(root, ["init", plan.feature]);
  for (const p of plan.pieces) {
    const kind = p.kind === "head" ? ["--kind", "head"] : ["--mode", p.mode];
    atree(root, ["add", p.id, "--title", p.title, ...kind, ...(p.parent ? ["--parent", p.parent] : [])]);
  }
  for (const [id, on] of plan.depends) atree(root, ["depends", id, on]);
  for (const [id, event] of plan.live) {
    if (event === "building") {
      hook(root, id, "UserPromptSubmit", { status: "building" });
      hook(root, id, "PreToolUse", toolCall(root, id));
    } else if (event === "needs_you") hook(root, id, "Stop", { status: "needs_you", last_assistant_message: randomOf(SAYS) });
    else if (event === "permission") asksPermission(root, id);
    else atree(root, ["done", id]);
  }
}

function asksPermission(root: string, id: string): void {
  const ask = randomOf(ASKS);
  hook(root, id, "PreToolUse", ask);
  hook(root, id, "PermissionRequest", ask);
  hook(root, id, "Notification", { status: "needs_you", notification_type: "permission_prompt" });
}

/** What a pretend session does next from each status, with weights. Queued pieces start only when ready. */
type Step = { weight: number; say: string; run: (root: string, id: string) => void };
const NEXT: Record<Exclude<Status, "done">, Step[]> = {
  queued: [{ weight: 1, say: "launched, building", run: (r, id) => hook(r, id, "UserPromptSubmit", { status: "building" }) }],
  building: [
    { weight: 8, say: "runs a tool", run: (r, id) => hook(r, id, "PreToolUse", toolCall(r, id)) },
    { weight: 2, say: "asks permission", run: asksPermission },
    {
      weight: 2,
      say: "ends its turn, waiting for you",
      run: (r, id) => hook(r, id, "Stop", { status: "needs_you", last_assistant_message: randomOf(SAYS) }),
    },
    { weight: 2, say: "done", run: (r, id) => void atree(r, ["done", id]) },
  ],
  needs_you: [{ weight: 1, say: "you answered, building again", run: (r, id) => hook(r, id, "UserPromptSubmit", { status: "building" }) }],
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
let server: ChildProcess | undefined;
let timer: NodeJS.Timeout | undefined;

function quit(): void {
  clearInterval(timer);
  server?.kill();
  rmSync(root, { recursive: true, force: true });
  process.exit(0);
}
process.on("SIGINT", quit);
process.on("SIGTERM", quit);

spawnSync("git", ["init", "-q", "-b", "main"], { cwd: root, env: ENV });
console.log("atree demo: writing the sample plan...");
seed(root, plan);

const port = opts.port ?? String(await freePort());
const serveEnv = { ...ENV, ATREE_PORT: port };
server = spawn(process.execPath, [CLI, "serve"], { cwd: root, env: serveEnv, stdio: "inherit" });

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
