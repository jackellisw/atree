import type { Context } from "./index.js";

/**
 * Checks every building or checking piece of the plan at `root` against its OpenCode session, once when the plugin
 * starts for a location. A session that no longer runs turns its piece needs_you with "Stopped by a restart", or,
 * with autopilot on, gets a queued "carry on" message. Never throws.
 * A stub until the reconcile piece fills it in.
 */
export async function reconcile(_ctx: Context, _atree: string, _root: string): Promise<void> {}
