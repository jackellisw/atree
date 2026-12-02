import { spawn } from "node:child_process";
import { accessSync, constants, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import type { Activity, Thread } from "./schema.js";

/** At most one notification per piece in this long. */
export const QUIET_MS = 30_000;

/** The plugin sets this to "0" when its `notify` option is false, for every atree it runs and every agent shell. */
export const NOTIFY_ENV = "ATREE_NOTIFY";

/** What the plugin adds to the env of what it runs: ATREE_NOTIFY=0 when its `notify` option is false, else nothing. */
export function notifyEnv(options: Record<string, unknown> | undefined): Record<string, string> {
  return options?.notify === false ? { [NOTIFY_ENV]: "0" } : {};
}

/** Whether notifications are on: everything but an ATREE_NOTIFY of 0, false, off or no. */
export function notifyOn(env: NodeJS.ProcessEnv): boolean {
  return !["0", "false", "off", "no"].includes((env[NOTIFY_ENV] ?? "").trim().toLowerCase());
}

/** The first executable notify-send on the env's PATH, or null when there is none. */
export function findNotifySend(env: NodeJS.ProcessEnv): string | null {
  for (const dir of (env.PATH ?? "").split(delimiter)) {
    if (dir === "") continue;
    const file = join(dir, "notify-send");
    try {
      if (!statSync(file).isFile()) continue;
      accessSync(file, constants.X_OK);
      return file;
    } catch {}
  }
  return null;
}

const stampFile = (root: string, id: string) => join(root, ".atree", "notified", `${id}.json`);

/**
 * Claims the piece's notification at `now` unless one went out within QUIET_MS of it. Each piece has its own file, so
 * records of different pieces, which run in parallel, never lose each other's stamp.
 */
function claim(root: string, id: string, now: number): boolean {
  const file = stampFile(root, id);
  try {
    const last = Date.parse(JSON.parse(readFileSync(file, "utf8")).at);
    if (Number.isFinite(last) && Math.abs(now - last) < QUIET_MS) return false;
  } catch {}
  mkdirSync(join(root, ".atree", "notified"), { recursive: true });
  writeFileSync(file, `${JSON.stringify({ at: new Date(now).toISOString() })}\n`);
  return true;
}

/**
 * Tells the user on the desktop that a piece needs them, with notify-send when it is installed. Called once each
 * time a thread turns needs_you. Never throws and never waits on the notification.
 * The clock is the activity's time, the moment the piece turned needs_you, so a burst of events is judged by when
 * they happened, not by when their records ran.
 */
export function notifyNeedsYou(root: string, _feature: string, thread: Thread, activity: Activity, env: NodeJS.ProcessEnv): void {
  try {
    if (!notifyOn(env)) return;
    const bin = findNotifySend(env);
    if (bin === null) return;
    const at = Date.parse(activity.at);
    if (!claim(root, thread.id, Number.isFinite(at) ? at : Date.now())) return;
    const child = spawn(bin, [`atree: ${thread.title} needs you`, activity.text], { detached: true, stdio: "ignore", env });
    child.on("error", () => {});
    child.unref();
  } catch {}
}
