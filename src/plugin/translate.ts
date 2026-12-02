import type { LimitsEvent, Recorded, SessionEvent } from "../hooks.js";
import type { LimitWindow, Tokens } from "../schema.js";

export type Json = Record<string, unknown>;
export type ServiceEvent = { type: string; created?: number; location?: { directory?: string }; data?: Json };

export const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
export const obj = (v: unknown): Json => (v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Json) : {});
const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);

function tokens(v: unknown): Tokens {
  const t = obj(v);
  const cache = obj(t.cache);
  return { input: num(t.input) ?? 0, output: num(t.output) ?? 0, reasoning: num(t.reasoning) ?? 0, cache: { read: num(cache.read) ?? 0, write: num(cache.write) ?? 0 } };
}

/** One window of `native.rateLimit.unifiedWindows`: `utilization` from 0 to 1, `resetsAt` in epoch seconds. */
function limitWindow(v: unknown): LimitWindow | undefined {
  const w = obj(v);
  const utilization = num(w.utilization);
  if (utilization === undefined) return undefined;
  const resetsAt = num(w.resetsAt);
  return { utilization, resets_at: resetsAt === undefined ? null : new Date(resetsAt * 1000).toISOString() };
}

/** The model limits a finished step reports, or null when its provider reports none. */
export function limitsOf(native: unknown): LimitsEvent | null {
  const windows = obj(obj(obj(native).rateLimit).unifiedWindows);
  const five = limitWindow(windows.five_hour);
  const seven = limitWindow(windows.seven_day);
  if (five === undefined && seven === undefined) return null;
  return { kind: "limits", ...(five && { five_hour: five }), ...(seven && { seven_day: seven }) };
}

/** Whether a service event starts or ends a session's turn: for a subagent's own session, that it runs or finished. */
export function subagentState(type: string): "running" | "finished" | null {
  if (type === "session.execution.started") return "running";
  if (type === "session.execution.succeeded" || type === "session.execution.failed" || type === "session.execution.interrupted") return "finished";
  return null;
}

/**
 * Turns the service's events into atree's, one session at a time. It remembers each tool call's name, announced
 * before its input, and the session's last words, announced before its turn ends.
 */
export class Translator {
  private readonly tools = new Map<string, { name: string; input: Json }>();
  private readonly lastText = new Map<string, string>();

  translate(e: ServiceEvent): { sessionID: string; event: SessionEvent } | null {
    const d = obj(e.data);
    const sessionID = str(d.sessionID) ?? str(obj(d.form).sessionID);
    if (sessionID === undefined) return null;
    const out = (event: SessionEvent) => ({ sessionID, event });
    switch (e.type) {
      case "session.execution.started":
        this.lastText.delete(sessionID);
        return out({ kind: "working" });
      case "session.tool.input.started": {
        const id = str(d.id);
        if (id !== undefined) this.tools.set(id, { name: str(d.name) ?? "tool", input: {} });
        return null;
      }
      case "session.tool.called": {
        const id = str(d.id);
        const name = (id !== undefined ? this.tools.get(id)?.name : undefined) ?? str(d.name) ?? "tool";
        const input = obj(d.input);
        if (id !== undefined) this.tools.set(id, { name, input });
        return out({ kind: "tool", tool: name, input });
      }
      case "session.tool.success":
      case "session.tool.failed": {
        const id = str(d.id);
        if (id !== undefined) this.tools.delete(id);
        return null;
      }
      case "session.text.ended": {
        const text = str(d.text);
        if (text !== undefined && text.trim() !== "") this.lastText.set(sessionID, text);
        return null;
      }
      case "permission.asked": {
        const call = this.tools.get(str(obj(d.source).id) ?? "");
        const resources = Array.isArray(d.resources) ? d.resources.filter((r): r is string => typeof r === "string") : [];
        return out({ kind: "permission", tool: call?.name ?? "", input: call?.input ?? {}, action: str(d.action) ?? "", resources });
      }
      case "form.created":
        return out({ kind: "question" });
      case "permission.replied":
      case "form.replied":
      case "form.cancelled":
        return out({ kind: "working", text: "Carrying on after your answer" });
      case "session.execution.succeeded":
        return out({ kind: "said", text: this.takeLast(sessionID) });
      case "session.execution.failed":
        this.takeLast(sessionID);
        return out({ kind: "said", text: `Stopped with an error: ${str(obj(d.error).message) ?? "no message"}` });
      case "session.execution.interrupted":
        return out({ kind: "said", text: this.takeLast(sessionID) || "Stopped" });
      case "session.usage.updated": {
        const cost = num(d.cost);
        return cost === undefined ? null : out({ kind: "usage", cost, tokens: tokens(d.tokens) });
      }
      case "session.step.ended": {
        const limits = limitsOf(d.native);
        return limits === null ? null : out(limits);
      }
      default:
        return null;
    }
  }

  private takeLast(sessionID: string): string {
    const text = this.lastText.get(sessionID) ?? "";
    this.lastText.delete(sessionID);
    return text;
  }
}

/** Kinds where only the latest counts: a record of one waiting behind another of the same kind and session replaces it. */
const LATEST_ONLY = new Set<SessionEvent["kind"]>(["tool", "usage", "limits"]);

/**
 * Runs records one at a time, in order. A tool, usage or limits record waiting behind another of its kind from the
 * same session replaces it: only the latest shows, and a busy session makes many.
 */
export class RecordQueue {
  private pending: Recorded[] = [];
  private running = false;

  constructor(private readonly run: (r: Recorded) => Promise<void>) {}

  push(r: Recorded): void {
    const last = this.pending.at(-1);
    if (last && LATEST_ONLY.has(r.event.kind) && last.event.kind === r.event.kind && last.session_id === r.session_id) this.pending[this.pending.length - 1] = r;
    else this.pending.push(r);
    void this.drain();
  }

  private async drain(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      for (let next = this.pending.shift(); next; next = this.pending.shift()) await this.run(next).catch(() => {});
    } finally {
      this.running = false;
    }
  }
}
