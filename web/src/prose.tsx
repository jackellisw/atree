import type { ReactNode } from "react";
import { type Item, parseProse } from "./prose-parse.js";

const INLINE = /(`[^`\n]+`|\*\*[^*\n]+\*\*)/;

export function Inline({ text }: { text: string }): ReactNode {
  return text.split(INLINE).map((part, i) => {
    if (i % 2 === 0) return part;
    if (part.startsWith("`")) return <code key={i}>{part.slice(1, -1)}</code>;
    return <strong key={i}>{part.slice(2, -2)}</strong>;
  });
}

function List({ items }: { items: Item[] }) {
  return (
    <ul>
      {items.map((item, i) => (
        <li key={i}>
          <Inline text={item.text} />
          {item.items.length > 0 && <List items={item.items} />}
        </li>
      ))}
    </ul>
  );
}

export function Prose({ text, testId }: { text: string; testId?: string }) {
  return (
    <div className="prose" data-testid={testId}>
      {parseProse(text).map((b, i) => {
        if (b.kind === "heading") return <h4 key={i}>{b.text}</h4>;
        if (b.kind === "list") return <List key={i} items={b.items} />;
        if (b.kind === "code")
          return (
            <pre key={i}>
              <code>{b.text}</code>
            </pre>
          );
        return (
          <p key={i}>
            <Inline text={b.text} />
          </p>
        );
      })}
    </div>
  );
}
