import { type Launch, claim, release, start } from "./launch.js";
import { type Graph, GraphError, type NodeId, isDone, isReady, waitingInQueue } from "./schema.js";
import * as store from "./store.js";

const queueOf = (graph: Graph): NodeId[] => graph.build_queue ?? [];
const maxBuilds = (graph: Graph): number => graph.max_builds ?? 1;

/**
 * Discuss pieces need the user, so only build pieces hold a build slot. A build piece that split itself and waits on
 * its own children holds none: its children would otherwise wait for its slot while it waits for them.
 */
const runningBuilds = (graph: Graph): number =>
  graph.nodes.filter(
    (n) =>
      n.kind === "thread" &&
      n.mode === "build" &&
      (n.status === "building" || n.status === "needs_you") &&
      !graph.nodes.some((c) => c.parent === n.id && !isDone(graph, c.id)),
  ).length;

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
  if (!queue.includes(id)) throw new GraphError(`"${id}" is not in the build queue`);
  return { ...graph, build_queue: queue.filter((x) => x !== id) };
}

/**
 * Claims, in queue order, each queued piece that is ready, while a build slot is free for a build piece.
 * Drops an entry that is no longer a queued thread: it was started by hand or finished while it waited.
 */
function takeFromQueue(root: string, graph: Graph, skip: ReadonlySet<NodeId>): { graph: Graph; launches: Launch[] } {
  if (queueOf(graph).length === 0) return { graph, launches: [] };
  let free = maxBuilds(graph) - runningBuilds(graph);
  let next = graph;
  const launches: Launch[] = [];
  const waiting: NodeId[] = [];
  for (const id of queueOf(graph)) {
    const n = next.nodes.find((x) => x.id === id);
    if (n?.kind !== "thread" || n.status !== "queued") continue;
    if (skip.has(id) || !isReady(next, id) || (n.mode === "build" && free <= 0)) {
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
export async function pump(root: string, env: NodeJS.ProcessEnv): Promise<{ lines: string[]; errors: string[] }> {
  const lines: string[] = [];
  const errors: string[] = [];
  // A piece that failed to start is not tried again in this pump, so the slot it freed goes to the next ready piece.
  const failedIds = new Set<NodeId>();
  let graph: Graph;
  for (;;) {
    let launches: Launch[] = [];
    graph = store.update(root, (g) => {
      const taken = takeFromQueue(root, g, failedIds);
      launches = taken.launches;
      return taken.graph;
    });
    if (launches.length === 0) break;
    const failed: Launch[] = [];
    const why = new Map<NodeId, string>();
    for (const plan of launches) {
      try {
        lines.push(await start(root, plan, env, " (build queue)"));
      } catch (err) {
        failed.push(plan);
        why.set(plan.id, err instanceof Error ? err.message : String(err));
      }
    }
    if (failed.length === 0) break;
    const back = release(root, failed, true);
    graph = back.graph;
    for (const plan of failed) {
      failedIds.add(plan.id);
      const where = back.released.includes(plan.id) ? "it is back at the end of the build queue; atree pump tries again" : "its session started anyway";
      errors.push(`atree: could not start ${plan.id}: ${why.get(plan.id) ?? ""}; ${where}`);
    }
  }
  const summary = queueSummary(graph);
  if (summary !== null) lines.push(`atree: ${summary}`);
  return { lines, errors };
}

export function queueSummary(graph: Graph): string | null {
  const queue = waitingInQueue(graph);
  if (queue.length === 0) return null;
  return `build queue: ${queue.join(", ")}; ${runningBuilds(graph)} of ${maxBuilds(graph)} builds running`;
}
