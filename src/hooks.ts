import { existsSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";
import { z } from "zod";
import { type Activity, type Graph, LimitWindow, type MarkStatus, NodeId, SessionId, type Thread, Tokens, replaceNode } from "./schema.js";

/** Where `atree launch` puts a piece's git worktree, inside the main repo. */
export const worktreePath = (root: string, id: NodeId) => join(root, ".atree", "worktrees", id);

/** A session, as the plugin sees it: its id and the directory it runs in. */
export type SessionRef = { session_id: SessionId; cwd: string };

function worktreeNodeId(root: string, cwd: string): NodeId | null {
  const real = existsSync(cwd) ? realpathSync(cwd) : cwd;
  const [a, b, id, ...rest] = relative(root, real).split(sep);
  if (a !== ".atree" || b !== "worktrees" || id === undefined || rest.length > 0) return null;
  const parsed = NodeId.safeParse(id);
  return parsed.success ? parsed.data : null;
}

/** The thread a session belongs to: by session_id, or else by the worktree it runs in (DECISIONS.md change 1). */
export function findThread(graph: Graph, root: string, session: SessionRef): Thread | undefined {
  const threads = graph.nodes.filter((n) => n.kind === "thread");
  const wtId = worktreeNodeId(root, session.cwd);
  return threads.find((n) => n.session_id === session.session_id) ?? threads.find((n) => n.id === wtId);
}

/**
 * Records the session on the thread it finds. A done node never changes (change 2), and a checking one is left to
 * `atree done`, which sets it done or back to building when the check ends.
 */
export function applyMark(graph: Graph, root: string, session: SessionRef, status: MarkStatus, now: string): Graph {
  const target = findThread(graph, root, session);
  if (!target || target.status === "done" || target.status === "checking") return graph;
  if (target.status === status && target.session_id === session.session_id) return graph;
  return replaceNode(graph, { ...target, status, session_id: session.session_id, updated_at: now });
}

const Input = z.record(z.string(), z.unknown());

/**
 * What a session did, in the few kinds the viewer shows. The plugin turns OpenCode's session events into these.
 * A permission's `tool` is "" when the plugin never saw the call that asks, so its text falls back to the action.
 * `working` carries text when the session carries on after an answer rather than starting on a new message.
 */
const ToolEvent = z.object({ kind: z.literal("tool"), tool: z.string(), input: Input });
const PermissionEvent = z.object({ kind: z.literal("permission"), tool: z.string(), input: Input, action: z.string(), resources: z.array(z.string()) });
const QuestionEvent = z.object({ kind: z.literal("question") });
const SaidEvent = z.object({ kind: z.literal("said"), text: z.string() });
const WorkingEvent = z.object({ kind: z.literal("working"), text: z.string().optional() });

/** The session's running cost and tokens, from session.usage.updated. */
export const UsageEvent = z.object({ kind: z.literal("usage"), cost: z.number(), tokens: Tokens });
export type UsageEvent = z.infer<typeof UsageEvent>;
/** The model limits a step reported, from session.step.ended's native.rateLimit. */
export const LimitsEvent = z.object({ kind: z.literal("limits"), five_hour: LimitWindow.optional(), seven_day: LimitWindow.optional() });
export type LimitsEvent = z.infer<typeof LimitsEvent>;
/** A subagent of the session started or finished. `session_id` is the subagent's own session. */
export const SubagentEvent = z.object({ kind: z.literal("subagent"), session_id: SessionId, title: z.string(), state: z.enum(["running", "finished"]) });
export type SubagentEvent = z.infer<typeof SubagentEvent>;

/** The kinds the viewer shows as what the session is doing. */
export const ActivityEvent = z.discriminatedUnion("kind", [ToolEvent, PermissionEvent, QuestionEvent, SaidEvent, WorkingEvent]);
export type ActivityEvent = z.infer<typeof ActivityEvent>;

/** Kinds that change no status and no activity: they go to their own notes. */
export const SideEvent = z.discriminatedUnion("kind", [UsageEvent, LimitsEvent, SubagentEvent]);
export type SideEvent = z.infer<typeof SideEvent>;

export const SessionEvent = z.discriminatedUnion("kind", [ToolEvent, PermissionEvent, QuestionEvent, SaidEvent, WorkingEvent, UsageEvent, LimitsEvent, SubagentEvent]);
export type SessionEvent = z.infer<typeof SessionEvent>;

export const isSideEvent = (event: SessionEvent): event is SideEvent => event.kind === "usage" || event.kind === "limits" || event.kind === "subagent";

/** What the plugin pipes to `atree record`: one event of one session, with the time the service gave it. */
export const Recorded = z.object({ session_id: SessionId, cwd: z.string(), at: z.iso.datetime(), event: SessionEvent });
export type Recorded = z.infer<typeof Recorded>;

/**
 * What a session's event does to the thread it belongs to: a new status and activity, or, for a side event, only the
 * event to hand on. Null for a session of no thread.
 */
export function record(
  root: string,
  graph: Graph,
  r: Recorded,
): { thread: Thread; status: MarkStatus | null; activity: Activity } | { thread: Thread; side: SideEvent } | null {
  const session = { session_id: r.session_id, cwd: r.cwd };
  const thread = findThread(graph, root, session);
  if (!thread) return null;
  const event = r.event;
  if (isSideEvent(event)) return { thread, side: event };
  return { thread, status: statusFor(event), activity: activityFor(event, root, thread, r.session_id, r.at) };
}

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

type Field = (...keys: string[]) => string | undefined;
const say = (prefix: string, value: string | undefined) => (value === undefined ? undefined : prefix + value);
type Words = (f: Field, shown: (path: string | undefined) => string | undefined) => string | undefined;

const shell: Words = (f) => f("description") ?? f("command");
const editing: Words = (f, shown) => say("Editing ", shown(f("path", "filePath", "file_path")));
const reading: Words = (f, shown) => say("Reading ", shown(f("path", "filePath", "file_path")));
const searching: Words = (f) => say("Searching for ", f("pattern"));
const subagent: Words = (f) => say("Running a subagent: ", f("description"));

/**
 * What each tool call is doing, in words. OpenCode's own tools come first. Sessions on the claude-agent provider can
 * report Claude Code's tool names, so those map too. `shown` gives a path relative to the worktree when it is inside it.
 */
const TOOL_TEXT: Record<string, Words> = {
  shell,
  read: reading,
  edit: editing,
  write: editing,
  patch: editing,
  glob: searching,
  grep: searching,
  subagent,
  webfetch: (f) => say("Reading the web: ", host(f("url"))),
  websearch: (f) => say("Reading the web: ", f("query")),
  skill: (f) => say("Loading the skill ", f("id")),
  question: () => "Asking you a question",
  execute: () => "Running a script of tool calls",
  Bash: shell,
  Edit: editing,
  Write: editing,
  MultiEdit: editing,
  Read: reading,
  Grep: searching,
  Glob: searching,
  Agent: subagent,
  Task: subagent,
};

export function toolText(name: string, input: Record<string, unknown>, worktree: string): string {
  const f: Field = (...keys) => {
    for (const key of keys) {
      const v = input[key];
      if (typeof v === "string" && v.trim() !== "") return v;
    }
    return undefined;
  };
  const shown = (path: string | undefined) => {
    if (path === undefined) return undefined;
    const rel = relative(worktree, path);
    return isAbsolute(path) && rel !== "" && !rel.startsWith("..") && !isAbsolute(rel) ? rel : path;
  };
  return TOOL_TEXT[name]?.(f, shown) ?? name;
}

/** The status a session event puts its thread in, or null when it leaves the status alone. */
export function statusFor(event: SessionEvent): MarkStatus | null {
  if (isSideEvent(event)) return null;
  if (event.kind === "working") return "building";
  if (event.kind === "permission" || event.kind === "question" || event.kind === "said") return "needs_you";
  return null;
}

/** The activity a session event shows on the thread. Paths are shown relative to the thread's worktree. */
export function activityFor(event: ActivityEvent, root: string, thread: Thread, sessionId: SessionId, at: string): Activity {
  const worktree = worktreePath(root, thread.id);
  const base = { session_id: sessionId, at };
  switch (event.kind) {
    case "tool":
      return { ...base, kind: "tool", text: oneLine(toolText(event.tool, event.input, worktree)) };
    case "permission": {
      const what = event.tool === "" ? `${event.action} ${event.resources.join(", ")}`.trim() : toolText(event.tool, event.input, worktree);
      return { ...base, kind: "permission", text: oneLine(`Wants permission: ${what}`) };
    }
    case "question":
      return { ...base, kind: "permission", text: "Asks you a question" };
    case "said":
      return { ...base, kind: "said", text: oneLine(event.text) || "Finished its turn" };
    case "working":
      return { ...base, kind: "working", text: event.text ?? "Working on your message" };
  }
}
