#!/usr/bin/env node
// Phase 0 spike: copy the raw hook payload from stdin into test/fixtures/hooks/.
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
const raw = Buffer.concat(chunks).toString("utf8");

const outDir = join(dirname(fileURLToPath(import.meta.url)), "..", "fixtures", "hooks");
mkdirSync(outDir, { recursive: true });
let event = "unknown";
try {
  event = JSON.parse(raw).hook_event_name ?? event;
} catch {}
const label = process.env.SPIKE_LABEL ?? "run";
const stamp = new Date().toISOString().replace(/[:.]/g, "-");
writeFileSync(join(outDir, `${label}.${event}.${stamp}.json`), raw);
