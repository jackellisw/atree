// npm run demo: a throwaway repo with a sample plan, served and opened in the browser, with pretend
// sessions moving through it and reporting what they do. Every write goes through the real CLI, as hooks would. No claude runs.
// Each pretend session also keeps a small transcript in Claude Code's line format, so the details panel has a conversation.
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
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

const transcriptOf = (root: string, id: string) => join(root, ".demo-transcripts", `${id}.jsonl`);

type Block = { type: "text"; text: string } | { type: "tool_use"; id: string; name: string; input: Record<string, string> };

/** Appends one conversation line to the piece's pretend transcript, in the shape Claude Code writes. */
function write(root: string, id: string, type: "user" | "assistant", content: string | Block[]): void {
  mkdirSync(join(root, ".demo-transcripts"), { recursive: true });
  const line = { type, isSidechain: false, sessionId: sessions.get(id), timestamp: new Date().toISOString(), message: { role: type, content } };
  appendFileSync(transcriptOf(root, id), JSON.stringify(line) + "\n");
}

/** What the event leaves in the transcript: the prompt, Claude's words and its tool call, or its last message. */
function transcribe(root: string, id: string, event: string, extra: Record<string, unknown>): void {
  if (event === "UserPromptSubmit" && typeof extra.prompt === "string") write(root, id, "user", extra.prompt);
  if (event === "PreToolUse" && typeof extra.tool_name === "string") {
    const input = Object.fromEntries(Object.entries(extra.tool_input ?? {}).filter((e): e is [string, string] => typeof e[1] === "string"));
    const call: Block = { type: "tool_use", id: `toolu_${randomUUID().slice(0, 8)}`, name: extra.tool_name, input };
    write(root, id, "assistant", Math.random() < 0.4 ? [{ type: "text", text: randomOf(NARRATION) }, call] : [call]);
  }
  if (event === "Stop" && typeof extra.last_assistant_message === "string") write(root, id, "assistant", [{ type: "text", text: extra.last_assistant_message }]);
}

/**
 * Sends the hook event Claude Code would, from the session working in the piece's worktree: to mark when
 * the event sets a status, and always to activity, which ignores the events hooks.json does not wire to it.
 */
function hook(root: string, id: string, event: string, fields: { status?: "building" | "needs_you"; [k: string]: unknown } = {}): void {
  if (!sessions.has(id)) sessions.set(id, randomUUID());
  const { status, ...extra } = fields;
  transcribe(root, id, event, extra);
  const payload = JSON.stringify({
    session_id: sessions.get(id),
    transcript_path: transcriptOf(root, id),
    cwd: worktree(root, id),
    hook_event_name: event,
    ...extra,
  });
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
  "Should the retry cap be per tenant or global? I have both drafted.\n\nPer tenant keeps one noisy tenant from starving the rest. Global is one number to tune.",
  "The tests pass. I left one TODO for the error copy, which needs your wording.",
  "I found two callers that still pass the old shape:\n\n```ts\nenqueue(event, { retries: 3 })\n```\n\nDo you want them in this piece or the next?",
];

const NARRATION = [
  "Let me check how the current code handles this first.",
  "That test fails for the reason I expected. Fixing it now.",
  "The types line up. Running the suite before I go on.",
  "One caller still passes the old shape, so I'll update it here.",
];

const REPLIES = ["Per tenant. Keep the global cap as a ceiling.", "Fold them into this piece.", "Approved. Carry on.", "Use \"Delivery failed, retrying\" for the copy."];

const prompt = (title: string) =>
  `You own the piece "${title}" in the plan. Read your brief, build it, and finish with atree done and a summary of what you decided.`;
const brief = (p: SamplePlan["pieces"][number]) =>
  p.kind === "head" ? undefined : p.mode === "build"
    ? `Build ${p.title.toLowerCase()}. You own the files under src/${p.id}/.\n\nKeep the public API as it is and add tests for each new path.`
    : `Settle ${p.title.toLowerCase()} with the user, then write down what was decided so the build pieces can follow it.`;
const summary = (id: string) => `Built ${id} behind the existing interface. Tests cover the happy path and each retry case.`;
const finish = (root: string, id: string) => {
  write(root, id, "assistant", [{ type: "text", text: "Done. The suite passes and the summary is in." }]);
  atree(root, ["done", id, "--summary", summary(id)]);
};

const randomOf = <T>(items: T[]): T => items[Math.floor(Math.random() * items.length)]!;

function seed(root: string, plan: SamplePlan): void {
  atree(root, ["init", plan.feature]);
  for (const p of plan.pieces) {
    const kind = p.kind === "head" ? ["--kind", "head"] : ["--mode", p.mode];
    const b = brief(p);
    atree(root, ["add", p.id, "--title", p.title, ...kind, ...(p.parent ? ["--parent", p.parent] : []), ...(b ? ["--brief", b] : [])]);
  }
  for (const [id, on] of plan.depends) atree(root, ["depends", id, on]);
  for (const [id, event] of plan.live) {
    if (event === "building") {
      hook(root, id, "UserPromptSubmit", { status: "building", prompt: prompt(title(root, id)) });
      hook(root, id, "PreToolUse", toolCall(root, id));
      hook(root, id, "PreToolUse", toolCall(root, id));
    } else if (event === "needs_you") {
      hook(root, id, "UserPromptSubmit", { status: "building", prompt: prompt(title(root, id)) });
      hook(root, id, "PreToolUse", toolCall(root, id));
      hook(root, id, "Stop", { status: "needs_you", last_assistant_message: randomOf(SAYS) });
    } else if (event === "permission") {
      hook(root, id, "UserPromptSubmit", { status: "building", prompt: prompt(title(root, id)) });
      asksPermission(root, id);
    } else finish(root, id);
  }
}

const title = (root: string, id: string) => load(root).nodes.find((n) => n.id === id)?.title ?? id;

function asksPermission(root: string, id: string): void {
  const ask = randomOf(ASKS);
  hook(root, id, "PreToolUse", ask);
  hook(root, id, "PermissionRequest", ask);
  hook(root, id, "Notification", { status: "needs_you", notification_type: "permission_prompt" });
}

/** What a pretend session does next from each status, with weights. Queued pieces start only when ready. */
type Step = { weight: number; say: string; run: (root: string, id: string) => void };
const NEXT: Record<Exclude<Status, "done">, Step[]> = {
  queued: [{ weight: 1, say: "launched, building", run: (r, id) => hook(r, id, "UserPromptSubmit", { status: "building", prompt: prompt(title(r, id)) }) }],
  building: [
    { weight: 8, say: "runs a tool", run: (r, id) => hook(r, id, "PreToolUse", toolCall(r, id)) },
    { weight: 2, say: "asks permission", run: asksPermission },
    {
      weight: 2,
      say: "ends its turn, waiting for you",
      run: (r, id) => hook(r, id, "Stop", { status: "needs_you", last_assistant_message: randomOf(SAYS) }),
    },
    { weight: 2, say: "done", run: finish },
  ],
  needs_you: [
    { weight: 1, say: "you answered, building again", run: (r, id) => hook(r, id, "UserPromptSubmit", { status: "building", prompt: randomOf(REPLIES) }) },
  ],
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
