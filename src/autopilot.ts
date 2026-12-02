/**
 * Autopilot: with it on, the build queue also takes every ready build piece, so the user does not start each one.
 * Discuss pieces need the user and never start on their own. While the 5-hour model limit is used at or above the
 * budget, the queue starts nothing, and `atree pump`, which the plugin runs every minute, starts work again once
 * the limit resets.
 */
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Graph, GraphError, type Limits, type NodeId, isReady } from "./schema.js";
import * as store from "./store.js";

/** The share of the 5-hour limit above which autopilot starts nothing, when the user sets none. */
export const DEFAULT_BUDGET = 0.8;

export type AutopilotChange = { on: boolean; budget?: number | undefined; max?: number | undefined };

/** Turns autopilot on or off. A budget or max given is kept; the budget otherwise stays as it was, else the default. */
export function setAutopilot(graph: Graph, change: AutopilotChange): Graph {
  const { on, budget, max } = change;
  if (budget !== undefined && !(Number.isFinite(budget) && budget >= 0 && budget <= 1)) {
    throw new GraphError(`the budget is a share of the 5-hour limit from 0 to 1, not ${budget}`);
  }
  if (max !== undefined && !(Number.isInteger(max) && max >= 1)) throw new GraphError(`max is a whole number of 1 or more, not ${max}`);
  const next: Graph = { ...graph, autopilot: { on, budget: budget ?? graph.autopilot?.budget ?? DEFAULT_BUDGET } };
  return max === undefined ? next : { ...next, max_builds: max };
}

export const autopilotOn = (graph: Graph): boolean => graph.autopilot?.on === true;

/** The ready build pieces autopilot adds to what the queue takes, in graph order. */
export function autopilotPicks(graph: Graph): NodeId[] {
  if (!autopilotOn(graph)) return [];
  return graph.nodes.flatMap((n) => (n.kind === "thread" && n.mode === "build" && isReady(graph, n.id) ? [n.id] : []));
}

/** How much of the 5-hour limit is used, from 0. A window whose reset time has passed is empty, whatever it said. */
export function fiveHourUse(limits: Limits | null, now: number): number {
  const w = limits?.five_hour;
  if (w === undefined) return 0;
  if (w.resets_at !== null && Date.parse(w.resets_at) <= now) return 0;
  return w.utilization;
}

/** Where a pause for the budget is noted, so it is logged once however many pumps it holds back. */
const pauseFile = (root: string) => join(root, ".atree", "budget-pause.json");

const percent = (share: number) => `${Math.round(share * 100)}%`;

/**
 * With autopilot on and the 5-hour limit used at or above the budget: a line saying why the queue starts nothing.
 * The first such pump logs `budget`; the next pump under budget ends the pause and returns null, as it does with
 * autopilot off. Run it while holding the graph's lock, so two pumps never both log one pause.
 */
export function budgetHold(root: string, graph: Graph, now: Date): string | null {
  const paused = existsSync(pauseFile(root));
  const budget = graph.autopilot?.budget ?? DEFAULT_BUDGET;
  const used = fiveHourUse(store.readLimits(root), now.getTime());
  if (!autopilotOn(graph) || used < budget) {
    if (paused) rmSync(pauseFile(root), { force: true });
    return null;
  }
  const line = `autopilot is paused: ${percent(used)} of the 5-hour limit is used, at or above the ${percent(budget)} budget; nothing starts until it drops`;
  if (!paused) {
    mkdirSync(join(root, ".atree"), { recursive: true });
    writeFileSync(pauseFile(root), JSON.stringify({ at: now.toISOString(), used, budget }) + "\n");
    store.appendLog(root, { at: now.toISOString(), kind: "budget", text: `Autopilot paused at ${percent(used)} of the 5-hour limit`, data: { used, budget } });
  }
  return line;
}

/** Whether a pause for the budget is in force, as the last pump left it. */
export function isPaused(root: string): boolean {
  try {
    return readFileSync(pauseFile(root), "utf8").length > 0;
  } catch {
    return false;
  }
}

/** One line on autopilot's state, for `atree autopilot` and `atree status`. */
export function autopilotSummary(root: string, graph: Graph): string {
  const max = graph.max_builds ?? 1;
  if (!autopilotOn(graph)) return `autopilot is off; up to ${max} build${max === 1 ? "" : "s"} at once from the build queue`;
  const budget = percent(graph.autopilot?.budget ?? DEFAULT_BUDGET);
  const paused = isPaused(root) ? "; paused for the budget" : "";
  return `autopilot is on: up to ${max} build${max === 1 ? "" : "s"} at once, under ${budget} of the 5-hour limit${paused}`;
}
