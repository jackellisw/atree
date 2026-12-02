import { execFile } from "node:child_process";
import { readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Context } from "./index.js";
import { obj, str } from "./translate.js";

/** How long a pump may run: it starts sessions, each a call to the OpenCode service. */
const PUMP_TIMEOUT_MS = 5 * 60_000;

/** Whether the plan's graph has autopilot on. Read without the graph's lock, which the service must never wait on. */
function autopilotOn(root: string): boolean {
  try {
    return obj(obj(JSON.parse(readFileSync(join(root, ".atree", "graph.json"), "utf8"))).autopilot).on === true;
  } catch {
    return false;
  }
}

/**
 * The plugin runs once per location, and a plan's worktrees are locations of their own, so several ticks may share
 * one plan. The first to note the time in .atree/tick in each period pumps; the others let it be. Two that race both
 * pump, which the graph's lock makes safe.
 */
function claimTick(root: string, everyMs: number, now: number): boolean {
  const file = join(root, ".atree", "tick");
  const last = statSync(file, { throwIfNoEntry: false })?.mtimeMs;
  if (last !== undefined && now - last < everyMs * 0.9) return false;
  try {
    writeFileSync(file, new Date(now).toISOString() + "\n");
    return true;
  } catch {
    return false;
  }
}

/**
 * Runs `atree pump` every 60 seconds while the plan at `root` has autopilot on, so work resumes after a model limit
 * resets. Returns a function that stops it.
 */
export function startTick(ctx: Pick<Context, "options">, atree: string, root: string, everyMs = 60_000): () => void {
  const model = str(ctx.options?.model)?.trim() || undefined;
  const env = { ...process.env, ...(model ? { ATREE_MODEL: model } : {}) };
  let pumping = false;
  const timer = setInterval(() => {
    if (pumping || !autopilotOn(root) || !claimTick(root, everyMs, Date.now())) return;
    pumping = true;
    execFile("node", [atree, "pump"], { cwd: root, timeout: PUMP_TIMEOUT_MS, env }, () => {
      pumping = false;
    });
  }, everyMs);
  timer.unref();
  return () => clearInterval(timer);
}
