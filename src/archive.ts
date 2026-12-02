import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import lockfile from "proper-lockfile";
import { z } from "zod";
import { slugify } from "./integration.js";
import { GraphError } from "./schema.js";
import * as store from "./store.js";

/**
 * `atree archive`: files a finished plan away under .atree/history/<date>-<slug>/, so `atree init` can start the next
 * one in the same repo. The pieces' worktrees and branches, and the model limits, belong to the repo and stay.
 */

/** The files and folders in .atree/ that make up one plan. graph.json goes first: once it is gone, the plan is archived. */
const PLAN_FILES = [
  "graph.json",
  "log.jsonl",
  "briefs",
  "summaries",
  "told",
  "activity",
  "checks",
  "usage",
  "subagents",
  "asks",
  "notified",
  "budget-pause.json",
] as const;

/** What an archived plan was, written beside its files so the home view need not parse its graph. */
export const ArchivedPlan = z.object({
  /** The folder's name under .atree/history/. */
  dir: z.string(),
  feature: z.string(),
  archived_at: z.iso.datetime(),
  /** Its threads, every one done. */
  pieces: z.number().int().min(0),
});
export type ArchivedPlan = z.infer<typeof ArchivedPlan>;

const NOTE = "archived.json";
export const historyDir = (root: string) => join(root, ".atree", "history");

/** `YYYY-MM-DD` in local time, as the user reads the date. */
function localDate(d: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** `<date>-<slug>`, with -2, -3, ... when that folder exists. */
function freeDir(root: string, feature: string, now: Date): string {
  const base = `${localDate(now)}-${slugify(feature)}`;
  for (let n = 1; ; n++) {
    const name = n === 1 ? base : `${base}-${n}`;
    if (!existsSync(join(historyDir(root), name))) return name;
  }
}

/**
 * Moves the plan in `root` to .atree/history/<date>-<slug>/ and logs `archived` in it. Refuses unless every piece is
 * done. Holds the graph's lock throughout, so no change to the plan lands between the check and the move.
 */
export async function archive(root: string, now: Date = new Date()): Promise<ArchivedPlan> {
  // Fails on a missing plan before taking a lock in a folder that may not exist.
  store.load(root);
  const release = await lockfile.lock(join(root, ".atree", "graph.lock"), {
    lockfilePath: join(root, ".atree", "graph.lock"),
    realpath: false,
    stale: 10_000,
    retries: { retries: 300, minTimeout: 5, maxTimeout: 50 },
  });
  try {
    const graph = store.load(root);
    const threads = graph.nodes.flatMap((n) => (n.kind === "thread" ? [n] : []));
    const open = threads.filter((t) => t.status !== "done");
    if (open.length > 0) {
      const list = open.map((t) => `${t.id} (${t.status})`).join(", ");
      throw new GraphError(`not every piece is done: ${list}. Finish ${open.length === 1 ? "it" : "them"} before archiving the plan`);
    }
    const dir = freeDir(root, graph.feature, now);
    const plan: ArchivedPlan = { dir, feature: graph.feature, archived_at: now.toISOString(), pieces: threads.length };
    const target = join(historyDir(root), dir);
    mkdirSync(target, { recursive: true });
    writeFileSync(join(target, NOTE), JSON.stringify(plan, null, 2) + "\n");
    store.appendLog(root, {
      at: plan.archived_at,
      kind: "archived",
      text: `${graph.feature} archived to .atree/history/${dir}`,
      data: { dir, pieces: plan.pieces },
    });
    for (const name of PLAN_FILES) {
      const from = join(root, ".atree", name);
      if (existsSync(from)) renameSync(from, join(target, name));
    }
    return plan;
  } finally {
    await release();
  }
}

/** The repo's archived plans, newest first. A folder without a readable note is skipped. */
export function listArchived(root: string): ArchivedPlan[] {
  let dirs: string[];
  try {
    dirs = readdirSync(historyDir(root));
  } catch {
    return [];
  }
  return dirs
    .flatMap((dir) => {
      try {
        const parsed = ArchivedPlan.safeParse(JSON.parse(readFileSync(join(historyDir(root), dir, NOTE), "utf8")));
        return parsed.success ? [{ ...parsed.data, dir }] : [];
      } catch {
        return [];
      }
    })
    .sort((a, b) => b.archived_at.localeCompare(a.archived_at));
}
