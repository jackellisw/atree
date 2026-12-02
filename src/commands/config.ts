import type { Command } from "commander";
import { adoptFeatureBranch, cutFeatureBranch, dropBranch } from "../integration.js";
import { touch } from "../registry.js";
import type { Graph } from "../schema.js";
import * as store from "../store.js";
import { command, repo } from "./shared.js";

export function register(program: Command): void {
  program
    .command("config")
    .option("--integration <branch>", "the feature branch pieces start from and merge into; an existing branch, or a new one cut from HEAD")
    .option("--check <cmd>", "the command run on the feature branch after each merge; \"\" means none")
    .description("set the plan's feature branch and check, or with no options print them")
    .action(
      command(async (opts: { integration?: string; check?: string }) => {
        const root = repo();
        if (opts.integration === undefined && opts.check === undefined) return void process.stdout.write(describe(store.load(root)));
        // Fail on a missing plan before a branch is made for it.
        store.load(root);
        const integration = opts.integration === undefined ? undefined : await adoptFeatureBranch(root, opts.integration, process.env);
        store.update(root, (g) => {
          const next = { ...g, ...(integration === undefined ? {} : { integration }) };
          if (opts.check === undefined) return next;
          const { check: _old, ...rest } = next;
          return opts.check.trim() === "" ? rest : { ...rest, check: opts.check };
        });
      }),
    );
}

/**
 * `atree init`: cuts the feature branch from HEAD, then writes the plan with it in one write, so a watcher never sees
 * the plan without it. A plan that cannot be written takes its new branch with it. A repo with no commits gets none yet.
 */
export async function initPlan(root: string, feature: string, env: NodeJS.ProcessEnv): Promise<string> {
  const integration = await cutFeatureBranch(root, feature, env);
  try {
    store.init(root, feature, integration ?? undefined);
  } catch (err) {
    if (integration !== null) await dropBranch(root, integration.branch, env);
    throw err;
  }
  await touch(root, { env });
  if (integration === null) {
    return "atree: the repo has no commits yet, so the plan has no feature branch; after the first commit, set one with atree config --integration <branch>";
  }
  return `atree: pieces start from and merge into ${integration.branch}, cut from ${integration.base.slice(0, 7)}`;
}

function describe(graph: Graph): string {
  const branch = graph.integration === undefined ? "none; pieces start from HEAD" : `${graph.integration.branch} (cut from ${graph.integration.base.slice(0, 7)})`;
  return `integration: ${branch}\ncheck: ${graph.check ?? "none"}\n`;
}
