#!/usr/bin/env node
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { Command } from "commander";
import openBrowser from "open";
import { z } from "zod";
import { HookPayload, applyMark } from "./hooks.js";
import { launch } from "./launch.js";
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
} from "./schema.js";
import { serverPort, serverUrl, startServer } from "./server.js";
import * as store from "./store.js";

const now = () => new Date().toISOString();
const repo = () => store.findRepoRoot(process.cwd());

/** Runs a command: any refusal becomes one line on stderr and exit 1. */
function command<A extends unknown[]>(fn: (...args: A) => void | Promise<void>): (...args: A) => Promise<void> {
  return async (...args) => {
    try {
      await fn(...args);
    } catch (err) {
      console.error(`agent-tree: ${err instanceof Error ? err.message : String(err)}`);
      process.exitCode = 1;
    }
  };
}

const program = new Command("agent-tree").description("A live graph of a feature's planned work.");

program
  .command("init")
  .argument("<feature>", "the feature this graph plans")
  .description("create .agent-tree/graph.json")
  .action(command((feature: string) => void store.init(repo(), feature)));

program
  .command("add")
  .argument("<id>", "node id, also the session and worktree name")
  .requiredOption("--title <title>", "shown on the node")
  .option("--kind <kind>", "head or thread", "thread")
  .option("--mode <mode>", "discuss or build (threads only)")
  .option("--parent <id>", "the head this node belongs to")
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
  .action(command((id: string) => console.log(launch(repo(), parseNodeId(id), process.env))));

program
  .command("done")
  .argument("<id>")
  .description("mark a thread done")
  .action(
    command((id: string) => {
      const nodeId = parseNodeId(id);
      store.update(repo(), (g) => markDone(g, nodeId, now()));
    }),
  );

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
      console.log(`agent-tree: serving ${root} at ${url}`);
    }),
  );

program
  .command("open")
  .description("open the viewer, starting serve in the background if it is not running")
  .action(command(openViewer));

const Health = z.object({ ok: z.literal(true), root: z.string() });

/** What answers on the port: nothing, an agent-tree server for some repo, or something else. */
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
  if (found.state === "down") throw new Error(`agent-tree serve did not start on port ${port}`);
  if (found.state === "foreign") throw new Error(`port ${port} is in use by something else; set AGENT_TREE_PORT to use another port`);
  if (found.root !== root) {
    throw new Error(`port ${port} is serving ${found.root}, not ${root}; stop that server or set AGENT_TREE_PORT`);
  }
  // $BROWSER, when set, names the browser to use. Tests point it at a stub.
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
  .action(async (status?: string) => {
    // Hooks fire in every session, in the graph or not. mark always exits 0 and is silent
    // unless the hook wiring itself is wrong.
    try {
      await mark(status);
    } catch {
      // no repo, no graph, bad payload, lock timeout: none of these may break a session
    }
    process.exitCode = 0;
  });

async function mark(statusArg: string | undefined): Promise<void> {
  const status = MarkStatus.safeParse(statusArg);
  if (!status.success) {
    console.error(`agent-tree mark: expected building or needs_you, got ${statusArg ?? "nothing"}`);
    return;
  }
  if (process.stdin.isTTY) return;
  let input = "";
  for await (const chunk of process.stdin) input += chunk;
  const payload = HookPayload.safeParse(JSON.parse(input));
  if (!payload.success) return;
  const root = repo();
  store.update(root, (g) => applyMark(g, root, payload.data, status.data, now()));
}

function render(graph: Graph): string {
  const lines = [graph.feature];
  const walk = (parent: string | null, depth: number) => {
    for (const n of graph.nodes.filter((x) => x.parent === parent)) {
      lines.push("  ".repeat(depth) + describe(graph, n));
      if (n.kind === "head") walk(n.id, depth + 1);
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
    if (isReady(graph, n.id)) parts.push("ready");
  }
  parts.push(`unblocks ${unblocks(graph, n.id)}`);
  if (n.depends_on.length > 0) parts.push(`after ${n.depends_on.join(", ")}`);
  return parts.join("  ");
}

await program.parseAsync();
