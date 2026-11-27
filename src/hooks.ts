import { existsSync, realpathSync } from "node:fs";
import { relative, sep } from "node:path";
import { z } from "zod";
import { type Graph, type MarkStatus, NodeId, SessionId, replaceNode } from "./schema.js";

/** The fields agent-tree reads from a Claude Code hook payload on stdin. Other fields are ignored. */
export const HookPayload = z.object({
  session_id: SessionId,
  cwd: z.string(),
  hook_event_name: z.string(),
});
export type HookPayload = z.infer<typeof HookPayload>;

/** `<id>` when cwd is <root>/.claude/worktrees/<id> or a folder inside it. */
function worktreeNodeId(root: string, cwd: string): NodeId | null {
  const real = existsSync(cwd) ? realpathSync(cwd) : cwd;
  const [a, b, id] = relative(root, real).split(sep);
  if (a !== ".claude" || b !== "worktrees" || id === undefined) return null;
  const parsed = NodeId.safeParse(id);
  return parsed.success ? parsed.data : null;
}

/**
 * Applies a hook event. Finds the thread by session_id, or else by the worktree name in cwd and
 * records the session on it (DECISIONS.md change 1). A done node never changes (change 2).
 * Returns the same graph when nothing changes.
 */
export function applyMark(graph: Graph, root: string, payload: HookPayload, status: MarkStatus, now: string): Graph {
  const threads = graph.nodes.filter((n) => n.kind === "thread");
  const wtId = worktreeNodeId(root, payload.cwd);
  const target =
    threads.find((n) => n.session_id === payload.session_id) ?? threads.find((n) => n.id === wtId);
  if (!target || target.status === "done") return graph;
  if (target.status === status && target.session_id === payload.session_id) return graph;
  return replaceNode(graph, { ...target, status, session_id: payload.session_id, updated_at: now });
}
