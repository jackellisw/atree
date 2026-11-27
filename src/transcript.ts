import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import { z } from "zod";
import { oneLine, toolText } from "./hooks.js";
import type { TranscriptMessage } from "./schema.js";

/**
 * How far back from the end a transcript is read at most. Single lines that hold no conversation, such as a request
 * blob or a tool result with an image, run to a few MB each, so the latest messages can sit well back from the end.
 */
export const MAX_TAIL_BYTES = 32 * 1024 * 1024;

/** How much is read at a time, from the end backwards, until the latest SHOWN messages are found. */
const CHUNK_BYTES = 1024 * 1024;

/** How many of the latest messages the viewer shows. */
export const SHOWN = 40;

/** Text Claude Code itself writes into a user line: command echoes, shell output, hook output, notices, reminders. */
const INJECTED =
  /^<(task-notification|command-name|command-message|command-args|local-command-stdout|local-command-stderr|local-command-caveat|system-reminder|bash-input|bash-stdout|bash-stderr|user-prompt-submit-hook)>/;

/**
 * The parts of a Claude Code transcript line the viewer uses. The format is internal to Claude Code, so a line that
 * does not fit is skipped, never an error, and fields this does not name are ignored.
 */
const Line = z.object({
  type: z.enum(["user", "assistant"]),
  timestamp: z.string(),
  isSidechain: z.boolean().optional(),
  isMeta: z.boolean().optional(),
  isCompactSummary: z.boolean().optional(),
  message: z.object({ content: z.union([z.string(), z.array(z.unknown())]) }),
});

const Block = z.discriminatedUnion("type", [
  z.object({ type: z.literal("text"), text: z.string() }),
  z.object({ type: z.literal("tool_use"), name: z.string(), input: z.record(z.string(), z.unknown()) }),
]);

function parseLine(raw: string): z.infer<typeof Line> | null {
  // Most of a transcript's bytes are lines that are not conversation, so skip parsing them.
  if (!raw.includes('"type":"user"') && !raw.includes('"type":"assistant"')) return null;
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
  const said = (text: string): TranscriptMessage[] => {
    if (text.trim() === "" || (line.type === "user" && INJECTED.test(text.trimStart()))) return [];
    return [{ role: line.type, text, at }];
  };
  if (typeof line.message.content === "string") return said(line.message.content);
  return line.message.content.flatMap((raw) => {
    const block = Block.safeParse(raw);
    if (!block.success) return [];
    if (block.data.type === "text") return said(block.data.text);
    return [{ role: "tool", text: oneLine(toolText(block.data.name, block.data.input, worktree)), at }];
  });
}

/** Every message in whole JSONL lines, oldest first. Subagent, meta and compaction summary lines are left out. */
function messagesIn(jsonl: string, worktree: string): TranscriptMessage[] {
  return jsonl.split("\n").flatMap((raw) => {
    const line = parseLine(raw);
    if (line === null || line.isSidechain === true || line.isMeta === true || line.isCompactSummary === true) return [];
    return messagesOf(line, worktree);
  });
}

/** The latest SHOWN messages of the session's own conversation, oldest first. */
export function visibleMessages(jsonl: string, worktree: string): TranscriptMessage[] {
  return messagesIn(jsonl, worktree).slice(-SHOWN);
}

/**
 * The latest SHOWN messages, read backwards a chunk at a time until they are found or `maxBytes` from the end is
 * reached. A line the limit cuts is left out. Throws when the file cannot be read.
 */
export function readTranscript(file: string, worktree: string, maxBytes = MAX_TAIL_BYTES): TranscriptMessage[] {
  const fd = openSync(file, "r");
  try {
    const size = fstatSync(fd).size;
    // One byte before the limit too, so a line that starts exactly at the limit is seen to start there.
    const floor = Math.max(0, size - maxBytes - 1);
    let found: TranscriptMessage[] = [];
    // The end of a line whose start is not read yet, as the chunks read so far, oldest first.
    let open: Buffer[] = [];
    for (let end = size; end > floor && found.length < SHOWN; ) {
      const start = Math.max(floor, end - CHUNK_BYTES);
      const chunk = Buffer.alloc(end - start);
      const read = readSync(fd, chunk, 0, chunk.length, start);
      const bytes = chunk.subarray(0, read);
      end = start;
      const cut = start === 0 ? -1 : bytes.indexOf(0x0a);
      if (start > 0 && cut === -1) {
        open.unshift(bytes);
        continue;
      }
      const whole = Buffer.concat([bytes.subarray(cut + 1), ...open]);
      open = [bytes.subarray(0, cut + 1)];
      found = [...messagesIn(whole.toString("utf8"), worktree), ...found];
    }
    return found.slice(-SHOWN);
  } finally {
    closeSync(fd);
  }
}
