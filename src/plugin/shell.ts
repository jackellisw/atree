import { delimiter } from "node:path";
import type { Context } from "./index.js";

/** Puts the plugin's `atree` on PATH for the agent's shell, and passes on the plugin's `model` option as ATREE_MODEL. */
export async function hookShell(ctx: Context, bin: string, model: string | undefined): Promise<void> {
  await ctx.shell.hook("create.before", (e) => {
    const path = e.env.PATH ?? process.env.PATH ?? "";
    if (!path.split(delimiter).includes(bin)) e.env.PATH = path === "" ? bin : `${bin}${delimiter}${path}`;
    if (model !== undefined && !e.env.ATREE_MODEL) e.env.ATREE_MODEL = model;
  });
}
