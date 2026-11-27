#!/usr/bin/env node
// Print one line per captured fixture: scenario, event, notification type, session id, cwd tail.
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const dir = join(dirname(fileURLToPath(import.meta.url)), "..", "fixtures", "hooks");
for (const name of readdirSync(dir).sort()) {
  const p = JSON.parse(readFileSync(join(dir, name), "utf8"));
  const cwd = p.cwd.includes("/.claude/worktrees/") ? ".claude/worktrees/" + p.cwd.split("/.claude/worktrees/")[1] : "repo-root";
  console.log([name.split(".")[0], p.hook_event_name, p.notification_type ?? "-", p.session_id.slice(0, 8), cwd].join("\t"));
}
