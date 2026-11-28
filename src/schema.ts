import { z } from "zod";

export const NodeId = z
  .string()
  .regex(/^[a-z0-9][a-z0-9-]*$/, "ids are lowercase slugs: letters, digits and hyphens")
  .brand<"NodeId">();
export type NodeId = z.infer<typeof NodeId>;

/** An OpenCode session id such as `ses_ddd4f2b77ffefMt6PVS0Squ51a`. Graphs written for Claude Code hold UUIDs, which still parse. */
export const SessionId = z
  .string()
  .regex(/^(ses_[A-Za-z0-9]+|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/, "an OpenCode session id, ses_ then letters and digits")
  .brand<"SessionId">();
export type SessionId = z.infer<typeof SessionId>;

export const Status = z.enum(["queued", "building", "needs_you", "done"]);
export type Status = z.infer<typeof Status>;

export const MarkStatus = Status.extract(["building", "needs_you"]);
export type MarkStatus = z.infer<typeof MarkStatus>;

export const Mode = z.enum(["discuss", "build"]);

const common = {
  id: NodeId,
  title: z.string().min(1),
  parent: NodeId.nullable(),
  depends_on: z.array(NodeId),
  updated_at: z.iso.datetime(),
};

const HeadNode = z.object({ ...common, kind: z.literal("head") });
const ThreadNode = z.object({
  ...common,
  kind: z.literal("thread"),
  mode: Mode,
  session_id: SessionId.nullable(),
  status: Status,
});

export const Node = z.discriminatedUnion("kind", [HeadNode, ThreadNode]);
export type Node = z.infer<typeof Node>;
export type Thread = z.infer<typeof ThreadNode>;

/**
 * What a thread's session is doing right now: the latest session event only, kept beside the graph in
 * .atree/activity/. The atree plugin writes it from inside the OpenCode service.
 */
export const Activity = z.object({
  session_id: SessionId,
  at: z.iso.datetime(),
  kind: z.enum(["tool", "permission", "said", "working"]),
  text: z.string(),
});
export type Activity = z.infer<typeof Activity>;

/** A thread's activity as /activity and /events send it. */
export const SentActivity = Activity.extend({ id: NodeId });
export type SentActivity = z.infer<typeof SentActivity>;

/** One `event: activity` message on /events: a thread's latest activity, or word that it has none any more. */
export const ActivityMessage = z.union([SentActivity, z.object({ id: NodeId, gone: z.literal(true) })]);
export type ActivityMessage = z.infer<typeof ActivityMessage>;

/** One line of a session's conversation as the viewer shows it: what the user or Claude said, or a tool call in a few words. */
export const TranscriptMessage = z.object({ role: z.enum(["user", "assistant", "tool"]), text: z.string(), at: z.string() });
export type TranscriptMessage = z.infer<typeof TranscriptMessage>;

/** What GET /transcript/<id> answers: the latest messages of the piece's session, oldest first. */
export const Transcript = z.object({ messages: z.array(TranscriptMessage) });
export type Transcript = z.infer<typeof Transcript>;

/** What GET /notes/<id> answers: the piece's brief and its summary, each null when it has none. */
export const Notes = z.object({ brief: z.string().nullable(), summary: z.string().nullable() });
export type Notes = z.infer<typeof Notes>;

/** What POST /goto/<id> answers: a window now focused, a session found but not brought up, a new terminal, or a command to copy. */
export const GotoOutcome = z.discriminatedUnion("result", [
  z.object({ result: z.literal("focused"), window: z.enum(["terminal", "desktop"]), note: z.string() }),
  z.object({ result: z.literal("found"), note: z.string() }),
  z.object({ result: z.literal("opened"), command: z.string() }),
  z.object({ result: z.literal("copy"), command: z.string() }),
]);
export type GotoOutcome = z.infer<typeof GotoOutcome>;

/** Where goto opens a session: a terminal running the OpenCode TUI, or OpenCode Desktop. */
export const OpenIn = z.enum(["terminal", "desktop"]);
export type OpenIn = z.infer<typeof OpenIn>;

export const Graph = z
  .object({
    version: z.literal(1),
    feature: z.string().min(1),
    nodes: z.array(Node),
    /** Threads waiting to start, in order. Absent means empty. */
    build_queue: z.array(NodeId).optional(),
    /** How many build pieces may run at once. Absent means 1. */
    max_builds: z.number().int().min(1).optional(),
  })
  .superRefine((graph, ctx) => {
    for (const message of graphProblems(graph)) ctx.addIssue({ code: "custom", message });
  });
export type Graph = z.infer<typeof Graph>;

export class GraphError extends Error {
  override name = "GraphError";
}

export function parseGraph(raw: unknown): Graph {
  const result = Graph.safeParse(raw);
  if (!result.success) throw new GraphError(describeIssues(result.error));
  return result.data;
}

export function parseNodeId(raw: string): NodeId {
  const result = NodeId.safeParse(raw);
  if (!result.success) throw new GraphError(`invalid id "${raw}": ${describeIssues(result.error)}`);
  return result.data;
}

function describeIssues(error: z.ZodError): string {
  return error.issues
    .map((i) => (i.code === "custom" || i.path.length === 0 ? i.message : `${i.path.join(".")}: ${i.message}`))
    .join("; ");
}

function graphProblems(graph: { nodes: Node[]; build_queue?: NodeId[] | undefined }): string[] {
  const problems: string[] = [];
  const byId = new Map<NodeId, Node>();
  for (const n of graph.nodes) {
    if (byId.has(n.id)) problems.push(`duplicate id "${n.id}"`);
    byId.set(n.id, n);
  }
  const sessions = new Map<SessionId, NodeId>();
  for (const n of graph.nodes) {
    if (n.parent !== null) {
      if (!byId.has(n.parent)) problems.push(`unknown parent "${n.parent}" of "${n.id}"`);
    }
    for (const dep of n.depends_on) {
      if (dep === n.id) problems.push(`"${n.id}" cannot depend on itself`);
      else if (!byId.has(dep)) problems.push(`unknown id "${dep}" in depends_on of "${n.id}"`);
    }
    if (n.kind === "thread" && n.session_id !== null) {
      const other = sessions.get(n.session_id);
      if (other) problems.push(`session ${n.session_id} is on both "${other}" and "${n.id}"`);
      sessions.set(n.session_id, n.id);
    }
  }
  const queued = new Set<NodeId>();
  for (const id of graph.build_queue ?? []) {
    if (queued.has(id)) problems.push(`"${id}" is in build_queue twice`);
    queued.add(id);
    const n = byId.get(id);
    if (!n) problems.push(`unknown id "${id}" in build_queue`);
    else if (n.kind === "head") problems.push(`"${id}" is a head; only threads go in build_queue`);
  }
  if (problems.length > 0) return problems;
  const cycle = findCycle(graph);
  return cycle ? [`cycle: ${cycle.join(" -> ")} (each waits on the next)`] : [];
}

export function waitsOnMap(graph: { nodes: Node[] }): Map<NodeId, NodeId[]> {
  const edges = new Map<NodeId, NodeId[]>(graph.nodes.map((n) => [n.id, [...n.depends_on]]));
  for (const n of graph.nodes) if (n.parent !== null) edges.get(n.parent)?.push(n.id);
  for (const [id, targets] of edges) edges.set(id, targets.filter((t) => edges.has(t)));
  return edges;
}

function findCycle(graph: { nodes: Node[] }): NodeId[] | null {
  const edges = waitsOnMap(graph);
  const state = new Map<NodeId, "open" | "closed">();
  const path: NodeId[] = [];
  const visit = (id: NodeId): NodeId[] | null => {
    if (state.get(id) === "closed") return null;
    if (state.get(id) === "open") return [...path.slice(path.indexOf(id)), id];
    state.set(id, "open");
    path.push(id);
    for (const next of edges.get(id) ?? []) {
      const found = visit(next);
      if (found) return found;
    }
    path.pop();
    state.set(id, "closed");
    return null;
  };
  for (const id of edges.keys()) {
    const found = visit(id);
    if (found) return found;
  }
  return null;
}

function findNode(graph: Graph, id: NodeId): Node {
  const n = graph.nodes.find((x) => x.id === id);
  if (!n) throw new GraphError(`unknown id "${id}"`);
  return n;
}

export function waiters(graph: Graph, id: NodeId): Set<NodeId> {
  const direct = new Map<NodeId, NodeId[]>();
  for (const [from, targets] of waitsOnMap(graph)) {
    for (const t of targets) direct.set(t, [...(direct.get(t) ?? []), from]);
  }
  const seen = new Set<NodeId>();
  const queue = [id];
  for (let cur = queue.pop(); cur !== undefined; cur = queue.pop()) {
    for (const w of direct.get(cur) ?? []) {
      if (!seen.has(w)) {
        seen.add(w);
        queue.push(w);
      }
    }
  }
  return seen;
}

export function unblocks(graph: Graph, id: NodeId): number {
  return waiters(graph, id).size;
}

export function headStatus(graph: Graph, id: NodeId): { done: number; total: number } {
  const waitsOn = waitsOnMap(graph).get(findNode(graph, id).id) ?? [];
  return { done: waitsOn.filter((w) => isDone(graph, w)).length, total: waitsOn.length };
}

export function isDone(graph: Graph, id: NodeId): boolean {
  const n = findNode(graph, id);
  if (n.kind === "thread") return n.status === "done";
  const { done, total } = headStatus(graph, id);
  return total > 0 && done === total;
}

/** The threads whose results reach `id`: each thread it waits on, and what each head it waits on waits on, through nested heads. */
export function upstream(graph: Graph, id: NodeId): Thread[] {
  const edges = waitsOnMap(graph);
  const byId = new Map(graph.nodes.map((n) => [n.id, n]));
  const seen = new Set<NodeId>();
  const found: Thread[] = [];
  const open = (from: NodeId) => {
    for (const to of edges.get(from) ?? []) {
      const n = byId.get(to);
      if (n === undefined || seen.has(to)) continue;
      seen.add(to);
      if (n.kind === "head") open(to);
      else found.push(n);
    }
  };
  open(findNode(graph, id).id);
  return found;
}

/** What a node waits on and is not done yet: its dependencies and, for a parent, its children. */
export function blockers(graph: Graph, id: NodeId): NodeId[] {
  return (waitsOnMap(graph).get(findNode(graph, id).id) ?? []).filter((w) => !isDone(graph, w));
}

/** The build queue as it stands: entries a manual launch or a finished piece has left behind until the next pump are not waiting. */
export function waitingInQueue(graph: Graph): NodeId[] {
  return (graph.build_queue ?? []).filter((id) => graph.nodes.some((n) => n.id === id && n.kind === "thread" && n.status === "queued"));
}

export function isReady(graph: Graph, id: NodeId): boolean {
  const n = findNode(graph, id);
  return n.kind === "thread" && n.status === "queued" && blockers(graph, id).length === 0;
}

export type NewNode = { id: string; kind: string; title: string; mode?: string | undefined; parent?: string | undefined };

export function newNode(input: NewNode, now: string): Node {
  const base = { id: input.id, title: input.title, parent: input.parent ?? null, depends_on: [], updated_at: now };
  let raw: unknown;
  if (input.kind === "head") {
    if (input.mode !== undefined) throw new GraphError(`"${input.id}" is a head; heads have no mode`);
    raw = { ...base, kind: "head" };
  } else if (input.kind === "thread") {
    if (input.mode === undefined) throw new GraphError(`thread "${input.id}" needs --mode discuss or build`);
    raw = { ...base, kind: "thread", mode: input.mode, session_id: null, status: "queued" };
  } else {
    throw new GraphError(`unknown kind "${input.kind}" (expected head or thread)`);
  }
  const result = Node.safeParse(raw);
  if (!result.success) throw new GraphError(describeIssues(result.error));
  return result.data;
}

export function addNode(graph: Graph, node: Node): Graph {
  if (graph.nodes.some((n) => n.id === node.id)) throw new GraphError(`duplicate id "${node.id}"`);
  const parent = graph.nodes.find((n) => n.id === node.parent);
  if (parent?.kind === "thread" && parent.status === "done") {
    throw new GraphError(`"${parent.id}" is done; a new piece under it would block nothing`);
  }
  return { ...graph, nodes: [...graph.nodes, node] };
}

export function addDependency(graph: Graph, id: NodeId, on: NodeId, now: string): Graph {
  const n = findNode(graph, id);
  if (n.depends_on.includes(on)) return graph;
  return replaceNode(graph, { ...n, depends_on: [...n.depends_on, on], updated_at: now });
}

export function markDone(graph: Graph, id: NodeId, now: string): Graph {
  const n = findNode(graph, id);
  if (n.kind === "head") throw new GraphError(`"${id}" is a head; its status comes from its children`);
  if (n.status === "done") return graph;
  const open = graph.nodes.filter((c) => c.parent === id && !isDone(graph, c.id)).map((c) => c.id);
  if (open.length > 0) throw new GraphError(`"${id}" waits on its pieces ${open.join(", ")}, not done yet`);
  return replaceNode(graph, { ...n, status: "done", updated_at: now });
}

export function replaceNode(graph: Graph, node: Node): Graph {
  return { ...graph, nodes: graph.nodes.map((n) => (n.id === node.id ? node : n)) };
}
