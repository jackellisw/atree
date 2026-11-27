import { type Launch, claim, release, start } from "./launch.js";
import { type Graph, GraphError, type NodeId, isReady } from "./schema.js";
import * as store from "./store.js";

const queueOf = (graph: Graph): NodeId[] => graph.build_queue ?? [];
const maxBuilds = (graph: Graph): number => graph.max_builds ?? 1;

/** Discuss pieces need the user, so only build pieces hold a build slot. */
const runningBuilds = (graph: Graph): number =>
  graph.nodes.filter((n) => n.kind === "thread" && n.mode === "build" && (n.status === "building" || n.status === "needs_you")).length;

/** Appends to the build queue every queued thread for "all", else each id, which must name a queued thread. */
export function queueBuilds(graph: Graph, ids: NodeId[] | "all"): Graph {
  const queue = queueOf(graph);
  if (ids !== "all") {
    for (const id of ids) {
      const n = graph.nodes.find((x) => x.id === id);
      if (!n) throw new GraphError(`unknown id "${id}"`);
      if (n.kind === "head") throw new GraphError(`"${id}" is a head; build its threads instead`);
      if (n.status !== "queued") throw new GraphError(`"${id}" is ${n.status}; only a queued thread can wait in the build queue`);
    }
  }
  const wanted = ids === "all" ? graph.nodes.flatMap((n) => (n.kind === "thread" && n.status === "queued" ? [n.id] : [])) : ids;
  const added = [...new Set(wanted)].filter((id) => !queue.includes(id));
  return added.length === 0 ? graph : { ...graph, build_queue: [...queue, ...added] };
}

export function unqueueBuild(graph: Graph, id: NodeId): Graph {
  if (!graph.nodes.some((n) => n.id === id)) throw new GraphError(`unknown id "${id}"`);
  const queue = queueOf(graph);
  return queue.includes(id) ? { ...graph, build_queue: queue.filter((x) => x !== id) } : graph;
}

/**
 * Claims, in queue order, each queued piece that is ready, while a build slot is free for a build piece.
 * Drops an entry that is no longer a queued thread: it was started by hand or finished while it waited.
 */
function takeFromQueue(root: string, graph: Graph): { graph: Graph; launches: Launch[] } {
  if (queueOf(graph).length === 0) return { graph, launches: [] };
  let free = maxBuilds(graph) - runningBuilds(graph);
  let next = graph;
  const launches: Launch[] = [];
  const waiting: NodeId[] = [];
  for (const id of queueOf(graph)) {
    const n = next.nodes.find((x) => x.id === id);
    if (n?.kind !== "thread" || n.status !== "queued") continue;
    if (!isReady(next, id) || (n.mode === "build" && free <= 0)) {
      waiting.push(id);
      continue;
    }
    const claimed = claim(root, next, id);
    next = claimed.graph;
    launches.push(claimed.launch);
    if (n.mode === "build") free--;
  }
  return { graph: { ...next, build_queue: waiting }, launches };
}

/** Starts what the build queue can start now. Run after anything that can free a slot or ready a piece. */
export function pump(root: string, env: NodeJS.ProcessEnv): { lines: string[]; errors: string[] } {
  let launches: Launch[] = [];
  let graph = store.update(root, (g) => {
    const taken = takeFromQueue(root, g);
    launches = taken.launches;
    return taken.graph;
  });
  const lines: string[] = [];
  const errors: string[] = [];
  const failed: Launch[] = [];
  for (const plan of launches) {
    try {
      lines.push(start(root, plan, env, " (build queue)"));
    } catch (err) {
      failed.push(plan);
      errors.push(`atree: could not start ${plan.id}: ${err instanceof Error ? err.message : String(err)}; it is back at the front of the build queue`);
    }
  }
  if (failed.length > 0) graph = release(root, failed, true);
  const summary = queueSummary(graph);
  if (summary !== null) lines.push(`atree: ${summary}`);
  return { lines, errors };
}

export function queueSummary(graph: Graph): string | null {
  const queue = queueOf(graph);
  if (queue.length === 0) return null;
  return `build queue: ${queue.join(", ")}; ${runningBuilds(graph)} of ${maxBuilds(graph)} builds running`;
}
