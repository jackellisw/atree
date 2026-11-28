/**
 * The little markdown a brief or summary is written in: `###` headings, `-` bullets nested by two spaces, paragraphs,
 * fenced code, and inline `code` and **bold**. Anything else shows as written. Built from elements, never as HTML.
 */
export type Block =
  | { kind: "heading"; text: string }
  | { kind: "paragraph"; text: string }
  | { kind: "code"; text: string }
  | { kind: "list"; items: Item[] };
export type Item = { text: string; items: Item[] };

const HEADING = /^#{1,6}\s+(.*)$/;
const BULLET = /^(\s*)[-*]\s+(.*)$/;
const FENCE = /^\s*```/;

export function parseProse(text: string): Block[] {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const blocks: Block[] = [];
  let para: string[] = [];
  const endPara = () => {
    if (para.length > 0) blocks.push({ kind: "paragraph", text: para.join("\n") });
    para = [];
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (FENCE.test(line)) {
      endPara();
      const code: string[] = [];
      for (i++; i < lines.length && !FENCE.test(lines[i]!); i++) code.push(lines[i]!);
      blocks.push({ kind: "code", text: code.join("\n") });
      continue;
    }
    const heading = HEADING.exec(line);
    if (heading) {
      endPara();
      blocks.push({ kind: "heading", text: heading[1]!.trim() });
      continue;
    }
    if (BULLET.test(line)) {
      endPara();
      const rows: { depth: number; text: string }[] = [];
      for (; i < lines.length; i++) {
        const b = BULLET.exec(lines[i]!);
        if (b) rows.push({ depth: Math.floor(b[1]!.replace(/\t/g, "  ").length / 2), text: b[2]! });
        // A line indented under a bullet carries on its text.
        else if (rows.length > 0 && /^\s+\S/.test(lines[i]!)) rows[rows.length - 1]!.text += ` ${lines[i]!.trim()}`;
        else break;
      }
      i--;
      blocks.push({ kind: "list", items: nest(rows) });
      continue;
    }
    if (line.trim() === "") endPara();
    else para.push(line);
  }
  endPara();
  return blocks;
}

/** Bullets as a tree: a bullet deeper than the one before it belongs to that one. */
function nest(rows: { depth: number; text: string }[]): Item[] {
  const top: Item[] = [];
  const stack: { depth: number; items: Item[] }[] = [{ depth: -1, items: top }];
  for (const row of rows) {
    while (stack.length > 1 && stack[stack.length - 1]!.depth >= row.depth) stack.pop();
    const item: Item = { text: row.text, items: [] };
    stack[stack.length - 1]!.items.push(item);
    stack.push({ depth: row.depth, items: item.items });
  }
  return top;
}
