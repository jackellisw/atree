#!/usr/bin/env node
import { Command } from "commander";
import * as archive from "./commands/archive.js";
import * as ask from "./commands/ask.js";
import * as autopilot from "./commands/autopilot.js";
import * as config from "./commands/config.js";
import * as done from "./commands/done.js";
import * as lead from "./commands/lead.js";
import * as plan from "./commands/plan.js";
import * as record from "./commands/record.js";
import * as run from "./commands/run.js";

const program = new Command("atree").description("A live graph of a feature's planned work.");

plan.register(program);
run.register(program);
done.register(program);
config.register(program);
record.register(program);
ask.register(program);
autopilot.register(program);
lead.register(program);
archive.register(program);

await program.parseAsync();
