import type { Command } from "commander";
import { autopilotSummary, setAutopilot } from "../autopilot.js";
import { GraphError } from "../schema.js";
import * as store from "../store.js";
import { command, printPump, repo } from "./shared.js";

export function register(program: Command): void {
  program
    .command("autopilot")
    .argument("[state]", "on or off; without it, says whether autopilot is on")
    .option("--max <n>", "how many build pieces may run at once")
    .option("--budget <share>", "the share of the 5-hour model limit, from 0 to 1, at or above which nothing new starts (default 0.8)")
    .description("start every ready build piece on its own, within the model budget; discuss pieces still wait for you")
    .action(
      command(async (state: string | undefined, opts: { max?: string; budget?: string }) => {
        const root = repo();
        if (state === undefined) {
          if (opts.max !== undefined || opts.budget !== undefined) throw new GraphError("say on or off with --max or --budget");
          return console.log(`atree: ${autopilotSummary(root, store.load(root))}`);
        }
        if (state !== "on" && state !== "off") throw new GraphError(`autopilot takes on or off, not "${state}"`);
        const max = parseNumber("--max", opts.max);
        if (max !== undefined && !(Number.isInteger(max) && max >= 1)) throw new GraphError(`--max needs a whole number of 1 or more, not "${opts.max}"`);
        const budget = parseNumber("--budget", opts.budget);
        if (budget !== undefined && !(budget >= 0 && budget <= 1)) throw new GraphError(`--budget needs a share from 0 to 1, such as 0.8, not "${opts.budget}"`);
        const graph = store.update(root, (g) => setAutopilot(g, { on: state === "on", budget, max }));
        console.log(`atree: ${autopilotSummary(root, graph)}`);
        if (!(await printPump(root))) process.exitCode = 1;
      }),
    );
}

function parseNumber(flag: string, raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const n = raw.trim() === "" ? Number.NaN : Number(raw);
  if (!Number.isFinite(n)) throw new GraphError(`${flag} needs a number, not "${raw}"`);
  return n;
}
