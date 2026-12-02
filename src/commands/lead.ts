import type { Command } from "commander";
import { startLead, stopLead } from "../lead.js";
import { command, repo } from "./shared.js";

export function register(program: Command): void {
  const lead = program
    .command("lead")
    .description("the plan's lead session, which takes failed checks, conflicts and questions before the user");

  lead
    .command("start")
    .description("start the lead session in the repo root, with docs/lead.md and the plan's status as its prompt")
    .action(command(async () => console.log(await startLead(repo(), process.env))));

  lead
    .command("stop")
    .description("end the lead session; questions and failed checks go to the user again")
    .action(command(async () => console.log(await stopLead(repo(), process.env))));
}
