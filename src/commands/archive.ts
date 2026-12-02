import type { Command } from "commander";
import { archive } from "../archive.js";
import { touch } from "../registry.js";
import * as store from "../store.js";
import { command, repo } from "./shared.js";

export function register(program: Command): void {
  program
    .command("archive")
    .description("move a finished plan to .atree/history/<date>-<slug>/, so atree init can start the next one")
    .action(
      command(async () => {
        const root = repo();
        const integration = store.load(root).integration;
        const plan = await archive(root);
        await touch(root, { env: process.env, feature: plan.feature });
        console.log(`atree: archived ${plan.feature}, ${plan.pieces} ${plan.pieces === 1 ? "piece" : "pieces"}, to .atree/history/${plan.dir}`);
        if (integration !== undefined) console.log(`atree: the feature is on ${integration.branch}; merge it if you have not`);
        console.log("atree: the pieces' worktrees and branches are kept; atree init starts the next plan");
      }),
    );
}
