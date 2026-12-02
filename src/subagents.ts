import type { SubagentEvent } from "./hooks.js";
import type { NodeId } from "./schema.js";

/**
 * Records a subagent of a piece starting or finishing in .atree/subagents/<id>.json, with store.updateSubagents.
 * A stub until the subagents piece fills it in.
 */
export function recordSubagent(_root: string, _id: NodeId, _event: SubagentEvent, _at: string): void {}
