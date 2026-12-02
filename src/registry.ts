import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import lockfile from "proper-lockfile";
import { z } from "zod";
import { type ArchivedPlan, listArchived } from "./archive.js";
import { type NodeId, Status } from "./schema.js";
import * as store from "./store.js";

/**
 * The plans on this machine, so one page can show them all: `atree init`, `launch` and `done` record their repo here,
 * and `atree serve` its viewer's port. It holds only where to look; the counts are read from each plan when asked.
 */

export const RegistryEntry = z.object({
  root: z.string(),
  feature: z.string(),
  /** The port `atree serve` last served this repo on. It may have stopped since; `homePlans` checks. */
  port: z.number().int().min(1).max(65_535).optional(),
  updated_at: z.iso.datetime(),
});
export type RegistryEntry = z.infer<typeof RegistryEntry>;

const Registry = z.object({ version: z.literal(1), plans: z.array(RegistryEntry) });

/** One repo's plan as the home view shows it, with the plans it archived. */
export type HomePlan = {
  root: string;
  /** The plan in the repo now, or null when its last plan was archived and no new one started. */
  feature: string | null;
  /** Newest first. */
  archived: ArchivedPlan[];
  /** The running viewer for the repo, or null when none answers for it. */
  viewer: string | null;
  /** The newest of the registry's last change and the plan's own. */
  updated_at: string;
  /** Threads by status. */
  counts: Record<Status, number>;
  needs_you: { id: NodeId; title: string; text: string | null }[];
};

/** `$XDG_STATE_HOME/atree/plans.json`, else `~/.local/state/atree/plans.json`. */
export function registryFile(env: NodeJS.ProcessEnv = process.env): string {
  const state = env.XDG_STATE_HOME?.trim() ? env.XDG_STATE_HOME : join(env.HOME?.trim() ? env.HOME : homedir(), ".local", "state");
  return join(state, "atree", "plans.json");
}

/** Every recorded plan, newest change first. A missing or unreadable file is an empty registry. */
export function readRegistry(env: NodeJS.ProcessEnv = process.env): RegistryEntry[] {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(registryFile(env), "utf8"));
  } catch {
    return [];
  }
  const parsed = Registry.safeParse(raw);
  return parsed.success ? [...parsed.data.plans].sort((a, b) => b.updated_at.localeCompare(a.updated_at)) : [];
}

/**
 * Records that the plan in `root` changed now, with its viewer's port when `port` is given. Never throws: the
 * registry only helps the home view, so a command that changed a plan must not fail over it.
 */
export async function touch(root: string, opts: { port?: number; env?: NodeJS.ProcessEnv; feature?: string } = {}): Promise<void> {
  try {
    const env = opts.env ?? process.env;
    // `atree archive` names the feature it just moved away.
    const feature = opts.feature ?? store.load(root).feature;
    const file = registryFile(env);
    mkdirSync(dirname(file), { recursive: true });
    const release = await lockfile.lock(file, { lockfilePath: `${file}.lock`, realpath: false, stale: 10_000, retries: { retries: 50, minTimeout: 20, maxTimeout: 200 } });
    try {
      const plans = readRegistry(env);
      const others = plans.filter((p) => p.root !== root);
      const before = plans.find((p) => p.root === root);
      const port = opts.port ?? before?.port;
      const entry: RegistryEntry = { root, feature, ...(port === undefined ? {} : { port }), updated_at: new Date().toISOString() };
      const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
      writeFileSync(tmp, JSON.stringify({ version: 1, plans: [entry, ...others] }, null, 2) + "\n");
      renameSync(tmp, file);
    } finally {
      await release();
    }
  } catch {}
}

const Health = z.object({ ok: z.literal(true), root: z.string() });

/** The viewer's URL when something on `port` answers /health as the viewer of `root`. */
async function liveViewer(root: string, port: number | undefined): Promise<string | null> {
  if (port === undefined) return null;
  const url = `http://127.0.0.1:${port}/`;
  try {
    const res = await fetch(new URL("health", url), { signal: AbortSignal.timeout(500) });
    const health = Health.safeParse(await res.json());
    return health.success && health.data.root === root ? url : null;
  } catch {
    return null;
  }
}

/**
 * Every recorded plan that still exists, read fresh from its repo: plans that need the user first, then newest change
 * first. A repo whose plan is gone or unreadable is left out, unless it has archived plans to show.
 */
export async function homePlans(env: NodeJS.ProcessEnv = process.env): Promise<HomePlan[]> {
  const found = await Promise.all(
    readRegistry(env).map(async (entry): Promise<HomePlan | null> => {
      if (!existsSync(entry.root)) return null;
      const archived = listArchived(entry.root);
      const counts = Object.fromEntries(Status.options.map((s) => [s, 0])) as Record<Status, number>;
      let graph;
      try {
        graph = store.load(entry.root);
      } catch {
        if (archived.length === 0) return null;
        const viewer = await liveViewer(entry.root, entry.port);
        return { root: entry.root, feature: null, archived, viewer, updated_at: entry.updated_at, counts, needs_you: [] };
      }
      const needs: HomePlan["needs_you"] = [];
      let updated = entry.updated_at;
      for (const n of graph.nodes) {
        if (n.updated_at > updated) updated = n.updated_at;
        if (n.kind !== "thread") continue;
        counts[n.status] += 1;
        if (n.status === "needs_you") needs.push({ id: n.id, title: n.title, text: store.loadActivity(entry.root, n.id)?.text ?? null });
      }
      return { root: entry.root, feature: graph.feature, archived, viewer: await liveViewer(entry.root, entry.port), updated_at: updated, counts, needs_you: needs };
    }),
  );
  return found
    .filter((p): p is HomePlan => p !== null)
    .sort((a, b) => Number(b.needs_you.length > 0) - Number(a.needs_you.length > 0) || b.updated_at.localeCompare(a.updated_at));
}
