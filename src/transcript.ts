import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import { z } from "zod";
import { oneLine, toolText } from "./hooks.js";
import type { TranscriptMessage } from "./schema.js";

/** How much of the end of a transcript is read. Claude Code's files grow for the whole session. */
export const TAIL_BYTES = 2 * 1024 * 1024;

/** How many of the latest messages the viewer shows. */
export const SHOWN = 40;

/**
 * The parts of a Claude Code transcript line the viewer uses. The format is internal to Claude Code, so a line that
 * does not fit is skipped, never an error, and fields this does not name are ignored.
 */
const Line = z.object({
  type: z.enum(["user", "assistant"]),
  timestamp: z.string(),
  isSidechain: z.boolean().optional(),
  isMeta: z.boolean().optional(),
  message: z.object({ content: z.union([z.string(), z.array(z.unknown())]) }),
});

const Block = z.discriminatedUnion("type", [
  z.object({ type: z.literal("text"), text: z.string() }),
  z.object({ type: z.literal("tool_use"), name: z.string(), input: z.record(z.string(), z.unknown()) }),
]);

function parseLine(raw: string): z.infer<typeof Line> | null {
  if (raw.trim() === "") return null;
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    return null;
  }
  const line = Line.safeParse(json);
  return line.success ? line.data : null;
}

/** A line's messages: text in full, a tool call in the activity's words. Thinking and tool results show nothing. */
function messagesOf(line: z.infer<typeof Line>, worktree: string): TranscriptMessage[] {
  const at = line.timestamp;
  const said = (text: string): TranscriptMessage[] => (text.trim() === "" ? [] : [{ role: line.type, text, at }]);
  if (typeof line.message.content === "string") return said(line.message.content);
  return line.message.content.flatMap((raw) => {
    const block = Block.safeParse(raw);
    if (!block.success) return [];
    if (block.data.type === "text") return said(block.data.text);
    return [{ role: "tool", text: oneLine(toolText(block.data.name, block.data.input, worktree)), at }];
  });
}

/** The latest SHOWN messages of the session's own conversation, oldest first. Subagent and meta lines are left out. */
export function visibleMessages(jsonl: string, worktree: string): TranscriptMessage[] {
  const messages = jsonl.split("\n").flatMap((raw) => {
    const line = parseLine(raw);
    if (line === null || line.isSidechain === true || line.isMeta === true) return [];
    return messagesOf(line, worktree);
  });
  return messages.slice(-SHOWN);
}

/** Reads the last `tailBytes` of a transcript, from the first whole line in them. Throws when the file cannot be read. */
export function readTranscript(file: string, worktree: string, tailBytes = TAIL_BYTES): TranscriptMessage[] {
  const fd = openSync(file, "r");
  try {
    const size = fstatSync(fd).size;
    // One byte before the tail too, so a line that starts exactly at the cut is seen to start there.
    const start = Math.max(0, size - tailBytes - 1);
    const buffer = Buffer.alloc(size - start);
    const read = readSync(fd, buffer, 0, buffer.length, start);
    let text = buffer.subarray(0, read).toString("utf8");
    if (start > 0) {
      const firstBreak = text.indexOf("\n");
      text = firstBreak === -1 ? "" : text.slice(firstBreak + 1);
    }
    return visibleMessages(text, worktree);
  } finally {
    closeSync(fd);
  }
}
