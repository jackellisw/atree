import type { Recorded, SessionEvent } from "../hooks.js";

export type Json = Record<string, unknown>;
export type ServiceEvent = { type: string; created?: number; location?: { directory?: string }; data?: Json };

export const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
export const obj = (v: unknown): Json => (v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Json) : {});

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

/**
 * Runs records one at a time, in order. A tool record waiting behind another tool record replaces it: only the
 * latest tool call shows, and a busy session makes many.
 */
export class RecordQueue {
  private pending: Recorded[] = [];
  private running = false;

  constructor(private readonly run: (r: Recorded) => Promise<void>) {}

  push(r: Recorded): void {
    const last = this.pending.at(-1);
    if (last && last.event.kind === "tool" && r.event.kind === "tool" && last.session_id === r.session_id) this.pending[this.pending.length - 1] = r;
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
