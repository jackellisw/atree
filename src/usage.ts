import { mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { LimitsEvent, UsageEvent } from "./hooks.js";
import { type Limits, type NodeId, PieceUsage, type SessionId, type Tokens } from "./schema.js";
import * as store from "./store.js";

/**
 * Each session's own running total, .atree/usage/<id>/<session>.json. session.usage.updated gives one session's
 * running total, so a piece that ran in more than one session costs the sum of its sessions' latest totals.
 * The folder is not a .json file, so store.listPieceUsage passes over it.
 */
const sessionFile = (root: string, id: NodeId, sessionId: SessionId) => join(root, ".atree", "usage", id, `${sessionId}.json`);

function readSession(file: string): PieceUsage | null {
  try {
    const parsed = PieceUsage.safeParse(JSON.parse(readFileSync(file, "utf8")));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

function writeSession(file: string, usage: PieceUsage): void {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, JSON.stringify(usage) + "\n");
  renameSync(tmp, file);
}

function listSessions(root: string, id: NodeId): PieceUsage[] {
  const folder = join(root, ".atree", "usage", id);
  let files: string[];
  try {
    files = readdirSync(folder);
  } catch {
    return [];
  }
  return files.filter((f) => f.endsWith(".json")).flatMap((f) => readSession(join(folder, f)) ?? []);
}

/** Whether ISO time `a` is after `b`. */
const later = (a: string, b: string) => Date.parse(a) > Date.parse(b);

const addTokens = (a: Tokens, b: Tokens): Tokens => ({
  input: a.input + b.input,
  output: a.output + b.output,
  reasoning: a.reasoning + b.reasoning,
  cache: { read: a.cache.read + b.cache.read, write: a.cache.write + b.cache.write },
});

/**
 * A piece's usage: the sum of its sessions', under the session that reported last. Null for no sessions.
 * Exported for tests.
 */
export function totalOf(sessions: readonly PieceUsage[]): PieceUsage | null {
  if (sessions.length === 0) return null;
  const latest = sessions.reduce((a, b) => (later(b.at, a.at) ? b : a));
  const cost = sessions.reduce((sum, s) => sum + s.cost, 0);
  const tokens = sessions.map((s) => s.tokens).reduce(addTokens);
  return { session_id: latest.session_id, at: latest.at, cost, tokens };
}

/**
 * Records a piece's session's running cost and tokens, and writes the piece's total over all its sessions to
 * .atree/usage/<id>.json. A reading older than the one already kept for its session is stale and changes nothing.
 */
export function recordUsage(root: string, id: NodeId, sessionId: SessionId, event: UsageEvent, at: string): void {
  const file = sessionFile(root, id, sessionId);
  const kept = readSession(file);
  if (kept !== null && later(kept.at, at)) return;
  writeSession(file, { session_id: sessionId, at, cost: event.cost, tokens: event.tokens });
  const total = totalOf(listSessions(root, id));
  if (total !== null) store.writePieceUsage(root, id, total);
}

/**
 * Records the latest model limits any session reported to .atree/usage.json. A window the reading leaves out keeps
 * its last value, and a reading older than the one kept changes nothing.
 */
export function recordLimits(root: string, event: LimitsEvent, at: string): void {
  const kept = store.readLimits(root);
  if (kept !== null && later(kept.at, at)) return;
  const five_hour = event.five_hour ?? kept?.five_hour;
  const seven_day = event.seven_day ?? kept?.seven_day;
  const next: Limits = { at, ...(five_hour && { five_hour }), ...(seven_day && { seven_day }) };
  store.writeLimits(root, next);
}
