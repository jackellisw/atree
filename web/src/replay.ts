import { z } from "zod";
import { type Graph, type LogEntry, Status } from "../../src/schema.js";

/** What a `status` entry carries in `data`. */
export const StatusChange = z.object({ from: Status, to: Status });

/**
 * The graph as it stood once the first `point` entries of `entries` (oldest first) had happened. It undoes the later
 * entries on the live graph, newest first: a `status` entry puts its piece back to the status it came from, and a
 * `started` entry takes its session away again. Nothing else in the log changes how a card looks.
 */
export function replay(live: Graph, entries: readonly LogEntry[], point: number): Graph {
  const nodes = new Map(live.nodes.map((n) => [n.id, n]));
  for (let i = entries.length - 1; i >= Math.max(0, point); i--) {
    const e = entries[i]!;
    const node = e.id === undefined ? undefined : nodes.get(e.id);
    if (node?.kind !== "thread") continue;
    if (e.kind === "status") {
      const change = StatusChange.safeParse(e.data);
      if (change.success) nodes.set(node.id, { ...node, status: change.data.from });
    } else if (e.kind === "started") {
      nodes.set(node.id, { ...node, session_id: null });
    }
  }
  return { ...live, nodes: live.nodes.map((n) => nodes.get(n.id)!) };
}
