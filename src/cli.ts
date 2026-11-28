#!/usr/bin/env node
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { Command } from "commander";
import openBrowser from "open";
import { z } from "zod";
import { Recorded, applyMark, record } from "./hooks.js";
import { findSession, goto, planCommands } from "./goto.js";
import { launch } from "./launch.js";
import { pump, queueBuilds, queueSummary, unqueueBuild } from "./queue.js";
import { tellWaiting } from "./rollup.js";
import {
  type Graph,
  GraphError,
  type Node,
  OpenIn,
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
import { DEFAULT_PORT, serverPort, serverUrl, startServer } from "./server.js";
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

/** Exits 0 on any error: the plugin that runs it has no one to show an error to. */
function neverFail<A extends unknown[]>(fn: (...args: A) => Promise<void>): (...args: A) => Promise<void> {
  return async (...args) => {
    try {
      await fn(...args);
    } catch {}
    process.exitCode = 0;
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
  .option("--brief <text>", "what the piece does and which files it owns, in markdown; - reads it from stdin. launch puts it in the prompt")
  .description("add a node; threads start queued")
  .action(
    command(async (id: string, opts: { title: string; kind: string; mode?: string; parent?: string; brief?: string }) => {
      const { brief: given, ...fields } = opts;
      const brief = given === "-" ? await readStdin() : given;
      if (brief !== undefined && brief.trim() === "") throw new GraphError("--brief needs text");
      const node = newNode({ id, ...fields }, now());
      const root = repo();
      store.update(root, (g) => addNode(g, node));
      if (brief !== undefined) store.writeBrief(root, node.id, brief);
    }),
  );

program
  .command("brief")
  .argument("<id>")
  .option("--set", "replace the brief with the markdown on stdin")
  .description("print a piece's brief, or replace it with --set")
  .action(
    command(async (id: string, opts: { set?: boolean }) => {
      const nodeId = parseNodeId(id);
      const root = repo();
      const node = store.load(root).nodes.find((n) => n.id === nodeId);
      if (!node) throw new GraphError(`unknown id "${nodeId}"`);
      if (!opts.set) {
        const brief = store.readBrief(root, nodeId);
        if (brief === null) throw new GraphError(`"${nodeId}" has no brief`);
        return void console.log(brief);
      }
      if (node.kind === "thread" && node.status !== "queued") throw new GraphError(`"${nodeId}" has started; its session already has its brief`);
      const text = await readStdin();
      if (text.trim() === "") throw new GraphError("--set needs the brief on stdin");
      store.writeBrief(root, nodeId, text);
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
  .description("start the OpenCode session for a ready thread in its own worktree: build in the background, discuss also in a tmux window")
  .action(command(async (id: string) => console.log(await launch(repo(), parseNodeId(id), process.env))));

program
  .command("goto")
  .argument("<id>", "a thread whose session is running")
  .option("--print", "print the commands that bring the session up in a terminal instead of running them")
  .option("--in <where>", "terminal (the OpenCode TUI) or desktop (OpenCode Desktop)", "terminal")
  .description("bring up a thread's session: in a terminal running the OpenCode TUI, or as a tab in OpenCode Desktop")
  .action(
    command(async (id: string, opts: { print?: boolean; in: string }) => {
      const root = repo();
      const nodeId = parseNodeId(id);
      const where = OpenIn.safeParse(opts.in);
      if (!where.success) throw new GraphError(`--in must be terminal or desktop, not "${opts.in}"`);
      if (where.data === "desktop") {
        if (opts.print) throw new GraphError("--print shows terminal commands; it does not go with --in desktop");
        const r = await goto(root, nodeId, process.env, "desktop");
        if ("note" in r) console.log(`atree: ${r.note}`);
        return;
      }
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
      // The piece is done whatever happens next: a failed tell or pump must not fail done, or a retry would be refused as already done.
      try {
        const told = await tellWaiting(root, process.env);
        for (const line of told.lines) console.log(line);
        for (const error of told.errors) console.error(error);
      } catch (err) {
        console.error(`atree: ${nodeId} is done, but the sessions that wait on it could not be told: ${err instanceof Error ? err.message : String(err)}`);
      }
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

/** How many ports past the first `open` tries before it gives up, when ATREE_PORT does not pin one. */
const PORT_TRIES = 20;

/** The first port `open` tries: ATREE_PORT_BASE, else 4317. */
function portBase(): number {
  const raw = process.env.ATREE_PORT_BASE;
  if (raw === undefined || raw === "") return DEFAULT_PORT;
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1 || port + PORT_TRIES - 1 > 65_535) throw new Error(`ATREE_PORT_BASE is not a port: ${raw}`);
  return port;
}

/**
 * Finds this repo's viewer, or starts one. With ATREE_PORT set, only that port is used. Otherwise each repo gets its
 * own: the first port from 4317 up that already serves this repo, else the first free one.
 */
async function openViewer(): Promise<void> {
  const root = repo();
  const pinned = process.env.ATREE_PORT !== undefined && process.env.ATREE_PORT !== "";
  const base = portBase();
  const candidates = pinned ? [serverPort()] : Array.from({ length: PORT_TRIES }, (_, i) => base + i);
  const looks = await Promise.all(candidates.map(async (port) => ({ port, found: await probe(serverUrl(port)) })));
  const mine = looks.find((l) => l.found.state === "up" && l.found.root === root);
  let port = mine?.port;
  if (port === undefined) {
    const free = looks.find((l) => l.found.state === "down");
    if (free === undefined) {
      const only = looks[0]!;
      if (pinned && only.found.state === "foreign") throw new Error(`port ${only.port} is in use by something else; set ATREE_PORT to use another port`);
      if (pinned && only.found.state === "up") {
        throw new Error(`port ${only.port} is serving ${only.found.root}, not ${root}; stop that server or set ATREE_PORT`);
      }
      throw new Error(`ports ${base}-${base + PORT_TRIES - 1} are all in use; set ATREE_PORT to a free port`);
    }
    port = free.port;
    spawn(process.execPath, [fileURLToPath(import.meta.url), "serve"], {
      cwd: root,
      detached: true,
      stdio: "ignore",
      env: { ...process.env, ATREE_PORT: String(port) },
    }).unref();
    let found = await probe(serverUrl(port));
    const deadline = Date.now() + 5000;
    while (found.state === "down" && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 100));
      found = await probe(serverUrl(port));
    }
    if (found.state === "down") throw new Error(`atree serve did not start on port ${port}`);
    if (found.state === "foreign" || found.root !== root) throw new Error(`port ${port} was taken while atree serve started; run atree open again`);
  }
  const url = serverUrl(port);
  const browser = process.env.BROWSER;
  await openBrowser(url, browser ? { app: { name: browser } } : {});
  console.log(url);
}

program
  .command("record")
  .description("plugin entry point: read a session event on stdin and update the matching thread's status and activity")
  .allowExcessArguments()
  .allowUnknownOption()
  .action(neverFail(recordEvent));

/** The plugin runs one record at a time per location, in the order the service sent the events. */
async function recordEvent(): Promise<void> {
  const r = Recorded.safeParse(JSON.parse(await readStdin()));
  if (!r.success) return;
  // The plugin runs record from the session's own location, so the repo is found as for any other command.
  const root = repo();
  const found = record(root, store.load(root), r.data);
  if (found === null) return;
  const { status, thread, activity } = found;
  if (status !== null) store.update(root, (g) => applyMark(g, root, { session_id: r.data.session_id, cwd: r.data.cwd }, status, r.data.at));
  store.writeActivity(root, thread.id, activity);
}

/** The plugin pipes its record in. On a terminal there is none, so this returns "" rather than wait. */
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
