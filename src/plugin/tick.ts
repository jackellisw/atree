import type { Context } from "./index.js";

/**
 * Runs `atree pump` every 60 seconds while the plan at `root` has autopilot on, so work resumes after a model limit
 * resets. Returns a function that stops it.
 * A stub until the autopilot piece fills it in.
 */
export function startTick(_ctx: Context, _atree: string, _root: string): () => void {
  return () => {};
}
