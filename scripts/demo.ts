// npm run demo: a throwaway repo with a sample plan, served and opened in the browser, with pretend
// sessions moving through it and reporting what they do. Every write goes through the real CLI, as the OpenCode plugin's
// records would. No OpenCode session runs: a stub `opencode` on the demo's PATH answers the CLI and the server,
// serving each pretend session's conversation from a file so the details panel has one.
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import type { SessionEvent } from "../src/hooks.ts";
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
let ENV: NodeJS.ProcessEnv = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };

function atree(root: string, args: string[], input = ""): string {
  const r = spawnSync(process.execPath, [CLI, ...args], { cwd: root, env: ENV, input, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`atree ${args.join(" ")} exited ${r.status}: ${r.stderr}`);
  return r.stdout;
}

const sessions = new Map<string, string>();
const sessionOf = (id: string) => {
  if (!sessions.has(id)) sessions.set(id, `ses_demo${randomBytes(9).toString("hex")}`);
  return sessions.get(id)!;
};

const messagesOf = (root: string, sid: string) => join(root, ".demo-messages", `${sid}.json`);

/**
 * The stub `opencode` the demo's CLI and server find first on PATH. `api get .../message` answers with the pretend
 * session's messages, newest first, as the service would; every other request succeeds with an empty body.
 */
function installStub(root: string): string {
  const bin = join(root, ".demo-bin");
  mkdirSync(bin, { recursive: true });
  const file = join(bin, "opencode");
  writeFileSync(
    file,
    `#!${process.execPath}
const fs = require("node:fs");
const [, , cmd, method, path] = process.argv;
const m = cmd === "api" && method === "get" && new RegExp("^/api/session/([^/]+)/message").exec(path ?? "");
if (!m) { process.stdout.write("{}"); process.exit(0); }
const file = ${JSON.stringify(join(root, ".demo-messages"))} + "/" + decodeURIComponent(m[1]) + ".json";
const list = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : [];
process.stdout.write(JSON.stringify({ data: [...list].reverse() }));
`,
  );
  chmodSync(file, 0o755);
  return bin;
}

type Content = { type: "text"; text: string } | { type: "tool"; name: string; state: { input: Record<string, string> } };

/** Appends one message to the piece's pretend conversation, oldest first, in the shape the OpenCode service lists. */
function write(root: string, id: string, message: { type: "user"; text: string } | { type: "assistant"; content: Content[] }): void {
  const file = messagesOf(root, sessionOf(id));
  mkdirSync(join(root, ".demo-messages"), { recursive: true });
  const list = existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as unknown[]) : [];
  list.push({ ...message, id: `msg_${randomBytes(6).toString("hex")}`, time: { created: Date.now() } });
  writeFileSync(file, JSON.stringify(list));
}

/** What the event leaves in the conversation: the prompt, the agent's words and its tool call, or its last message. */
function transcribe(root: string, id: string, event: SessionEvent, said?: string): void {
  if (event.kind === "working" && said !== undefined) write(root, id, { type: "user", text: said });
  if (event.kind === "tool") {
    const input = Object.fromEntries(Object.entries(event.input).filter((e): e is [string, string] => typeof e[1] === "string"));
    const call: Content = { type: "tool", name: event.tool, state: { input } };
    write(root, id, { type: "assistant", content: Math.random() < 0.4 ? [{ type: "text", text: randomOf(NARRATION) }, call] : [call] });
  }
  if (event.kind === "said") write(root, id, { type: "assistant", content: [{ type: "text", text: event.text }] });
}

/** Sends the record the OpenCode plugin would, from the session working in the piece's worktree. */
function record(root: string, id: string, event: SessionEvent, said?: string): void {
  transcribe(root, id, event, said);
  atree(root, ["record"], JSON.stringify({ session_id: sessionOf(id), cwd: worktree(root, id), at: new Date().toISOString(), event }));
}

const worktree = (root: string, id: string) => join(root, ".atree", "worktrees", id);

type Call = { tool: string; input: Record<string, string> };

/** A pretend tool call, the way the plugin reports a building session's tool call. */
function toolCall(root: string, id: string): Call {
  const file = (name: string) => join(worktree(root, id), "src", id, name);
  const calls: Call[] = [
    { tool: "read", input: { path: file("index.ts") } },
    { tool: "edit", input: { path: file("index.ts"), oldString: "", newString: "" } },
    { tool: "write", input: { path: file(`${id}.test.ts`), content: "" } },
    { tool: "grep", input: { pattern: id.replace(/-/g, "_") } },
    { tool: "shell", input: { command: "npm test", description: "Run the test suite" } },
    { tool: "shell", input: { command: "npm run typecheck", description: "Check types" } },
    { tool: "subagent", input: { description: `Find the callers of ${id}`, prompt: "", agent: "explore" } },
    { tool: "webfetch", input: { url: "https://opencode.ai/docs/plugins/" } },
  ];
  return calls[Math.floor(Math.random() * calls.length)]!;
}

const tool = (c: Call): SessionEvent => ({ kind: "tool", ...c });
const working = (root: string, id: string, said: string) => record(root, id, { kind: "working" }, said);

const ASKS: Call[] = [
  { tool: "shell", input: { command: "npm install", description: "Install the new dependency" } },
  { tool: "shell", input: { command: "git push -u origin HEAD", description: "Push the branch" } },
  { tool: "shell", input: { command: "psql -f migrate.sql", description: "Run the migration on the dev database" } },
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
/** A brief in the shape the planning step writes: plain words first, then what to build, what it owns and when it is done. */
const brief = (p: SamplePlan["pieces"][number]) => {
  if (p.kind === "head") return undefined;
  const name = p.title.toLowerCase();
  if (p.mode === "discuss") {
    return [
      `Settles ${name} with you, so the build pieces have a decision to follow.`,
      "",
      "### Build",
      "- Agree the open questions with the user.",
      `- Write the decision to \`docs/${p.id}.md\`.`,
      "",
      "### Owns",
      `- \`docs/${p.id}.md\``,
      "",
      "### Done when",
      "- The user has agreed it and it is written down.",
    ].join("\n");
  }
  return [
    `Adds ${p.title} behind the existing public API.`,
    "",
    "### Build",
    `- \`src/${p.id}/index.ts\`, the module itself.`,
    "- Tests for each new path:",
    "  - the happy path",
    "  - each error the module returns",
    "",
    "### Owns",
    `- \`src/${p.id}/\``,
    `- \`test/${p.id}.test.ts\``,
    "",
    "### Done when",
    "- `npm test` passes.",
  ].join("\n");
};
const summary = (id: string) => `Built ${id} behind the existing interface. Tests cover the happy path and each retry case.`;
const finish = (root: string, id: string) => {
  write(root, id, { type: "assistant", content: [{ type: "text", text: "Done. The suite passes and the summary is in." }] });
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
      working(root, id, prompt(title(root, id)));
      record(root, id, tool(toolCall(root, id)));
      record(root, id, tool(toolCall(root, id)));
    } else if (event === "needs_you") {
      working(root, id, prompt(title(root, id)));
      record(root, id, tool(toolCall(root, id)));
      record(root, id, { kind: "said", text: randomOf(SAYS) });
    } else if (event === "permission") {
      working(root, id, prompt(title(root, id)));
      asksPermission(root, id);
    } else finish(root, id);
  }
}

const title = (root: string, id: string) => load(root).nodes.find((n) => n.id === id)?.title ?? id;

function asksPermission(root: string, id: string): void {
  const ask = randomOf(ASKS);
  record(root, id, tool(ask));
  record(root, id, { kind: "permission", ...ask, action: "shell", resources: [ask.input.command ?? ""] });
}

/** What a pretend session does next from each status, with weights. Queued pieces start only when ready. */
type Step = { weight: number; say: string; run: (root: string, id: string) => void };
const NEXT: Record<Exclude<Status, "done">, Step[]> = {
  queued: [{ weight: 1, say: "launched, building", run: (r, id) => working(r, id, prompt(title(r, id))) }],
  building: [
    { weight: 8, say: "runs a tool", run: (r, id) => record(r, id, tool(toolCall(r, id))) },
    { weight: 2, say: "asks permission", run: asksPermission },
    {
      weight: 2,
      say: "ends its turn, waiting for you",
      run: (r, id) => record(r, id, { kind: "said", text: randomOf(SAYS) }),
    },
    { weight: 2, say: "done", run: finish },
  ],
  needs_you: [
    { weight: 1, say: "you answered, building again", run: (r, id) => working(r, id, randomOf(REPLIES)) },
  ],
  checking: [{ weight: 1, say: "its check passed", run: finish }],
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

ENV = { ...ENV, PATH: `${installStub(root)}${delimiter}${ENV.PATH ?? ""}` };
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
