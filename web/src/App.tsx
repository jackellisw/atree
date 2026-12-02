import {
  Background,
  BackgroundVariant,
  ControlButton,
  Controls,
  type Edge as FlowEdge,
  type EdgeProps,
  type Node as FlowNode,
  Handle,
  type NodeProps,
  Position,
  ReactFlow,
  ReactFlowProvider,
  useReactFlow,
  useViewportStore,
} from "@xyflow/react";
import { type KeyboardEvent, type ReactNode, type RefObject, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { z } from "zod";
import {
  type Activity,
  ActivityMessage,
  type Graph,
  GotoOutcome,
  LogEntry,
  OpenIn,
  type Node,
  NodeId,
  type Status,
  type Subagent,
  blockers,
  headStatus,
  isDone,
  parseGraph,
  waiters,
  waitingInQueue,
  waitsOnMap,
} from "../../src/schema.js";
import { clearArea } from "./clear.js";
import { Details } from "./Details.js";
import { Finder, type FinderItem, useJump } from "./Finder.js";
import { Doing, Glyph, KIND_LABEL, type Kind, type Tone, cls } from "./marks.js";
import { CARD, type Link, type Plan, layout, rootOf, roots } from "./layout.js";
import { PieceUsage } from "./PieceUsage.js";
import { Lead } from "./Lead.js";
import { Pulses } from "./Pulses.js";
import { Subagents } from "./Subagents.js";
import { Timeline } from "./Timeline.js";
import { Autopilot } from "./Autopilot.js";
import { UsageBar } from "./UsageBar.js";

/** `doing`: what the session is doing right now, kept only on a thread that is building or needs you. */
export type Piece = { node: Node; kind: Kind; tone: Tone; label: string; unblocks: number; doing: Activity | null };

const THREAD_LABEL: Record<Status, string> = { queued: "Starting", building: "Building", needs_you: "Needs you", checking: "Checking", done: "Done" };

function toPiece(graph: Graph, node: Node, activity: Activity | undefined): Piece {
  const unblocks = waiters(graph, node.id).size;
  const doing = null;
  if (node.kind === "head") {
    if (isDone(graph, node.id)) return { node, kind: "head", tone: "done", label: "Done", unblocks, doing };
    const { done, total } = headStatus(graph, node.id);
    return { node, kind: "head", tone: "waiting", label: `Waiting ${done}/${total}`, unblocks, doing };
  }
  if (node.status !== "queued" || node.session_id !== null) {
    const tone = node.status === "queued" ? "building" : node.status;
    const live = tone === "building" || tone === "needs_you" || tone === "checking";
    const kids = graph.nodes.filter((n) => n.parent === node.id);
    const split = kids.length === 0 ? "" : ` · ${kids.filter((k) => isDone(graph, k.id)).length}/${kids.length} pieces done`;
    return { node, kind: "thread", tone, label: THREAD_LABEL[node.status] + split, unblocks, doing: live ? (activity ?? null) : null };
  }
  const waiting = blockers(graph, node.id);
  const place = waitingInQueue(graph).indexOf(node.id);
  if (waiting.length === 0) {
    return { node, kind: "draft", tone: "ready", label: place === -1 ? "Ready to launch" : `In build queue · #${place + 1}`, unblocks, doing };
  }
  const on = waiting.length === 1 ? graph.nodes.find((n) => n.id === waiting[0])!.title : String(waiting.length);
  return { node, kind: "draft", tone: "blocked", label: `Waiting on ${on}${place === -1 ? "" : " · in queue"}`, unblocks, doing };
}

/** A thread a session has started can be opened. A done piece's session may have ended; the server says so. */
const canOpen = (p: Piece) => p.kind === "thread";

/** A draft whose blockers are all done; launch refuses the rest. */
const canStart = (p: Piece) => p.kind === "draft" && p.tone === "ready";

const ServerError = z.object({ error: z.string() });

/**
 * Asks the server to bring up the piece's session, or one of its subagents' sessions, in a terminal or in OpenCode
 * Desktop, and returns what to tell the user.
 */
async function openSession(piece: Piece, where: OpenIn, subagent?: Subagent): Promise<string> {
  const title = subagent === undefined ? piece.node.title : subagent.title || `${piece.node.title}'s subagent`;
  const session = subagent === undefined ? "" : `&session=${encodeURIComponent(subagent.session_id)}`;
  let res: Response;
  try {
    res = await fetch(`/goto/${piece.node.id}?in=${where}${session}`, { method: "POST", headers: { "X-Atree": "goto" } });
  } catch {
    return "Couldn't reach atree serve.";
  }
  const body: unknown = await res.json().catch(() => null);
  const error = ServerError.safeParse(body).data?.error;
  if (res.status === 404) return error === undefined ? "No live session for this piece." : `${error}.`;
  if (!res.ok) return `Couldn't open the session: ${error ?? `HTTP ${res.status}`}`;
  const parsed = GotoOutcome.safeParse(body);
  if (!parsed.success) return "Couldn't open the session: atree serve sent an answer this page doesn't understand.";
  const outcome = parsed.data;
  switch (outcome.result) {
    case "focused":
    case "found":
      return outcome.note;
    case "opened":
      return `Opened ${title} in a new terminal.`;
    case "copy":
      try {
        await navigator.clipboard.writeText(outcome.command);
        return `Copied: ${outcome.command}. Paste it in a terminal.`;
      } catch {
        return `Run ${outcome.command} in a terminal.`;
      }
  }
}

/** Asks the server to start the piece's session. A discuss piece needs the user, so its session is brought up too. */
async function startSession(piece: Piece, where: OpenIn): Promise<string> {
  const { node } = piece;
  let res: Response;
  try {
    res = await fetch(`/launch/${node.id}`, { method: "POST", headers: { "X-Atree": "launch" } });
  } catch {
    return "Couldn't reach atree serve.";
  }
  if (!res.ok) {
    const body: unknown = await res.json().catch(() => null);
    return `Couldn't start ${node.title}: ${ServerError.safeParse(body).data?.error ?? `HTTP ${res.status}`}`;
  }
  if (node.kind === "thread" && node.mode === "discuss") return `Started ${node.title}. ${await openSession(piece, where)}`;
  return `Started ${node.title} in the background. Click its card to watch it.`;
}

const OPEN_IN_LABEL: Record<OpenIn, string> = { terminal: "Terminal", desktop: "Desktop" };

/** Where a click on a running card opens its session: the OpenCode TUI in a terminal, or OpenCode Desktop. */
function OpenInChoice({ value, onChange }: { value: OpenIn; onChange: (where: OpenIn) => void }) {
  return (
    <div className="open-in" role="radiogroup" aria-label="Open sessions in">
      <span className="open-in__label">Open sessions in</span>
      {OpenIn.options.map((where) => (
        <button
          key={where}
          type="button"
          role="radio"
          aria-checked={value === where}
          className={cls("open-in__option", value === where && "is-chosen")}
          data-testid={`open-in-${where}`}
          onClick={() => onChange(where)}
        >
          {OPEN_IN_LABEL[where]}
        </button>
      ))}
    </div>
  );
}

const TOAST_MS = 6000;

type Toast = { key: number; text: string };

type Sessions = {
  toast: Toast | null;
  /** Opens the piece's session, or with `subagent` that subagent's, where the user chose, or in `where` when given. */
  open: (piece: Piece, where?: OpenIn, subagent?: Subagent) => void;
  start: (piece: Piece) => void;
  openIn: OpenIn;
  setOpenIn: (where: OpenIn) => void;
};

const OPEN_IN_KEY = "atree.openIn";

/** Where sessions open, kept in this browser so it lasts across reloads and repos. */
function useOpenIn(): [OpenIn, (where: OpenIn) => void] {
  const [openIn, set] = useState<OpenIn>(() => {
    try {
      return OpenIn.catch("terminal").parse(localStorage.getItem(OPEN_IN_KEY));
    } catch {
      return "terminal";
    }
  });
  const choose = useCallback((where: OpenIn) => {
    set(where);
    try {
      localStorage.setItem(OPEN_IN_KEY, where);
    } catch {}
  }, []);
  return [openIn, choose];
}

/** One request at a time; each answer replaces the last toast. */
function useSessions(): Sessions {
  const [toast, setToast] = useState<Toast | null>(null);
  const busy = useRef(false);
  useEffect(() => {
    if (!toast) return;
    const timer = setTimeout(() => setToast(null), TOAST_MS);
    return () => clearTimeout(timer);
  }, [toast]);
  const act = useCallback((ask: () => Promise<string>) => {
    if (busy.current) return setToast({ key: Date.now(), text: "Still busy with the last click. Try again in a moment." });
    busy.current = true;
    void ask()
      .then((text) => setToast({ key: Date.now(), text }))
      .finally(() => (busy.current = false));
  }, []);
  const [openIn, setOpenIn] = useOpenIn();
  const open = useCallback((piece: Piece, where?: OpenIn, subagent?: Subagent) => act(() => openSession(piece, where ?? openIn, subagent)), [act, openIn]);
  const start = useCallback((piece: Piece) => act(() => startSession(piece, openIn)), [act, openIn]);
  return { toast, open, start, openIn, setOpenIn };
}

const byUnblocks = (a: Piece, b: Piece) => b.unblocks - a.unblocks || a.node.id.localeCompare(b.node.id);

type Connection = "connecting" | "live" | "lost";

/** `log`: the log entries streamed since the page opened, oldest first. */
type Live = { graph: Graph | null; activity: ReadonlyMap<NodeId, Activity>; log: readonly LogEntry[]; connection: Connection };

/**
 * The graph arrives as default messages and each thread's activity as `event: activity` messages. EventSource
 * reconnects on its own after a drop; the server resends every current activity on connect, so the map starts over.
 */
function useLive(): Live {
  const [graph, setGraph] = useState<Graph | null>(null);
  const [activity, setActivity] = useState<ReadonlyMap<NodeId, Activity>>(new Map());
  const [log, setLog] = useState<readonly LogEntry[]>([]);
  const [connection, setConnection] = useState<Connection>("connecting");
  useEffect(() => {
    const source = new EventSource("/events");
    source.onopen = () => {
      setConnection("live");
      setActivity(new Map());
    };
    source.onerror = () => setConnection("lost");
    source.onmessage = (event: MessageEvent<string>) => {
      setGraph(parseGraph(JSON.parse(event.data)));
    };
    source.addEventListener("activity", (event: MessageEvent<string>) => {
      const message = ActivityMessage.parse(JSON.parse(event.data));
      setActivity((before) => {
        const after = new Map(before);
        if ("gone" in message) after.delete(message.id);
        else {
          const { id, ...latest } = message;
          after.set(id, latest);
        }
        return after;
      });
    });
    source.addEventListener("log", (event: MessageEvent<string>) => {
      const entry = LogEntry.safeParse(JSON.parse(event.data));
      if (entry.success) setLog((before) => [...before, entry.data]);
    });
    return () => source.close();
  }, []);
  return { graph, activity, log, connection };
}

function useChangeCounts(pieces: Piece[]): Map<NodeId, number> {
  const seen = useRef<{ states: Map<NodeId, string>; counts: Map<NodeId, number> } | null>(null);
  return useMemo(() => {
    const before = seen.current;
    const counts = new Map(before?.counts);
    const states = new Map(pieces.map((p) => [p.node.id, `${p.tone}:${p.label}`]));
    for (const [id, state] of states) {
      const was = before?.states.get(id);
      if (was !== undefined && was !== state) counts.set(id, (counts.get(id) ?? 0) + 1);
    }
    seen.current = { states, counts };
    return counts;
  }, [pieces]);
}

const reducedMotion = () => window.matchMedia("(prefers-reduced-motion: reduce)").matches;

/** How many lines an element's text wraps to, kept current as fonts load and text changes. */
function useLineCount(ref: RefObject<HTMLElement | null>): number {
  const [lines, setLines] = useState(1);
  useLayoutEffect(() => {
    const el = ref.current!;
    const observer = new ResizeObserver(() => setLines(Math.round(el.offsetHeight / parseFloat(getComputedStyle(el).lineHeight))));
    observer.observe(el);
    return () => observer.disconnect();
  }, [ref]);
  return lines;
}

type CardData = {
  piece: Piece;
  progress: number;
  onRoute: boolean;
  pointed: boolean;
  changes: number;
  /** Its details are open in the panel. */
  detailed: boolean;
  showDetails: (id: NodeId) => void;
  start: (piece: Piece) => void;
  openSubagent: (piece: Piece, subagent: Subagent) => void;
};
type CardNode = FlowNode<CardData, "card">;

function CardView({ data }: NodeProps<CardNode>) {
  const { piece, progress, onRoute, pointed, changes, detailed, showDetails, start, openSubagent } = data;
  const { node, kind, tone, label } = piece;
  const title = useRef<HTMLDivElement>(null);
  const titleLines = useLineCount(title);
  return (
    <div
      className={cls("card", `card--${kind}`, `tone--${tone}`, onRoute && "on-route", pointed && "is-pointed", detailed && "is-detailed")}
      data-testid={`node-${node.id}`}
      title={canOpen(piece) ? `Open this session (${node.id})` : `Details of ${node.id}`}
      style={CARD}
    >
      <Handle type="target" position={Position.Top} isConnectable={false} />
      {changes > 0 && <span key={changes} className="flash" aria-hidden="true" />}
      <div className="card__top">
        <Glyph tone={tone} head={kind === "head"} />
        <span className="card__kind">{KIND_LABEL[kind]}</span>
        {node.kind === "thread" && <span className="card__mode">{node.mode === "discuss" ? "Discuss" : "Build"}</span>}
        {piece.unblocks > 0 && <span className="card__unblocks">unblocks {piece.unblocks}</span>}
        <button
          type="button"
          className="card__details nodrag nopan"
          aria-label={`Details of ${node.title}`}
          title="Details (i)"
          onClick={(event) => {
            // The card itself opens the session; this button only shows the panel.
            event.stopPropagation();
            showDetails(node.id);
          }}
        >
          <svg viewBox="0 0 16 16" aria-hidden="true">
            <rect x="1.75" y="2.75" width="12.5" height="10.5" rx="1.5" />
            <path d="M9.5 2.75v10.5M11.4 5.6h1M11.4 7.6h1" />
          </svg>
        </button>
      </div>
      <div className="card__title" ref={title}>
        {node.title}
      </div>
      {piece.doing && <Doing activity={piece.doing} room={titleLines > 1 ? 1 : 2} testId={`activity-${node.id}`} />}
      {kind === "thread" && <PieceUsage id={node.id} />}
      <div className="card__status">
        <span data-testid={`status-${node.id}`} title={label}>
          {label}
        </span>
        {kind === "head" && (
          <span className="meter" aria-hidden="true">
            <span style={{ width: `${progress * 100}%` }} />
          </span>
        )}
        {canOpen(piece) && (
          <span className="card__open" aria-hidden="true">
            Open session
          </span>
        )}
        {canStart(piece) && (
          <button
            type="button"
            className="card__start nodrag nopan"
            data-testid={`start-${node.id}`}
            aria-label={`Start ${node.title}`}
            title={node.kind === "thread" && node.mode === "discuss" ? "Start its session in a terminal" : "Start its session in the background"}
            onClick={(event) => {
              event.stopPropagation();
              start(piece);
            }}
          >
            Start
          </button>
        )}
      </div>
      {kind === "thread" && (
        <Subagents id={node.id} live={tone === "building" || tone === "needs_you" || tone === "checking"} onOpen={(s) => openSubagent(piece, s)} />
      )}
      <Handle type="source" position={Position.Bottom} isConnectable={false} />
    </div>
  );
}

const nodeTypes = { card: CardView };

type LinkEdge = FlowEdge<{ d: string }, "link">;

function LinkView({ data }: EdgeProps<LinkEdge>) {
  return data ? <path className="react-flow__edge-path" d={data.d} /> : null;
}

const edgeTypes = { link: LinkView };

function isBuilding(graph: Graph, id: NodeId): boolean {
  const n = graph.nodes.find((x) => x.id === id);
  return n?.kind === "thread" && n.status === "building";
}

/**
 * Whether a line carries a running piece's work to what waits on it. Step and depends lines run from a piece to its
 * waiter; a parent line runs from the parent down to a child, but the parent waits on the child, so it flows upwards.
 */
function flowing(graph: Graph, l: Link): boolean {
  return isBuilding(graph, l.kind === "parent" ? l.target : l.source);
}

/** Cards and lines to brighten: the route from what needs you (or the pointed card) to everything waiting on it. */
type Focus = { cards: Set<NodeId>; links: Set<string> };

function focusOn(graph: Graph, plan: Plan, from: NodeId[], pointed: NodeId | null): Focus {
  const cards = new Set(from.flatMap((id) => [id, ...waiters(graph, id)]));
  if (pointed !== null) for (const d of graph.nodes.find((n) => n.id === pointed)?.depends_on ?? []) cards.add(d);
  const into = new Map(plan.links.filter((l) => l.kind !== "depends").map((l) => [l.target, l]));
  const links = new Set<string>();
  for (const n of graph.nodes) {
    if (!cards.has(n.id) || n.parent === null || !cards.has(n.parent)) continue;
    for (let at = n.id; at !== n.parent; ) {
      const l = into.get(at)!;
      links.add(l.id);
      at = l.source;
    }
  }
  for (const l of plan.links) if (l.kind === "depends" && cards.has(l.source) && cards.has(l.target)) links.add(l.id);
  return { cards, links };
}

const MARGIN = 32;
const MAX_FIT_ZOOM = 1.25;
const MIN_ZOOM = 0.3;

/** Fits the cards to the pane with the top row a margin below its top edge, centred across when they fit across. */
function useFitTop(boxes: { x: number; y: number }[]): () => void {
  const flow = useReactFlow();
  const width = useViewportStore((s) => s.width);
  const height = useViewportStore((s) => s.height);
  const fit = () => {
    if (boxes.length === 0 || width === 0 || height === 0) return;
    const x0 = Math.min(...boxes.map((b) => b.x));
    const y0 = Math.min(...boxes.map((b) => b.y));
    const w = Math.max(...boxes.map((b) => b.x)) + CARD.width - x0;
    const h = Math.max(...boxes.map((b) => b.y)) + CARD.height - y0;
    const zoom = Math.min(MAX_FIT_ZOOM, Math.max(MIN_ZOOM, Math.min((width - 2 * MARGIN) / w, (height - 2 * MARGIN) / h)));
    const x = w * zoom <= width - 2 * MARGIN ? (width - w * zoom) / 2 - x0 * zoom : MARGIN - x0 * zoom;
    void flow.setViewport({ x, y: MARGIN - y0 * zoom, zoom });
  };
  const fitted = useRef(false);
  useEffect(() => {
    if (fitted.current || width === 0 || height === 0) return;
    fitted.current = true;
    fit();
  });
  return fit;
}

/** How far a span must move to fit between lo and hi; when it cannot fit, its start goes to lo. */
function shiftInto(start: number, end: number, lo: number, hi: number): number {
  if (start < lo || end - start > hi - lo) return lo - start;
  return end > hi ? hi - end : 0;
}

/**
 * Pans the map, no more than it must, so the card on show sits clear of the details panel, or above the drawer in a
 * narrow window. Cards keep their places in the plan; only the view moves.
 */
function KeepClear({ id }: { id: NodeId | null }) {
  const flow = useReactFlow();
  useEffect(() => {
    if (id === null) return;
    const frame = requestAnimationFrame(() => {
      const card = document.querySelector(`.react-flow__node[data-id="${id}"]`)?.getBoundingClientRect();
      const area = clearArea();
      if (!card || !area) return;
      const dx = shiftInto(card.left, card.right, area.left + MARGIN, area.right - MARGIN);
      const dy = shiftInto(card.top, card.bottom, area.top + MARGIN, area.bottom - MARGIN);
      if (dx === 0 && dy === 0) return;
      const { x, y, zoom } = flow.getViewport();
      void flow.setViewport({ x: x + dx, y: y + dy, zoom }, { duration: reducedMotion() ? 0 : 300 });
    });
    return () => cancelAnimationFrame(frame);
  }, [id, flow]);
  return null;
}

type View = { graph: Graph; pieces: Piece[]; plan: Plan; visible: Set<NodeId>; focus: Focus; pointed: NodeId | null };

type CanvasProps = View & {
  log: readonly LogEntry[];
  changes: Map<NodeId, number>;
  detailed: NodeId | null;
  onPoint: (id: NodeId | null) => void;
  onOpen: (piece: Piece, where?: OpenIn, subagent?: Subagent) => void;
  onStart: (piece: Piece) => void;
  showDetails: (id: NodeId) => void;
};

function Canvas(props: CanvasProps) {
  const { graph, pieces, plan, visible, focus, pointed, log, changes, detailed, onPoint, onOpen, onStart, showDetails } = props;
  const openSubagent = useCallback((piece: Piece, subagent: Subagent) => onOpen(piece, undefined, subagent), [onOpen]);
  const nodes = useMemo<CardNode[]>(
    () =>
      pieces
        .filter((p) => visible.has(p.node.id))
        .map((piece) => {
          const id = piece.node.id;
          const { done, total } = piece.kind === "head" ? headStatus(graph, id) : { done: 0, total: 0 };
          return {
            id,
            type: "card",
            position: plan.positions.get(id)!,
            // Every card is CARD-sized. Without a size React Flow hides a node it is given anew until it measures it again,
            // so a click during that frame (as when the hover that starts the click re-renders the cards) would miss it.
            initialWidth: CARD.width,
            initialHeight: CARD.height,
            ...(canOpen(piece) && { className: "is-openable" }),
            ariaRole: "button" as const,
            data: {
              piece,
              progress: total === 0 ? 0 : done / total,
              onRoute: focus.cards.has(id),
              pointed: id === pointed,
              changes: changes.get(id) ?? 0,
              detailed: id === detailed,
              showDetails,
              start: onStart,
              openSubagent,
            },
          };
        }),
    [graph, pieces, plan, visible, focus, pointed, changes, detailed, showDetails, onStart, openSubagent],
  );
  const edges = useMemo<LinkEdge[]>(() => {
    const shown = plan.links.filter((l) => visible.has(l.source) && visible.has(l.target));
    const lit = (l: Link) => focus.links.has(l.id);
    return shown.map((l) => ({
      id: l.id,
      source: l.source,
      target: l.target,
      type: "link",
      data: { d: l.d },
      zIndex: flowing(graph, l) ? 1 : lit(l) ? 0 : -1,
      className: cls(
        "link",
        `link--${l.kind}`,
        lit(l) && "link--lit",
        focus.cards.size > 0 && !lit(l) && "link--faded",
        isDone(graph, l.source) && "link--done",
        flowing(graph, l) && "link--flowing",
        flowing(graph, l) && l.kind === "parent" && "link--upstream",
      ),
    }));
  }, [graph, plan, visible, focus]);
  const fit = useFitTop(nodes.map((n) => n.position));
  return (
    <ReactFlow
      nodes={nodes}
      edges={edges}
      nodeTypes={nodeTypes}
      edgeTypes={edgeTypes}
      nodesDraggable={false}
      nodesConnectable={false}
      elementsSelectable={false}
      onNodeClick={(_, n) => (canOpen(n.data.piece) ? onOpen(n.data.piece) : showDetails(n.data.piece.node.id))}
      onNodeMouseEnter={(_, n) => onPoint(n.data.piece.node.id)}
      onNodeMouseLeave={() => onPoint(null)}
      minZoom={MIN_ZOOM}
      maxZoom={2}
    >
      <Background variant={BackgroundVariant.Dots} gap={22} size={1.2} />
      <Pulses graph={graph} plan={plan} entries={log} />
      <Controls showInteractive={false} showFitView={false}>
        <ControlButton onClick={fit} title="Fit the plan to the window" aria-label="Fit the plan to the window">
          <svg viewBox="0 0 16 16" aria-hidden="true">
            <path d="M2 6V2h4M10 2h4v4M14 10v4h-4M6 14H2v-4" className="fit-icon" />
          </svg>
        </ControlButton>
      </Controls>
    </ReactFlow>
  );
}

const ALL = "all";

function Filters(props: {
  graph: Graph;
  root: string;
  onRoot: (root: string) => void;
  needsYou: Piece[];
  ready: Piece[];
  plan: Plan;
  visible: Set<NodeId>;
  changes: Map<NodeId, number>;
  onPoint: (id: NodeId | null) => void;
  onOpen: (piece: Piece) => void;
}) {
  const { graph, root, onRoot, needsYou, ready, plan, visible, changes, onPoint, onOpen } = props;
  const focus = useJump(visible, () => onRoot(ALL));
  const pointAt = (id: NodeId) => ({
    onMouseEnter: () => onPoint(id),
    onMouseLeave: () => onPoint(null),
    onFocus: () => onPoint(id),
    onBlur: () => onPoint(null),
  });
  /** A Needs-you chip opens its session and has a second button that centres it; a Ready chip centres its draft. */
  const chip = (p: Piece, prefix: string) => (
    <li key={p.node.id} data-testid={`${prefix}-${p.node.id}`}>
      <button
        type="button"
        className={`chip tone--${p.tone}`}
        title={p.doing?.text ?? (canOpen(p) ? "Open this session" : undefined)}
        onClick={() => (canOpen(p) ? onOpen(p) : focus(p.node.id))}
        {...pointAt(p.node.id)}
      >
        {(changes.get(p.node.id) ?? 0) > 0 && <span key={changes.get(p.node.id)} className="flash" aria-hidden="true" />}
        <Glyph tone={p.tone} />
        <span className="chip__title">{p.node.title}</span>
        {p.doing && <Doing activity={p.doing} />}
        <span className="chip__count">
          unblocks <b>{p.unblocks}</b>
        </span>
      </button>
      {canOpen(p) && (
        <button
          type="button"
          className="chip__locate"
          title="Show on the map"
          aria-label={`Show ${p.node.title} on the map`}
          onClick={() => focus(p.node.id)}
          {...pointAt(p.node.id)}
        >
          <svg viewBox="0 0 16 16" aria-hidden="true">
            <circle cx="8" cy="8" r="4" />
            <path d="M8 1v3M8 12v3M1 8h3M12 8h3" />
          </svg>
        </button>
      )}
    </li>
  );
  const all = roots(graph);
  return (
    <div className="filters">
      <label className="select">
        <span className="visually-hidden">Show</span>
        <select value={root} onChange={(e) => onRoot(e.target.value)}>
          <option value={ALL}>All roots ({all.length})</option>
          {all.map((r) => (
            <option key={r.id} value={r.id}>
              {r.title}
            </option>
          ))}
        </select>
      </label>
      <section className="queue" aria-labelledby="needs-you-label">
        <h2 id="needs-you-label">Needs you</h2>
        <ol data-testid="needs-you">{needsYou.map((p) => chip(p, "needs-you"))}</ol>
        {needsYou.length === 0 && <p className="queue__empty">Nothing right now. Sessions show up here when they finish a turn or ask for permission.</p>}
      </section>
      <section className="queue" aria-labelledby="ready-label">
        <h2 id="ready-label">Ready to launch</h2>
        <ol data-testid="ready">{ready.map((p) => chip(p, "ready"))}</ol>
        {ready.length === 0 && <p className="queue__empty">Nothing yet</p>}
      </section>
    </div>
  );
}

function Tally({ pieces }: { pieces: Piece[] }) {
  const threads = pieces.filter((p) => p.kind !== "head");
  const n = (tone: Tone) => threads.filter((p) => p.tone === tone).length;
  const entries: [Tone, string][] = [
    ["needs_you", `${n("needs_you")} need you`],
    ["building", `${n("building")} building`],
    ["checking", `${n("checking")} checking`],
    ["ready", `${n("ready")} ready to launch`],
    ["blocked", `${n("blocked")} waiting`],
    ["done", `${n("done")} of ${threads.length} done`],
  ];
  return (
    <ul className="tally">
      {entries.map(([tone, text]) => (
        <li key={tone}>
          <Glyph tone={tone} />
          {text}
        </li>
      ))}
    </ul>
  );
}

function Placeholder({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <div className="placeholder">
      <h2>{title}</h2>
      {children && <p>{children}</p>}
    </div>
  );
}

/** Keyboard focus on a card points at it, as hovering does. React Flow puts focus on the card's wrapper. */
function onCardFocus(target: EventTarget, point: (id: NodeId | null) => void): void {
  const id = target instanceof Element ? target.closest(".react-flow__node")?.getAttribute("data-id") : null;
  if (id) point(id as NodeId);
}

/** Enter or Space on a focused card does what a click does: opens its session, or shows its details. i shows its details. */
function onCardKey(event: KeyboardEvent, open: (id: NodeId) => void, details: (id: NodeId) => void): void {
  const modified = event.ctrlKey || event.metaKey || event.altKey;
  if (event.key === "i" && !modified && event.target instanceof Element && event.target.matches(".react-flow__node")) {
    const id = NodeId.safeParse(event.target.getAttribute("data-id"));
    if (!id.success) return;
    event.preventDefault();
    return details(id.data);
  }
  if (event.key !== "Enter" && event.key !== " ") return;
  const card = event.target instanceof Element && event.target.matches(".react-flow__node") ? event.target : null;
  const id = NodeId.safeParse(card?.getAttribute("data-id"));
  if (!id.success) return;
  event.preventDefault();
  if (card?.matches(".is-openable")) open(id.data);
  else details(id.data);
}

const CONNECTION_LABEL: Record<Connection, string> = { connecting: "Connecting", live: "Live", lost: "Reconnecting" };

export function App() {
  const { graph: live, activity, log, connection } = useLive();
  /** The graph as it stood at a point the timeline scrubbed back to, or null for the live one. */
  const [scrubbed, setScrubbed] = useState<Graph | null>(null);
  const graph = scrubbed ?? live;
  const plan = useMemo<Plan>(() => (graph ? layout(graph) : { positions: new Map(), links: [] }), [graph]);
  const pieces = useMemo(() => (graph ? graph.nodes.map((n) => toPiece(graph, n, activity.get(n.id))) : []), [graph, activity]);
  const changes = useChangeCounts(pieces);
  const needsYou = pieces.filter((p) => p.tone === "needs_you").sort(byUnblocks);
  const ready = pieces.filter((p) => p.tone === "ready").sort(byUnblocks);

  const [root, setRoot] = useState<string>(ALL);
  const shownRoot = graph && graph.nodes.some((n) => n.id === root) ? root : ALL;
  const visible = useMemo(
    () => new Set(graph?.nodes.filter((n) => shownRoot === ALL || rootOf(graph, n.id) === shownRoot).map((n) => n.id)),
    [graph, shownRoot],
  );

  const [pointed, setPointed] = useState<NodeId | null>(null);
  const { toast, open, start, openIn, setOpenIn } = useSessions();
  const openById = (id: NodeId) => {
    const piece = pieces.find((p) => p.node.id === id);
    if (piece && canOpen(piece)) open(piece);
  };
  const finderItems = useMemo(
    () =>
      pieces.map((p): FinderItem => {
        const seen = activity.get(p.node.id)?.at;
        return {
          id: p.node.id,
          title: p.node.title,
          at: Math.max(Date.parse(p.node.updated_at), seen === undefined ? 0 : Date.parse(seen)),
          kind: p.kind,
          kindLabel: KIND_LABEL[p.kind],
          tone: p.tone,
          status: p.label,
          icon: <Glyph tone={p.tone} head={p.kind === "head"} />,
          openable: canOpen(p),
        };
      }),
    [pieces, activity],
  );
  const [detailed, setDetailed] = useState<NodeId | null>(null);
  const detailsBack = useRef<HTMLElement | null>(null);
  const showDetails = useCallback((id: NodeId) => {
    const from = document.activeElement;
    if (from instanceof HTMLElement && !from.closest(".details")) detailsBack.current = from;
    setDetailed(id);
  }, []);
  /** Focus goes back to the card of the piece on show, or to where it was when the panel opened. */
  const closeDetails = () => {
    const card = detailed === null ? null : document.querySelector<HTMLElement>(`.react-flow__node[data-id="${detailed}"]`);
    (card ?? detailsBack.current)?.focus({ preventScroll: true });
    setDetailed(null);
  };
  const detailedPiece = graph && detailed !== null ? pieces.find((p) => p.node.id === detailed) : undefined;
  const links = useMemo(() => {
    if (!graph || detailed === null) return { waitsOn: [], unblocks: [] };
    const edges = waitsOnMap(graph);
    const byId = new Map(pieces.map((p) => [p.node.id, p]));
    const toPieces = (ids: NodeId[]) => ids.flatMap((id) => byId.get(id) ?? []);
    const unblocked = [...edges].filter(([, targets]) => targets.includes(detailed)).map(([from]) => from);
    return { waitsOn: toPieces(edges.get(detailed) ?? []), unblocks: toPieces(unblocked) };
  }, [graph, pieces, detailed]);

  const focus = useMemo(() => {
    const from = pointed !== null ? [pointed] : pieces.filter((p) => p.tone === "needs_you").map((p) => p.node.id);
    return graph ? focusOn(graph, plan, from, pointed) : { cards: new Set<NodeId>(), links: new Set<string>() };
  }, [graph, plan, pieces, pointed]);

  useEffect(() => {
    document.title = graph ? `${needsYou.length > 0 ? `(${needsYou.length}) ` : ""}${graph.feature}` : "atree";
  }, [graph, needsYou.length]);

  return (
    <ReactFlowProvider>
      <div className="app">
        <header className="bar">
          <svg className="mark" viewBox="0 0 24 24" role="img" aria-label="atree">
            <path d="M12 5v4.5M12 9.5c0 3-6 2-6 6V19M12 9.5c0 3 6 2 6 6V19" className="mark__line" />
            <rect x="9.4" y="2.4" width="5.2" height="5.2" rx="1.2" className="mark__dot" />
            <circle cx="6" cy="19" r="2.6" className="mark__dot" />
            <path d="M18 16.2l3 5.2h-6z" className="mark__dot mark__dot--attention" />
          </svg>
          <h1>{graph?.feature ?? "atree"}</h1>
          {graph && <Tally pieces={pieces} />}
          <UsageBar />
          {graph && <Autopilot graph={graph} />}
          <OpenInChoice value={openIn} onChange={setOpenIn} />
          <span className={`connection connection--${connection}`}>{CONNECTION_LABEL[connection]}</span>
        </header>
        {graph && (
          <Filters
            graph={graph}
            root={shownRoot}
            onRoot={setRoot}
            needsYou={needsYou}
            ready={ready}
            plan={plan}
            visible={visible}
            changes={changes}
            onPoint={setPointed}
            onOpen={open}
          />
        )}
        {live && <Lead graph={live} entries={log} />}
        {connection === "lost" && graph && (
          <p className="banner" role="status">
            Lost the connection to <code>atree serve</code>, so this plan may be out of date. Run <code>atree open</code> to restart it. This
            page reconnects on its own.
          </p>
        )}
        <main
          className="map"
          onFocus={(e) => onCardFocus(e.target, setPointed)}
          onBlur={() => setPointed(null)}
          onKeyDown={(e) => onCardKey(e, openById, showDetails)}
        >
          {graph && graph.nodes.length > 0 ? (
            <Canvas
              key={shownRoot}
              graph={graph}
              pieces={pieces}
              plan={plan}
              visible={visible}
              focus={focus}
              pointed={pointed}
              log={log}
              changes={changes}
              detailed={detailed}
              onPoint={setPointed}
              onOpen={open}
              onStart={start}
              showDetails={showDetails}
            />
          ) : graph ? (
            <Placeholder title="This plan has no pieces yet">
              Add one with <code>atree add &lt;id&gt; --kind thread --mode build --title "…"</code>.
            </Placeholder>
          ) : connection === "live" ? (
            <Placeholder title="No plan in this repo yet">
              Start one with <code>atree init "Feature name"</code>, then add pieces with <code>atree add</code>.
            </Placeholder>
          ) : connection === "lost" ? (
            <Placeholder title="Can't reach atree serve">
              Run <code>atree open</code> in this repo. This page reconnects on its own.
            </Placeholder>
          ) : (
            <Placeholder title="Connecting to atree serve" />
          )}
          <KeepClear id={detailedPiece ? detailed : null} />
          {detailedPiece && (
            <Details
              key={detailedPiece.node.id}
              piece={detailedPiece}
              waitsOn={links.waitsOn}
              unblocks={links.unblocks}
              activity={activity.get(detailedPiece.node.id)}
              canOpen={canOpen(detailedPiece)}
              canStart={canStart(detailedPiece)}
              onShow={setDetailed}
              openIn={openIn}
              onOpen={(where) => open(detailedPiece, where)}
              onStart={() => start(detailedPiece)}
              onClose={closeDetails}
            />
          )}
        </main>
        <div className="toast-region" role="status" aria-live="polite">
          {toast && (
            <p key={toast.key} className="toast">
              {toast.text}
            </p>
          )}
        </div>
        {live && <Timeline graph={live} entries={log} onScrub={setScrubbed} />}
        <Finder items={finderItems} shown={visible} onShowAll={() => setRoot(ALL)} onOpen={openById} onDetails={showDetails} />
      </div>
    </ReactFlowProvider>
  );
}
