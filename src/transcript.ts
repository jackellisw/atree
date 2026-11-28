import { z } from "zod";
import { oneLine, toolText } from "./hooks.js";
import type { TranscriptMessage } from "./schema.js";

/** How many of the latest messages the viewer shows. */
export const SHOWN = 40;

/**
 * The parts of an OpenCode session message the viewer uses, as GET /api/session/<id>/message lists them. A message
 * or content block that does not fit is skipped, never an error, and fields this does not name are ignored.
 */
const User = z.object({ type: z.literal("user"), text: z.string(), time: z.object({ created: z.number() }) });
const Assistant = z.object({ type: z.literal("assistant"), content: z.array(z.unknown()), time: z.object({ created: z.number() }) });

const Block = z.discriminatedUnion("type", [
  z.object({ type: z.literal("text"), text: z.string() }),
  z.object({ type: z.literal("tool"), name: z.string(), state: z.object({ input: z.record(z.string(), z.unknown()).optional() }).optional() }),
]);

/** One message's lines: text in full, a tool call in the activity's words. Reasoning, results and other kinds show nothing. */
function linesOf(raw: unknown, worktree: string): TranscriptMessage[] {
  const user = User.safeParse(raw);
  if (user.success) {
    const { text, time } = user.data;
    return text.trim() === "" ? [] : [{ role: "user", text, at: new Date(time.created).toISOString() }];
  }
  const assistant = Assistant.safeParse(raw);
  if (!assistant.success) return [];
  const at = new Date(assistant.data.time.created).toISOString();
  return assistant.data.content.flatMap((b): TranscriptMessage[] => {
    const block = Block.safeParse(b);
    if (!block.success) return [];
    if (block.data.type === "text") return block.data.text.trim() === "" ? [] : [{ role: "assistant", text: block.data.text, at }];
    return [{ role: "tool", text: oneLine(toolText(block.data.name, block.data.state?.input ?? {}, worktree)), at }];
  });
}

/** The latest SHOWN lines of a session's conversation, oldest first, from its messages listed newest first. */
export function visibleMessages(newestFirst: unknown[], worktree: string): TranscriptMessage[] {
  return [...newestFirst].reverse().flatMap((m) => linesOf(m, worktree)).slice(-SHOWN);
}
