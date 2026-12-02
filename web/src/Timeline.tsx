import { useEffect, useMemo, useRef, useState } from "react";
import { z } from "zod";
import { type Graph, LogEntry, type NodeId } from "../../src/schema.js";
import { cls } from "./marks.js";
import { StatusChange, replay } from "./replay.js";
import "./timeline.css";

/** The fetched log, then whatever streamed in that it does not already hold. */
function merge(fetched: readonly LogEntry[], streamed: readonly LogEntry[]): LogEntry[] {
  const seen = new Set(fetched.map((e) => JSON.stringify(e)));
  return [...fetched, ...streamed.filter((e) => !seen.has(JSON.stringify(e)))];
}

/** GET /log once, for what happened before the page opened. Null until it answers; an empty log if it cannot. */
function useFetchedLog(): readonly LogEntry[] | null {
  const [log, setLog] = useState<readonly LogEntry[] | null>(null);
  useEffect(() => {
    let live = true;
    void fetch("/log")
      .then((res) => (res.ok ? res.json() : []))
      .then((body: unknown) => z.array(LogEntry).catch([]).parse(body))
      .catch(() => [])
      .then((entries) => live && setLog(entries));
    return () => {
      live = false;
    };
  }, []);
  return log;
}

const time = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit", second: "2-digit" });
const day = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" });

/** The time of day, with the date in front when it was not today. */
function when(at: string): string {
  const d = new Date(at);
  return d.toDateString() === new Date().toDateString() ? time.format(d) : `${day.format(d)}, ${time.format(d)}`;
}

const KIND_LABEL: Record<LogEntry["kind"], string> = {
  started: "Started",
  status: "Status",
  checked: "Check",
  merged: "Merged",
  told: "Told",
  asked: "Asked",
  answered: "Answer",
  split: "Split",
  budget: "Budget",
  archived: "Archived",
};

/** A failed check or a budget stop is worth the eye; a status entry says which status it moved to. */
function entryTone(e: LogEntry): string | null {
  if (e.kind === "checked") return e.data?.ok === false ? "failed" : "passed";
  if (e.kind === "budget") return "failed";
  if (e.kind === "status") return StatusChange.safeParse(e.data).data?.to ?? null;
  return null;
}

const ALL = "all";

/** Whether an entry is about a piece, or went to it. */
const about = (e: LogEntry, id: string) => e.id === id || e.to === id;

/**
 * Lists the plan's events from GET /log and the `entries` streamed since the page opened, and scrubs back through them.
 * `onScrub` shows the graph as it stood at the chosen point, replayed from status entries, or the live graph again
 * with null.
 */
export function Timeline({ graph, entries, onScrub }: { graph: Graph; entries: readonly LogEntry[]; onScrub: (graph: Graph | null) => void }) {
  const fetched = useFetchedLog();
  const log = useMemo(() => (fetched === null ? [] : merge(fetched, entries)), [fetched, entries]);
  /** How many entries had happened at the point on show; null follows the live plan. */
  const [point, setPoint] = useState<number | null>(null);
  const [open, setOpen] = useState(false);
  const [piece, setPiece] = useState<string>(ALL);

  useEffect(() => {
    onScrub(point === null ? null : replay(graph, log, point));
  }, [graph, log, point, onScrub]);
  useEffect(() => () => onScrub(null), [onScrub]);

  const list = useRef<HTMLOListElement>(null);
  const shown = useMemo(() => log.map((e, i) => ({ e, i })).filter(({ e }) => piece === ALL || about(e, piece)), [log, piece]);
  // Newest last: keep the newest in sight while following the live plan.
  useEffect(() => {
    if (open && point === null && list.current) list.current.scrollTop = list.current.scrollHeight;
  }, [open, point, shown.length]);

  // The strip shows from the start, so the plan's height is settled before it is fitted to the window.
  const at = point ?? log.length;
  const scrubbed = point !== null;
  const titles = new Map(graph.nodes.map((n) => [n.id, n.title]));
  const pieces = [...new Set(log.flatMap((e) => [e.id, e.to]))].flatMap((id) => (id !== undefined && titles.has(id as NodeId) ? [id as NodeId] : []));
  const position = fetched === null ? "Loading the log" : log.length === 0 ? "No events yet" : !scrubbed ? "Live" : at === 0 ? "Before the first event" : `${when(log[at - 1]!.at)} · ${log[at - 1]!.text}`;

  return (
    <section className={cls("timeline", scrubbed && "is-scrubbed", open && "is-open")} aria-label="Timeline" data-testid="timeline">
      <div className="timeline__bar">
        <button
          type="button"
          className="timeline__toggle"
          aria-expanded={open}
          aria-controls="timeline-list"
          data-testid="timeline-toggle"
          onClick={() => setOpen(!open)}
        >
          <svg viewBox="0 0 16 16" aria-hidden="true">
            <path d={open ? "M4 6l4 4 4-4" : "M4 10l4-4 4 4"} />
          </svg>
          Timeline <span className="timeline__count">{log.length}</span>
        </button>
        <label className="timeline__scrub">
          <span className="visually-hidden">Point in the plan's history</span>
          <input
            type="range"
            min={0}
            max={log.length}
            step={1}
            value={at}
            disabled={fetched === null || log.length === 0}
            aria-valuetext={position}
            data-testid="timeline-scrubber"
            onChange={(e) => {
              const n = Number(e.target.value);
              setPoint(n >= log.length ? null : n);
            }}
          />
        </label>
        {scrubbed && <span className="timeline__past">Showing the past</span>}
        <span className="timeline__position" data-testid="timeline-position" title={position}>
          {position}
        </span>
        <button type="button" className="timeline__live" disabled={!scrubbed} data-testid="timeline-live" onClick={() => setPoint(null)}>
          Back to live
        </button>
      </div>
      {open && (
        <div className="timeline__panel">
          <label className="select timeline__filter">
            <span className="visually-hidden">Events of</span>
            <select value={piece} onChange={(e) => setPiece(e.target.value)} data-testid="timeline-filter">
              <option value={ALL}>All pieces</option>
              {pieces.map((id) => (
                <option key={id} value={id}>
                  {titles.get(id)}
                </option>
              ))}
            </select>
          </label>
          <ol className="timeline__list" id="timeline-list" ref={list} data-testid="timeline-list">
            {shown.map(({ e, i }) => (
              <li key={i} className={cls("timeline__entry", i >= at && "is-later", i === at - 1 && scrubbed && "is-current")}>
                <button
                  type="button"
                  title="Show the plan as it stood after this"
                  aria-current={i === at - 1 && scrubbed ? "step" : undefined}
                  onClick={() => setPoint(i + 1 >= log.length ? null : i + 1)}
                >
                  <time dateTime={e.at}>{when(e.at)}</time>
                  <span className={cls("timeline__kind", entryTone(e) !== null && `timeline__kind--${entryTone(e)}`)}>{KIND_LABEL[e.kind]}</span>
                  <span className="timeline__text">{e.text}</span>
                </button>
              </li>
            ))}
            {shown.length === 0 && <li className="timeline__empty">{piece === ALL ? "No events yet" : "No events for this piece yet"}</li>}
          </ol>
        </div>
      )}
    </section>
  );
}
