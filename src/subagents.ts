import type { SubagentEvent } from "./hooks.js";
import type { NodeId, SessionId, Subagent, Subagents } from "./schema.js";
import * as store from "./store.js";

/**
 * Folds one subagent event into a piece's subagents: a new session is added at the end, a known one takes the
 * event's state and time and keeps when it started. An event older than the one kept is stale and changes nothing.
 * A title the session has only now been given replaces an empty one.
 */
export function applySubagent(subagents: Subagents, event: SubagentEvent, at: string): Subagents {
  const known = subagents.find((s) => s.session_id === event.session_id);
  if (known === undefined) return [...subagents, { session_id: event.session_id, title: event.title, state: event.state, started_at: at, at }];
  if (Date.parse(at) < Date.parse(known.at)) return subagents;
  const next: Subagent = { ...known, title: event.title || known.title, state: event.state, at };
  return subagents.map((s) => (s === known ? next : s));
}

/** Records a subagent of a piece starting or finishing in .atree/subagents/<id>.json. */
export function recordSubagent(root: string, id: NodeId, event: SubagentEvent, at: string): void {
  store.updateSubagents(root, id, (subagents) => applySubagent(subagents, event, at));
}

/** A subagent the piece's session started, or null when the piece recorded none with that session. */
export function findSubagent(root: string, id: NodeId, sessionId: SessionId): Subagent | null {
  return store.readSubagents(root, id).find((s) => s.session_id === sessionId) ?? null;
}
