// Sample plans as data. `npm run demo` seeds one through the CLI; the layout proof and tests build it in memory.
import { type Graph, addDependency, addNode, newNode, parseGraph, parseNodeId } from "../src/schema.ts";

type Piece = { id: string; title: string; parent?: string } & ({ kind: "head" } | { kind: "thread"; mode: "discuss" | "build" });

/** What a pretend session reports for a piece, in order: start, finish a turn, ask permission, finish the piece. */
export type Event = "building" | "needs_you" | "permission" | "done";

export type SamplePlan = { feature: string; pieces: Piece[]; depends: [id: string, on: string][]; live: [id: string, Event][] };

const head = (id: string, title: string, parent?: string): Piece => ({ id, title, kind: "head", ...(parent ? { parent } : {}) });
const discuss = (id: string, title: string, parent?: string): Piece => ({ id, title, kind: "thread", mode: "discuss", ...(parent ? { parent } : {}) });
const build = (id: string, title: string, parent?: string): Piece => ({ id, title, kind: "thread", mode: "build", ...(parent ? { parent } : {}) });

const demo: SamplePlan = {
  feature: "Webhook delivery v1",
  pieces: [
    head("tenant-model", "Tenant model"),
    head("delivery", "Webhook delivery"),
    head("hardening", "Delivery hardening", "delivery"),
    build("tenant-schema", "Tenant table and migrations", "tenant-model"),
    discuss("api-key-scheme", "API key scheme", "tenant-model"),
    build("rate-limits", "Per-tenant rate limits", "tenant-model"),
    discuss("event-schema", "Event payload schema", "delivery"),
    build("delivery-api", "Delivery API", "delivery"),
    build("retry-worker", "Retry worker with backoff", "delivery"),
    build("signing", "Payload signing", "hardening"),
    build("auth-check", "Check API keys on delivery", "hardening"),
    discuss("docs", "Developer docs"),
  ],
  depends: [
    ["rate-limits", "tenant-schema"],
    ["delivery-api", "tenant-schema"],
    ["signing", "tenant-schema"],
    ["retry-worker", "event-schema"],
    ["retry-worker", "delivery-api"],
    ["auth-check", "api-key-scheme"],
    ["docs", "delivery"],
  ],
  live: [
    ["tenant-schema", "building"],
    ["tenant-schema", "done"],
    ["rate-limits", "building"],
    ["delivery-api", "building"],
    ["api-key-scheme", "needs_you"],
    ["event-schema", "permission"],
  ],
};

/** About 25 pieces under three roots, with heads nested two deep, sequences, fan-outs and cross-root links. */
const large: SamplePlan = {
  feature: "Billing v2",
  pieces: [
    head("payments", "Payments"),
    build("card-vault", "Card vault", "payments"),
    build("charge-api", "Charge API", "payments"),
    build("three-ds", "3-D Secure challenge flow", "payments"),
    build("refunds", "Refunds and partial refunds", "payments"),
    head("fraud", "Fraud checks", "payments"),
    discuss("risk-rules", "Risk rules", "fraud"),
    build("risk-engine", "Risk scoring engine", "fraud"),
    build("manual-review", "Manual review queue", "fraud"),
    head("invoicing", "Invoicing"),
    discuss("invoice-model", "Invoice data model", "invoicing"),
    build("invoice-pdf", "Invoice PDF rendering", "invoicing"),
    build("tax", "Tax calculation", "invoicing"),
    build("invoice-api", "Invoice API", "invoicing"),
    head("dunning", "Dunning", "invoicing"),
    discuss("dunning-policy", "Retry and reminder policy", "dunning"),
    build("dunning-emails", "Reminder emails", "dunning"),
    build("dunning-jobs", "Payment retry jobs", "dunning"),
    head("rollout", "Rollout"),
    head("migration", "Data migration", "rollout"),
    build("dual-write", "Dual write old and new", "migration"),
    build("backfill", "Backfill old invoices", "migration"),
    build("cutover", "Cut over reads", "migration"),
    build("dashboards", "Billing dashboards", "rollout"),
    discuss("runbook", "On-call runbook", "rollout"),
    discuss("launch-review", "Launch review", "rollout"),
  ],
  depends: [
    ["charge-api", "card-vault"],
    ["three-ds", "card-vault"],
    ["refunds", "charge-api"],
    ["risk-engine", "risk-rules"],
    ["manual-review", "risk-engine"],
    ["invoice-pdf", "invoice-model"],
    ["tax", "invoice-model"],
    ["invoice-api", "tax"],
    ["invoice-api", "charge-api"],
    ["dunning-emails", "dunning-policy"],
    ["dunning-emails", "invoice-pdf"],
    ["dunning-jobs", "dunning-policy"],
    ["dunning-jobs", "charge-api"],
    ["backfill", "invoice-model"],
    ["cutover", "backfill"],
    ["cutover", "dual-write"],
    ["dashboards", "charge-api"],
    ["dashboards", "invoice-api"],
    ["runbook", "dashboards"],
    ["launch-review", "migration"],
    ["launch-review", "fraud"],
  ],
  live: [
    ["card-vault", "building"],
    ["card-vault", "done"],
    ["charge-api", "building"],
    ["three-ds", "building"],
    ["three-ds", "needs_you"],
    ["risk-rules", "permission"],
    ["invoice-model", "building"],
    ["invoice-model", "done"],
    ["invoice-pdf", "building"],
    ["tax", "needs_you"],
    ["dunning-policy", "building"],
    ["dual-write", "building"],
    ["dual-write", "done"],
    ["backfill", "building"],
  ],
};

const AFTER_FOUNDATION = ["integration-branch", "usage", "notify", "ask-answer", "subagents", "pulses", "timeline", "graph-lines", "home", "reconcile"];

/** The shape of the plan that built atree's agentic features: six heads, and a docs piece that waits on every other piece. */
const agentic: SamplePlan = {
  feature: "Agentic atree",
  pieces: [
    head("base", "Base: split modules and new types"),
    head("verify", "Verified merges"),
    head("autonomy", "Autopilot"),
    head("lead-group", "Lead session"),
    head("live-view", "Live view"),
    head("daily", "Daily use"),
    build("split-modules", "Split cli.ts and plugin.ts into modules", "base"),
    build("foundation", "New types, event log and placeholders", "base"),
    build("integration-branch", "Feature branch", "verify"),
    build("gate", "Check and merge on done", "verify"),
    build("usage", "Model limits and cost", "autonomy"),
    build("autopilot", "Autopilot", "autonomy"),
    build("notify", "Desktop notifications", "autonomy"),
    discuss("lead-rules", "What the lead may decide", "lead-group"),
    build("ask-answer", "Questions between sessions", "lead-group"),
    build("lead-session", "Lead session", "lead-group"),
    build("subagents", "Subagents on the graph", "live-view"),
    build("pulses", "Messages on the lines", "live-view"),
    build("timeline", "Timeline", "live-view"),
    build("graph-lines", "Lines that point at their pieces", "live-view"),
    build("home", "Home view across repos", "daily"),
    build("reconcile", "Recover after a restart", "daily"),
    build("archive", "Archive finished plans", "daily"),
    build("docs", "Docs and planning steps"),
  ],
  depends: [
    ["foundation", "split-modules"],
    ...AFTER_FOUNDATION.map((id): [string, string] => [id, "foundation"]),
    ["gate", "integration-branch"],
    ["autopilot", "gate"],
    ["autopilot", "usage"],
    ["lead-session", "lead-rules"],
    ["lead-session", "ask-answer"],
    ["lead-session", "gate"],
    ["archive", "home"],
    ...[
      "split-modules",
      "foundation",
      "integration-branch",
      "gate",
      "usage",
      "autopilot",
      "notify",
      "lead-rules",
      "ask-answer",
      "lead-session",
      "subagents",
      "pulses",
      "timeline",
      "home",
      "reconcile",
      "archive",
      "graph-lines",
    ].map((on): [string, string] => ["docs", on]),
  ],
  live: [
    ["split-modules", "building"],
    ["split-modules", "done"],
    ["foundation", "building"],
    ["foundation", "done"],
    ["lead-rules", "building"],
    ["lead-rules", "done"],
    ["integration-branch", "building"],
    ["usage", "building"],
    ["graph-lines", "building"],
  ],
};

export const PLANS = { demo, large, agentic } satisfies Record<string, SamplePlan>;

/** The plan's structure as a graph: every piece and dependency, no sessions, so every thread is a draft. */
export function planGraph(plan: SamplePlan, now = "2026-11-27T00:00:00.000Z"): Graph {
  let graph: Graph = { version: 1, feature: plan.feature, nodes: [] };
  for (const p of plan.pieces) graph = addNode(graph, newNode({ ...p, mode: p.kind === "thread" ? p.mode : undefined }, now));
  for (const [id, on] of plan.depends) graph = addDependency(graph, parseNodeId(id), parseNodeId(on), now);
  return parseGraph(graph);
}
