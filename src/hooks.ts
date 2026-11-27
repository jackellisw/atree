import { existsSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";
import { z } from "zod";
import { type Activity, type Graph, type MarkStatus, NodeId, SessionId, type Thread, TranscriptPath, replaceNode } from "./schema.js";

export const HookPayload = z.object({
  session_id: SessionId,
  cwd: z.string(),
  hook_event_name: z.string(),
});
export type HookPayload = z.infer<typeof HookPayload>;

function worktreeNodeId(root: string, cwd: string): NodeId | null {
  const real = existsSync(cwd) ? realpathSync(cwd) : cwd;
  const [a, b, id] = relative(root, real).split(sep);
  if (a !== ".claude" || b !== "worktrees" || id === undefined) return null;
  const parsed = NodeId.safeParse(id);
  return parsed.success ? parsed.data : null;
}

/** The thread a hook payload belongs to: by session_id, or else by the worktree name in cwd (DECISIONS.md change 1). */
export function findThread(graph: Graph, root: string, payload: HookPayload): Thread | undefined {
  const threads = graph.nodes.filter((n) => n.kind === "thread");
  const wtId = worktreeNodeId(root, payload.cwd);
  return threads.find((n) => n.session_id === payload.session_id) ?? threads.find((n) => n.id === wtId);
}

/** Records the session on the thread it finds. A done node never changes (change 2). */
export function applyMark(graph: Graph, root: string, payload: HookPayload, status: MarkStatus, now: string): Graph {
  const target = findThread(graph, root, payload);
  if (!target || target.status === "done") return graph;
  if (target.status === status && target.session_id === payload.session_id) return graph;
  return replaceNode(graph, { ...target, status, session_id: payload.session_id, updated_at: now });
}

const ToolCall = { tool_name: z.string(), tool_input: z.record(z.string(), z.unknown()) };

/** A transcript_path that is not an absolute .jsonl path is dropped, not an error: the activity itself still counts. */
const ActivityBase = HookPayload.extend({ transcript_path: TranscriptPath.optional().catch(undefined) });

export const ActivityPayload = z.discriminatedUnion("hook_event_name", [
  ActivityBase.extend({ hook_event_name: z.literal("PreToolUse"), ...ToolCall }),
  ActivityBase.extend({ hook_event_name: z.literal("PermissionRequest"), ...ToolCall }),
  ActivityBase.extend({ hook_event_name: z.literal("Stop"), last_assistant_message: z.string().optional() }),
  ActivityBase.extend({ hook_event_name: z.literal("UserPromptSubmit") }),
]);
export type ActivityPayload = z.infer<typeof ActivityPayload>;

const MAX_TEXT = 140;

/** The first non-blank line, at most MAX_TEXT characters, cut at a word where it can be. */
export function oneLine(text: string): string {
  const line = (text.split("\n").find((l) => l.trim() !== "") ?? "").trim().replace(/\s+/g, " ");
  if (line.length <= MAX_TEXT) return line;
  const cut = line.slice(0, MAX_TEXT - 1);
  const space = cut.lastIndexOf(" ");
  return `${(space > MAX_TEXT / 2 ? cut.slice(0, space) : cut).trimEnd()}…`;
}

function host(url: string | undefined): string | undefined {
  if (url === undefined) return undefined;
  try {
    return new URL(url).host || undefined;
  } catch {
    return undefined;
  }
}

type Field = (key: string) => string | undefined;
const say = (prefix: string, value: string | undefined) => (value === undefined ? undefined : prefix + value);

/** What each tool call is doing, in words. `shown` gives a path relative to the worktree when it is inside it. */
const TOOL_TEXT: Record<string, (f: Field, shown: (path: string | undefined) => string | undefined) => string | undefined> = {
  Bash: (f) => f("description") ?? f("command"),
  Edit: (f, shown) => say("Editing ", shown(f("file_path"))),
  Write: (f, shown) => say("Editing ", shown(f("file_path"))),
  MultiEdit: (f, shown) => say("Editing ", shown(f("file_path"))),
  NotebookEdit: (f, shown) => say("Editing ", shown(f("notebook_path"))),
  Read: (f, shown) => say("Reading ", shown(f("file_path"))),
  Grep: (f) => say("Searching for ", f("pattern")),
  Glob: (f) => say("Searching for ", f("pattern")),
  Agent: (f) => say("Running a subagent: ", f("description")),
  Task: (f) => say("Running a subagent: ", f("description")),
  WebFetch: (f) => say("Reading the web: ", host(f("url"))),
  WebSearch: (f) => say("Reading the web: ", f("query")),
};

export function toolText(name: string, input: Record<string, unknown>, worktree: string): string {
  const f: Field = (key) => {
    const v = input[key];
    return typeof v === "string" && v.trim() !== "" ? v : undefined;
  };
  const shown = (path: string | undefined) => {
    if (path === undefined) return undefined;
    const rel = relative(worktree, path);
    return isAbsolute(path) && rel !== "" && !rel.startsWith("..") && !isAbsolute(rel) ? rel : path;
  };
  return TOOL_TEXT[name]?.(f, shown) ?? name;
}

/** The activity a hook event shows on the thread. Paths are shown relative to the thread's worktree. */
export function activityFor(payload: ActivityPayload, root: string, thread: Thread, at: string): Activity {
  const worktree = join(root, ".claude", "worktrees", thread.id);
  const base = { session_id: payload.session_id, at, ...(payload.transcript_path !== undefined && { transcript: payload.transcript_path }) };
  switch (payload.hook_event_name) {
    case "PreToolUse":
      return { ...base, kind: "tool", text: oneLine(toolText(payload.tool_name, payload.tool_input, worktree)) };
    case "PermissionRequest":
      return { ...base, kind: "permission", text: oneLine(`Wants permission: ${toolText(payload.tool_name, payload.tool_input, worktree)}`) };
    case "Stop":
      return { ...base, kind: "said", text: oneLine(payload.last_assistant_message ?? "") || "Finished its turn" };
    case "UserPromptSubmit":
      return { ...base, kind: "working", text: "Working on your message" };
  }
}
