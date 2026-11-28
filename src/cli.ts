#!/usr/bin/env node
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { Command } from "commander";
import openBrowser from "open";
import { z } from "zod";
import { ActivityPayload, HookPayload, activityFor, applyMark, findThread } from "./hooks.js";
import { findSession, goto, planCommands } from "./goto.js";
import { launch } from "./launch.js";
import { pump, queueBuilds, queueSummary, unqueueBuild } from "./queue.js";
import { awaitRollUp, rollUp } from "./rollup.js";
import {
  type Graph,
  GraphError,
  MarkStatus,
  type Node,
  addDependency,
  addNode,
  headStatus,
  isDone,
  isReady,
  markDone,
  newNode,
  parseNodeId,
  unblocks,
  waitingInQueue,
} from "./schema.js";
import { serverPort, serverUrl, startServer } from "./server.js";
import * as store from "./store.js";

const now = () => new Date().toISOString();
const repo = () => store.findRepoRoot(process.cwd());

function command<A extends unknown[]>(fn: (...args: A) => void | Promise<void>): (...args: A) => Promise<void> {
  return async (...args) => {
    try {
      await fn(...args);
    } catch (err) {
      console.error(`atree: ${err instanceof Error ? err.message : String(err)}`);
      process.exitCode = 1;
    }
  };
}

/** Exits 0 on any error. A hook may return 2, which wakes the session when the hook runs with asyncRewake. */
function neverFailAHook<A extends unknown[]>(fn: (...args: A) => Promise<void | 2>): (...args: A) => Promise<void> {
  return async (...args) => {
    let code = 0;
    try {
      code = (await fn(...args)) ?? 0;
    } catch {}
    process.exitCode = code;
  };
}

const program = new Command("atree").description("A live graph of a feature's planned work.");

program
  .command("init")
  .argument("<feature>", "the feature this graph plans")
  .description("create .atree/graph.json")
  .action(command((feature: string) => void store.init(repo(), feature)));

program
  .command("add")
  .argument("<id>", "node id, also the session and worktree name")
  .requiredOption("--title <title>", "shown on the node")
  .option("--kind <kind>", "head or thread", "thread")
  .option("--mode <mode>", "discuss or build (threads only)")
  .option("--parent <id>", "the head or thread this node belongs to; a thread waits on its children")
  .option("--brief <text>", "what the piece does and which files it owns; launch puts it in the prompt")
  .description("add a node; threads start queued")
  .action(
    command((id: string, opts: { title: string; kind: string; mode?: string; parent?: string; brief?: string }) => {
      const { brief, ...fields } = opts;
      if (brief !== undefined && brief.trim() === "") throw new GraphError("--brief needs text");
      const node = newNode({ id, ...fields }, now());
      const root = repo();
      store.update(root, (g) => addNode(g, node));
      if (brief !== undefined) store.writeBrief(root, node.id, brief);
    }),
  );

program
  .command("depends")
  .argument("<id>")
  .argument("<on-id>")
  .description("make <id> wait on <on-id>; refuses cycles")
  .action(
    command((id: string, on: string) => {
      const [a, b] = [parseNodeId(id), parseNodeId(on)];
      store.update(repo(), (g) => addDependency(g, a, b, now()));
    }),
  );

program
  .command("launch")
  .argument("<id>", "a ready thread")
  .description("start the Claude Code session for a ready thread: discuss in a tmux window, build with claude --bg")
  .action(command(async (id: string) => console.log(await launch(repo(), parseNodeId(id), process.env))));

program
  .command("goto")
  .argument("<id>", "a thread whose session is running")
  .option("--print", "print the commands that bring the session up instead of running them")
  .description("bring up a thread's live session: focus the window it runs in, or open it in a new terminal")
  .action(
    command(async (id: string, opts: { print?: boolean }) => {
      const root = repo();
      const nodeId = parseNodeId(id);
      if (opts.print) {
        const plan = await findSession(root, nodeId, process.env);
        for (const line of planCommands(plan)) console.log(line);
        if ("outcome" in plan) console.error(`atree: ${plan.outcome.note}`);
        return;
      }
      const r = await goto(root, nodeId, process.env);
      if (r.result === "focused" || r.result === "found") return console.log(`atree: ${r.note}`);
      if (r.result === "opened") return console.log(`atree: opened a terminal on ${id}: ${r.command}`);
      console.log(r.command);
      console.error('atree: no terminal to open it in. Run the command above, or set ATREE_TERMINAL to a prefix such as "ghostty -e"');
      process.exitCode = 2;
    }),
  );

program
  .command("done")
  .argument("<id>")
  .option("--summary <text>", "what the piece decided or built; it reaches the pieces that wait on this one")
  .description("mark a thread done")
  .action(
    command(async (id: string, opts: { summary?: string }) => {
      const nodeId = parseNodeId(id);
      if (opts.summary !== undefined && opts.summary.trim() === "") throw new GraphError("--summary needs text");
      const root = repo();
      const summary = opts.summary;
      store.update(root, (g) => {
        const next = markDone(g, nodeId, now());
        if (summary === undefined) return next;
        // Sessions already told this piece is done would never hear a later summary, so it comes with the first done only.
        if (next === g) throw new GraphError(`"${nodeId}" is already done; give --summary with the first done`);
        // Written under the graph lock, before the piece turns done, so whoever sees it done can read what it decided.
        store.writeSummary(root, nodeId, summary);
        return next;
      });
      // The piece is done whatever happens next: a failed pump must not fail done, or a retry would be refused as already done.
      try {
        await printPump(root);
      } catch (err) {
        console.error(`atree: ${nodeId} is done, but the build queue could not start the next piece: ${err instanceof Error ? err.message : String(err)}; run atree pump`);
      }
    }),
  );

program
  .command("build")
  .argument("[ids...]", "queued threads, in the order they should start")
  .option("--all", "every queued thread, in graph order")
  .option("--max <n>", "how many build pieces may run at once (default 1); discuss pieces never wait for a slot")
  .description("queue threads to start as soon as their blockers are done and a build slot is free")
  .action(
    command(async (ids: string[], opts: { all?: boolean; max?: string }) => {
      if (ids.length > 0 && opts.all) throw new GraphError("give ids or --all, not both");
      if (ids.length === 0 && !opts.all && opts.max === undefined) throw new GraphError("name the threads to build, or pass --all");
      const max = opts.max === undefined ? undefined : Number(opts.max);
      if (max !== undefined && !(Number.isInteger(max) && max >= 1)) throw new GraphError(`--max needs a whole number of 1 or more, not "${opts.max}"`);
      const nodeIds = ids.map(parseNodeId);
      const root = repo();
      store.update(root, (g) => {
        const next = queueBuilds(g, opts.all ? "all" : nodeIds);
        return max === undefined ? next : { ...next, max_builds: max };
      });
      if (!(await printPump(root))) process.exitCode = 1;
    }),
  );

program
  .command("unbuild")
  .argument("<id>")
  .description("take a thread out of the build queue")
  .action(
    command(async (id: string) => {
      const nodeId = parseNodeId(id);
      const root = repo();
      store.update(root, (g) => unqueueBuild(g, nodeId));
      if (!(await printPump(root))) process.exitCode = 1;
    }),
  );

program
  .command("pump")
  .description("start what the build queue can start now; build, unbuild and done already do this")
  .action(
    command(async () => {
      if (!(await printPump(repo()))) process.exitCode = 1;
    }),
  );

/** Runs the build queue's pump and prints what it did. False when a piece failed to start. */
async function printPump(root: string): Promise<boolean> {
  const { lines, errors } = await pump(root, process.env);
  for (const line of lines) console.log(line);
  for (const error of errors) console.error(error);
  return errors.length === 0;
}

program
  .command("status")
  .description("print the graph")
  .action(command(() => void process.stdout.write(render(store.load(repo())))));

program
  .command("serve")
  .description("serve the viewer for this repo's graph and push changes as they happen")
  .action(
    command(async () => {
      const root = repo();
      const url = await startServer({ root, port: serverPort(), webDir: fileURLToPath(new URL("./web/", import.meta.url)) });
      console.log(`atree: serving ${root} at ${url}`);
    }),
  );

program
  .command("open")
  .description("open the viewer, starting serve in the background if it is not running")
  .action(command(openViewer));

const Health = z.object({ ok: z.literal(true), root: z.string() });

async function probe(url: string): Promise<{ state: "down" } | { state: "up"; root: string } | { state: "foreign" }> {
  let body: unknown;
  try {
    const res = await fetch(new URL("health", url), { signal: AbortSignal.timeout(500) });
    body = await res.json();
  } catch (err) {
    return err instanceof SyntaxError ? { state: "foreign" } : { state: "down" };
  }
  const health = Health.safeParse(body);
  return health.success ? { state: "up", root: health.data.root } : { state: "foreign" };
}

async function openViewer(): Promise<void> {
  const root = repo();
  const port = serverPort();
  const url = serverUrl(port);
  let found = await probe(url);
  if (found.state === "down") {
    spawn(process.execPath, [fileURLToPath(import.meta.url), "serve"], { cwd: root, detached: true, stdio: "ignore" }).unref();
    const deadline = Date.now() + 5000;
    while (found.state === "down" && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 100));
      found = await probe(url);
    }
  }
  if (found.state === "down") throw new Error(`atree serve did not start on port ${port}`);
  if (found.state === "foreign") throw new Error(`port ${port} is in use by something else; set ATREE_PORT to use another port`);
  if (found.root !== root) {
    throw new Error(`port ${port} is serving ${found.root}, not ${root}; stop that server or set ATREE_PORT`);
  }
  const browser = process.env.BROWSER;
  await openBrowser(url, browser ? { app: { name: browser } } : {});
  console.log(url);
}

program
  .command("mark")
  // Declared optional so a missing status cannot make commander exit 1 inside a hook.
  .argument("[status]", "building or needs_you, as plugin/hooks/hooks.json passes it")
  .description("hook entry point: read a hook payload on stdin and update the matching node")
  .allowExcessArguments()
  .allowUnknownOption()
  .action(neverFailAHook(mark));

async function mark(statusArg: string | undefined): Promise<void> {
  const status = MarkStatus.safeParse(statusArg);
  if (!status.success) {
    console.error(`atree mark: expected building or needs_you, got ${statusArg ?? "nothing"}`);
    return;
  }
  const payload = HookPayload.safeParse(JSON.parse(await readStdin()));
  if (!payload.success) return;
  const root = repo();
  store.update(root, (g) => applyMark(g, root, payload.data, status.data, now()));
}

program
  .command("activity")
  .description("hook entry point: read a hook payload on stdin and record what the matching thread's session is doing")
  .allowExcessArguments()
  .allowUnknownOption()
  .action(neverFailAHook(activity));

/** Reads the graph but never writes it: activity lives in its own file per thread, and mark owns session_id. */
async function activity(): Promise<void> {
  const payload = ActivityPayload.safeParse(JSON.parse(await readStdin()));
  if (!payload.success) return;
  const root = repo();
  const thread = findThread(store.load(root), root, payload.data);
  if (!thread) return;
  // Claude Code starts a hook process as its event fires, so the process's start time orders the events.
  const startedAt = new Date(performance.timeOrigin).toISOString();
  store.writeActivity(root, thread.id, activityFor(payload.data, root, thread, startedAt));
}

program
  .command("context")
  .description("hook entry point: read a UserPromptSubmit payload on stdin and print what finished since the session last heard")
  .allowExcessArguments()
  .allowUnknownOption()
  .action(
    neverFailAHook(async () => {
      const payload = HookPayload.safeParse(JSON.parse(await readStdin()));
      if (payload.success) process.stdout.write(rollUp(repo(), payload.data));
    }),
  );

program
  .command("await-rollup")
  .description("hook entry point: read a Stop payload on stdin, wait until a piece the session waits on finishes, then print it and exit 2")
  .allowExcessArguments()
  .allowUnknownOption()
  .action(
    neverFailAHook(async () => {
      const payload = HookPayload.safeParse(JSON.parse(await readStdin()));
      if (!payload.success) return;
      const text = await awaitRollUp(repo(), payload.data);
      if (text === null) return;
      process.stderr.write(text);
      return 2;
    }),
  );

/** A hook pipes its payload in. On a terminal there is none, so this returns "" rather than wait. */
async function readStdin(): Promise<string> {
  if (process.stdin.isTTY) return "";
  let input = "";
  for await (const chunk of process.stdin) input += chunk;
  return input;
}

function render(graph: Graph): string {
  const queue = queueSummary(graph);
  const lines = [graph.feature, ...(queue === null ? [] : [queue])];
  const walk = (parent: string | null, depth: number) => {
    for (const n of graph.nodes.filter((x) => x.parent === parent)) {
      lines.push("  ".repeat(depth) + describe(graph, n));
      walk(n.id, depth + 1);
    }
  };
  walk(null, 0);
  return lines.join("\n") + "\n";
}

function describe(graph: Graph, n: Node): string {
  const parts = [n.id, n.title];
  if (n.kind === "head") {
    const { done, total } = headStatus(graph, n.id);
    parts.push(isDone(graph, n.id) ? "Done" : `Waiting ${done}/${total}`);
  } else {
    parts.push(n.status);
    const children = graph.nodes.filter((c) => c.parent === n.id);
    if (children.length > 0) parts.push(`${children.filter((c) => isDone(graph, c.id)).length}/${children.length} pieces done`);
    if (isReady(graph, n.id)) parts.push("ready");
    const place = waitingInQueue(graph).indexOf(n.id);
    if (n.status === "queued" && place !== -1) parts.push(`in build queue #${place + 1}`);
  }
  parts.push(`unblocks ${unblocks(graph, n.id)}`);
  if (n.depends_on.length > 0) parts.push(`after ${n.depends_on.join(", ")}`);
  return parts.join("  ");
}

await program.parseAsync();
