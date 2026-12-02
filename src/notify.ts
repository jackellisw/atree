import type { Activity, Thread } from "./schema.js";

/**
 * Tells the user on the desktop that a piece needs them, with notify-send when it is installed. Called once each
 * time a thread turns needs_you. Never throws and never waits on the notification.
 * A stub until the notify piece fills it in.
 */
export function notifyNeedsYou(_root: string, _feature: string, _thread: Thread, _activity: Activity, _env: NodeJS.ProcessEnv): void {}
