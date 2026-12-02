import type { LimitsEvent, UsageEvent } from "./hooks.js";
import type { NodeId, SessionId } from "./schema.js";

/**
 * Records a piece's session's running cost and tokens to .atree/usage/<id>.json, with store.writePieceUsage.
 * A stub until the usage piece fills it in.
 */
export function recordUsage(_root: string, _id: NodeId, _sessionId: SessionId, _event: UsageEvent, _at: string): void {}

/**
 * Records the latest model limits any session reported to .atree/usage.json, with store.writeLimits.
 * A stub until the usage piece fills it in.
 */
export function recordLimits(_root: string, _event: LimitsEvent, _at: string): void {}
