import type { Command } from "commander";
import { queueSummary } from "../queue.js";
import {
  type Graph,
  GraphError,
  type Node,
  addDependency,
  addNode,
  headStatus,
  isDone,
  isReady,
  newNode,
  parseNodeId,
  unblocks,
  waitingInQueue,
} from "../schema.js";
import * as store from "../store.js";
import { initPlan } from "./config.js";
import { command, now, readStdin, repo } from "./shared.js";

export function register(program: Command): void {
  program
    .command("init")
    .argument("<feature>", "the feature this graph plans")
    .description("create .atree/graph.json and cut the feature branch, atree-feature/<slug>, from HEAD")
    .action(command(async (feature: string) => void console.log(await initPlan(repo(), feature, process.env))));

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
    .command("status")
    .description("print the graph")
    .action(command(() => void process.stdout.write(render(store.load(repo())))));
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
