#!/usr/bin/env node
import { Command } from "commander";
import { HookPayload, applyMark } from "./hooks.js";
import {
  type Graph,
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
import * as store from "./store.js";

const now = () => new Date().toISOString();
const repo = () => store.findRepoRoot(process.cwd());

/** Runs a graph command: any refusal becomes one line on stderr and exit 1. */
function command<A extends unknown[]>(fn: (...args: A) => void): (...args: A) => void {
  return (...args) => {
    try {
      fn(...args);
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
  .description("add a node; threads start queued")
  .action(
    command((id: string, opts: { title: string; kind: string; mode?: string; parent?: string }) => {
      const node = newNode({ id, ...opts }, now());
      store.update(repo(), (g) => addNode(g, node));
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
