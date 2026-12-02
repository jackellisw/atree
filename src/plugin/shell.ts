import { delimiter } from "node:path";

/** What OpenCode's shell `create.before` hook hands a plugin, trimmed to the fields atree reads or sets. */
export type ShellCreateBefore = { command?: string; timeout?: number; env: Record<string, string | undefined> };

/** The part of the plugin context this module uses. */
export type ShellContext = { shell: { hook(name: "create.before", fn: (e: ShellCreateBefore) => void): Promise<unknown> } };

/** `atree done` waits up to 30 minutes for other merges, then runs the project's check, so its shell may run that long. */
export const DONE_TIMEOUT_MS = 30 * 60_000;

/** Whether a shell command runs `atree done`: it starts with it, after any leading spaces. */
export const runsDone = (command: string): boolean => /^\s*atree\s+done(\s|$)/.test(command);

/**
 * Puts the plugin's `atree` on PATH for the agent's shell, passes on the plugin's `model` option as ATREE_MODEL, and
 * raises the time limit of `atree done` to 30 minutes. `extra` is set on the env too, such as ATREE_NOTIFY=0.
 */
export async function hookShell(ctx: ShellContext, bin: string, model: string | undefined, extra: Record<string, string> = {}): Promise<void> {
  await ctx.shell.hook("create.before", (e) => {
    const path = e.env.PATH ?? process.env.PATH ?? "";
    if (!path.split(delimiter).includes(bin)) e.env.PATH = path === "" ? bin : `${bin}${delimiter}${path}`;
    if (model !== undefined && !e.env.ATREE_MODEL) e.env.ATREE_MODEL = model;
    Object.assign(e.env, extra);
    if (e.command !== undefined && runsDone(e.command) && (e.timeout === undefined || e.timeout < DONE_TIMEOUT_MS)) e.timeout = DONE_TIMEOUT_MS;
  });
}
