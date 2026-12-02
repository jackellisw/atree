import type { Graph, LogEntry } from "../../src/schema.js";

/**
 * Lists the plan's events from GET /log and the `entries` streamed since the page opened, and scrubs back through them.
 * `onScrub` shows the graph as it stood at the chosen point, replayed from status entries, or the live graph again
 * with null.
 * A placeholder until the timeline piece fills it in.
 */
export function Timeline(_props: { graph: Graph; entries: readonly LogEntry[]; onScrub: (graph: Graph | null) => void }): null {
  return null;
}
