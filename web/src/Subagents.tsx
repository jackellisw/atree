import { type CSSProperties, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { type NodeId, type Subagent, Subagents as SubagentList } from "../../src/schema.js";
import "./subagents.css";

/** How often the viewer asks GET /subagents/<id> again for each running piece. The server streams no subagents. */
export const POLL_MS = 2000;
/** How long a finished subagent's chip takes to fade away. */
export const FADE_MS = 4000;
/** Chips shown under a card before the rest fold into a count: the first with its title, the rest as dots. */
const SHOWN = 4;

const EMPTY: SubagentList = [];
const known = new Map<NodeId, SubagentList>();
const listeners = new Map<NodeId, Set<() => void>>();
let timer: ReturnType<typeof setInterval> | undefined;

async function pull(id: NodeId): Promise<void> {
  let body: unknown;
  try {
    const res = await fetch(`/subagents/${id}`);
    if (!res.ok) return;
    body = await res.json();
  } catch {
    return;
  }
  const parsed = SubagentList.safeParse(body);
  if (!parsed.success) return;
  // Only a change re-renders: the same answer keeps the same array.
  if (JSON.stringify(parsed.data) === JSON.stringify(known.get(id) ?? EMPTY)) return;
  known.set(id, parsed.data);
  for (const listener of listeners.get(id) ?? []) listener();
}

const pullAll = () => {
  for (const id of listeners.keys()) void pull(id);
};

/** Each running piece's card subscribes; one timer asks for all of them, and stops with the last. */
function subscribe(id: NodeId, listener: () => void): () => void {
  const mine = listeners.get(id) ?? new Set();
  listeners.set(id, mine);
  mine.add(listener);
  if (mine.size === 1) void pull(id);
  timer ??= setInterval(pullAll, POLL_MS);
  return () => {
    mine.delete(listener);
    if (mine.size > 0) return;
    listeners.delete(id);
    if (listeners.size === 0) {
      clearInterval(timer);
      timer = undefined;
    }
  };
}

const noSubscription = () => () => {};

/** A piece's subagents, oldest first, kept current while `live`. A piece that is not running shows none. */
function useSubagents(id: NodeId, live: boolean): SubagentList {
  const subagents = useSyncExternalStore(
    live ? (listener: () => void) => subscribe(id, listener) : noSubscription,
    () => known.get(id) ?? EMPTY,
  );
  return live ? subagents : EMPTY;
}

const since = (s: Subagent, now: number) => now - Date.parse(s.at);

/** The subagents to draw: every running one, and those that finished too recently to have faded yet. */
export function shownSubagents(subagents: SubagentList, now: number): SubagentList {
  return subagents.filter((s) => s.state === "running" || since(s, now) < FADE_MS);
}

/** The time of this render. Renders again when the next fading chip is due to have faded, so it then leaves. */
function useNow(subagents: SubagentList): number {
  const [, setTick] = useState(0);
  const now = Date.now();
  useEffect(() => {
    const left = subagents.filter((s) => s.state === "finished").map((s) => FADE_MS - since(s, now)).filter((ms) => ms > 0);
    if (left.length === 0) return;
    const timeout = setTimeout(() => setTick((t) => t + 1), Math.min(...left) + 50);
    return () => clearTimeout(timeout);
  });
  return now;
}

const titleOf = (s: Subagent) => s.title.trim() || "Subagent";

/** A card is too narrow for more than one title, so a `compact` chip is only its dot; its title shows on hover. */
function Chip({ subagent: s, compact, onOpen }: { subagent: Subagent; compact: boolean; onOpen: (subagent: Subagent) => void }) {
  const finished = s.state === "finished";
  // The fade starts where it would be had the chip been on show when the subagent finished, and only once, so a later
  // render does not move it.
  const { at } = s;
  const fadedFor = useMemo(() => (finished ? Math.min(Math.max(0, Date.now() - Date.parse(at)), FADE_MS) : 0), [finished, at]);
  const style = finished ? ({ animationDelay: `${-fadedFor}ms`, animationDuration: `${FADE_MS}ms` } satisfies CSSProperties) : undefined;
  return (
    <button
      type="button"
      className={`subagent subagent--${s.state}${compact ? " subagent--compact" : ""}`}
      data-testid={`subagent-${s.session_id}`}
      data-state={s.state}
      style={style}
      title={`${titleOf(s)}: ${finished ? "finished" : "running"}. Open this subagent's session`}
      aria-label={`Open subagent ${titleOf(s)}, ${finished ? "finished" : "running"}`}
      onClick={(event) => {
        // The card itself opens the piece's session; a chip opens its subagent's.
        event.stopPropagation();
        onOpen(s);
      }}
    >
      <span className="subagent__dot" aria-hidden="true" />
      {!compact && <span className="subagent__title">{titleOf(s)}</span>}
    </button>
  );
}

/**
 * The subagents a running piece's session started, as small live chips hanging under its card: a pulsing chip while
 * one runs, fading away once it finishes. A click on a chip opens that subagent's session, as a click on the card
 * opens the piece's. Nothing while the piece has no subagent running or just finished.
 */
export function Subagents({ id, live = true, onOpen }: { id: NodeId; live?: boolean; onOpen: (subagent: Subagent) => void }) {
  const subagents = useSubagents(id, live);
  const now = useNow(subagents);
  const shown = shownSubagents(subagents, now);
  if (shown.length === 0) return null;
  // Running chips come first, newest first: they are what the piece is doing now.
  const ordered = [...shown].sort((a, b) => Number(b.state === "running") - Number(a.state === "running") || b.started_at.localeCompare(a.started_at));
  const chips = ordered.slice(0, SHOWN);
  const rest = ordered.slice(SHOWN);
  const running = shown.filter((s) => s.state === "running").length;
  return (
    <div className="subagents nodrag nopan" data-testid={`subagents-${id}`} role="group" aria-label={`${running} subagent${running === 1 ? "" : "s"} running`}>
      {chips.map((s, i) => (
        <Chip key={s.session_id} subagent={s} compact={i > 0} onOpen={onOpen} />
      ))}
      {rest.length > 0 && (
        <span className="subagent subagent--more" data-testid={`subagents-more-${id}`} title={rest.map(titleOf).join("\n")}>
          +{rest.length}
        </span>
      )}
    </div>
  );
}
