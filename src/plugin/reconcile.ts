import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { notifyEnv } from "../notify.js";
import type { Context } from "./index.js";
import { obj, str } from "./translate.js";

/** What a session that a restart stopped is told when autopilot is on. Queued, so it reads it once it is idle. */
export const CARRY_ON = "OpenCode restarted and your turn stopped. Carry on with your piece from where you left off.";

const RECONCILE_TIMEOUT_MS = 20_000;

/** A piece that holds a session the restart may have stopped. */
type Held = { id: string; session: string };

/**
 * The plan's building and checking pieces with a session, and whether autopilot is on. Read straight from graph.json,
 * which atree replaces whole, so no lock is needed; the plugin bundle cannot import atree's schema. Null with no plan.
 */
function readPlan(root: string): { held: Held[]; autopilot: boolean } | null {
  let graph: Record<string, unknown>;
  try {
    graph = obj(JSON.parse(readFileSync(join(root, ".atree", "graph.json"), "utf8")));
  } catch {
    return null;
  }
  const nodes = Array.isArray(graph.nodes) ? graph.nodes.map(obj) : [];
  const held = nodes.flatMap((n): Held[] => {
    const id = str(n.id);
    const session = str(n.session_id);
    const status = str(n.status);
    if (n.kind !== "thread" || id === undefined || session === undefined) return [];
    return status === "building" || status === "checking" ? [{ id, session }] : [];
  });
  return { held, autopilot: obj(graph.autopilot).on === true };
}

/**
 * Whether the session is in a turn: the service stamps `time.busy` when a turn starts and `time.idle` when it ends.
 * Null when the service cannot say, so the piece is left alone.
 */
async function running(ctx: Context, sessionID: string): Promise<{ running: boolean; stamp: number } | null> {
  let info: Record<string, unknown>;
  try {
    info = obj(await ctx.session.get({ sessionID }));
  } catch {
    return null;
  }
  const time = obj(info.time);
  const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
  const busy = num(time.busy);
  const idle = num(time.idle);
  const updated = num(time.updated) ?? num(time.created);
  if (updated === undefined) return null;
  return { running: busy !== undefined && (idle === undefined || busy > idle), stamp: updated };
}

function markStopped(atree: string, root: string, piece: Held, env: Record<string, string>): Promise<void> {
  return new Promise((resolve) =>
    execFile("node", [atree, "reconcile", piece.id, piece.session], { cwd: root, env: { ...process.env, ...env }, timeout: RECONCILE_TIMEOUT_MS }, () =>
      resolve(),
    ),
  );
}

/**
 * Checks every building or checking piece of the plan at `root` against its OpenCode session, once when the plugin
 * starts for a location. A session that no longer runs turns its piece needs_you with "Stopped by a restart", or,
 * with autopilot on, gets a queued "carry on" message. Never throws.
 *
 * Every location's copy of the plugin runs this, so a carry on is claimed in the plugin's shared storage first, by the
 * session and the time the service last changed it: a session is told to carry on once, not once per location.
 */
export async function reconcile(ctx: Context, atree: string, root: string): Promise<void> {
  const plan = readPlan(root);
  if (plan === null) return;
  await Promise.all(
    plan.held.map(async (piece) => {
      try {
        const state = await running(ctx, piece.session);
        if (state === null || state.running) return;
        // `atree reconcile` checks the piece again under the graph's lock, so only the message needs a claim.
        if (!plan.autopilot) return await markStopped(atree, root, piece, notifyEnv(ctx.options));
        const key = `reconciled:${piece.session}`;
        if ((await ctx.storage.get(key)) === state.stamp) return;
        await ctx.storage.set(key, state.stamp);
        await ctx.session.prompt({ sessionID: piece.session, text: CARRY_ON, delivery: "queue" });
      } catch {}
    }),
  );
}
