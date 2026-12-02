import type { NodeId, Tokens } from "../../src/schema.js";
import "./usage.css";
import { formatCost, formatCount, formatTokens, usePieceUsage } from "./useUsage.js";

const total = (t: Tokens) => t.input + t.output + t.reasoning + t.cache.read + t.cache.write;

/**
 * A piece's running cost and tokens, from GET /usage, over every session it ran in. On its card (`card`), quiet text
 * at the right of the status line, out of the card's flow so it never takes a line from the title or what the session
 * is doing; in its details panel (`details`), a section that breaks the tokens down. Nothing until the piece's session
 * reports its usage.
 */
export function PieceUsage({ id, place = "card" }: { id: NodeId; place?: "card" | "details" }) {
  const usage = usePieceUsage(id);
  if (usage === null) return null;
  const { cost, tokens } = usage;
  const all = total(tokens);
  if (place === "card") {
    return (
      <span className="piece-usage" data-testid={`usage-${id}`} title={`Cost ${formatCost(cost)}, ${formatCount(all)} tokens`}>
        {formatCost(cost)} · {formatTokens(all)}
      </span>
    );
  }
  const parts: [string, number][] = [
    ["in", tokens.input],
    ["out", tokens.output],
    ["reasoning", tokens.reasoning],
    ["cache read", tokens.cache.read],
    ["cache write", tokens.cache.write],
  ];
  return (
    <section className="details-usage" data-testid="details-usage" aria-label="Usage">
      <h3>Usage</h3>
      <p className="details-usage__total">
        <strong>{formatCost(cost)}</strong> · {formatCount(all)} tokens
      </p>
      <ul className="details-usage__parts">
        {parts
          .filter(([, n]) => n > 0)
          .map(([name, n]) => (
            <li key={name}>
              {formatTokens(n)} {name}
            </li>
          ))}
      </ul>
    </section>
  );
}
