import type { Graph, LogEntry } from "../../src/schema.js";
import type { Plan } from "./layout.js";

/**
 * Animates told, asked, answered and merged entries along the line between the two pieces. Rendered inside React
 * Flow. `entries`: the log entries streamed since the page opened, oldest first.
 * A placeholder until the pulses piece fills it in.
 */
export function Pulses(_props: { graph: Graph; plan: Plan; entries: readonly LogEntry[] }): null {
  return null;
}
