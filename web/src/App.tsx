import {
  Background,
  BackgroundVariant,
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
} from "@xyflow/react";
import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { type Graph, type Node, type NodeId, type Status, headStatus, isDone, isReady, parseGraph, waiters } from "../../src/schema.js";
import { NODE, type Plan, type Point, curve, layout, links, rootOf, roots } from "./layout.js";

/** How a piece reads at a glance. `ready` is a queued thread whose dependencies are done; `waiting` is an unfinished head. */
type Tone = "queued" | "ready" | "building" | "needs_you" | "done" | "waiting";

/** Everything the page shows about one node, derived from the stored graph. `label` is the status copy. */
type Piece = { node: Node; tone: Tone; label: string; unblocks: number };

const STATUS_LABEL: Record<Status, string> = { queued: "Queued", building: "Building", needs_you: "Needs you", done: "Done" };

function toPiece(graph: Graph, node: Node): Piece {
  const unblocks = waiters(graph, node.id).size;
  if (node.kind === "thread") {
    const tone = node.status === "queued" && isReady(graph, node.id) ? "ready" : node.status;
    return { node, tone, label: STATUS_LABEL[node.status], unblocks };
  }
  if (isDone(graph, node.id)) return { node, tone: "done", label: "Done", unblocks };
  const { done, total } = headStatus(graph, node.id);
  return { node, tone: "waiting", label: `Waiting ${done}/${total}`, unblocks };
}

/** Most unblocking first; ties by id so the order is stable. */
const byUnblocks = (a: Piece, b: Piece) => b.unblocks - a.unblocks || a.node.id.localeCompare(b.node.id);

type Connection = "connecting" | "live" | "lost";

/** The graph as /events last sent it. EventSource reconnects on its own after a drop. */
function useGraph(): { graph: Graph | null; connection: Connection } {
  const [graph, setGraph] = useState<Graph | null>(null);
  const [connection, setConnection] = useState<Connection>("connecting");
  useEffect(() => {
    const source = new EventSource("/events");
    source.onopen = () => setConnection("live");
    source.onerror = () => setConnection("lost");
    source.onmessage = (event: MessageEvent<string>) => {
      try {
        setGraph(parseGraph(JSON.parse(event.data)));
      } catch {
        // The server only sends validated graphs; keep the last good one if this ever fails.
      }
    };
    return () => source.close();
  }, []);
  return { graph, connection };
}

/**
 * How many times each piece has changed state since the page loaded. A piece keys its flash on
 * this count, so every change plays the flash once and the first load plays none.
 */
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

/** The status mark. Each tone has its own shape, so status reads without color. */
function Glyph({ tone, head = false }: { tone: Tone; head?: boolean }) {
  const shape = (() => {
    if (head && tone === "done") {
      return (
        <>
          <rect x="1.5" y="1.5" width="13" height="13" rx="2" className="g-fill" />
          <path d="M4.8 8.2l2.2 2.2 4.2-4.6" className="g-check" />
        </>
      );
    }
    switch (tone) {
      case "waiting":
        return <rect x="2" y="2" width="12" height="12" rx="2" className="g-hollow" />;
      case "queued":
        return <circle cx="8" cy="8" r="5.25" className="g-hollow" />;
      case "ready":
        return <path d="M8 1.9L14.1 8 8 14.1 1.9 8z" className="g-hollow" />;
      case "building":
        return <circle cx="8" cy="8" r="6" className="g-fill" />;
      case "needs_you":
        return <path d="M8 1.6l6.6 12.1H1.4z" className="g-fill" />;
      case "done":
        return (
          <>
            <circle cx="8" cy="8" r="6.5" className="g-fill" />
            <path d="M4.9 8.2l2.1 2.1 4.1-4.5" className="g-check" />
          </>
        );
    }
  })();
  return (
    <svg className={`glyph tone--${tone}`} viewBox="0 0 16 16" aria-hidden="true">
      {shape}
    </svg>
  );
}

/** `route` marks a piece an answer would unblock; `pointed` is the piece the person is pointing at. */
type CardData = { piece: Piece; route: boolean; pointed: boolean; changes: number };
type CardNode = FlowNode<CardData, "card">;

function CardView({ data }: NodeProps<CardNode>) {
  const { piece, route, pointed, changes } = data;
  const { node, tone, label } = piece;
  const classes = ["card", `tone--${tone}`, route && "on-route", pointed && "is-pointed"];
  return (
    <div className={classes.filter(Boolean).join(" ")} data-testid={`node-${node.id}`}>
      <Handle type="target" position={Position.Top} isConnectable={false} />
      {changes > 0 && <span key={changes} className="flash" aria-hidden="true" />}
      <div className="card__top">
        <Glyph tone={tone} head={node.kind === "head"} />
        {node.kind === "thread" && <span>{node.mode === "discuss" ? "Discuss" : "Build"}</span>}
        <span className="card__status">
          <span data-testid={`status-${node.id}`}>{label}</span>
          {tone === "ready" && ", ready"}
        </span>
      </div>
      <div className="card__title">{node.title}</div>
      <div className="card__foot">
        <span className="card__id">{node.id}</span>
        {piece.unblocks > 0 && <span>unblocks {piece.unblocks}</span>}
      </div>
      <Handle type="source" position={Position.Bottom} isConnectable={false} />
    </div>
  );
}

const nodeTypes = { card: CardView };

type LinkEdge = FlowEdge<{ points: Point[] }, "link">;

/** Draws the path the layout planned, through the lanes it reserved, not one derived from the handles. */
function LinkView({ data }: EdgeProps<LinkEdge>) {
  return data ? <path className="react-flow__edge-path" d={curve(data.points)} /> : null;
}

const edgeTypes = { link: LinkView };

type View = { graph: Graph; pieces: Piece[]; plan: Plan; visible: Set<NodeId>; route: Set<NodeId>; pointed: NodeId | null };

function Canvas(props: View & { changes: Map<NodeId, number>; onPoint: (id: NodeId | null) => void }) {
  const { graph, pieces, plan, visible, route, pointed, changes, onPoint } = props;
  const nodes = useMemo<CardNode[]>(
    () =>
      pieces
        .filter((p) => visible.has(p.node.id))
        .map((piece) => {
          const id = piece.node.id;
          return {
            id,
            type: "card",
            position: plan.positions.get(id)!,
            data: { piece, route: route.has(id), pointed: id === pointed, changes: changes.get(id) ?? 0 },
          };
        }),
    [pieces, plan, visible, route, pointed, changes],
  );
  // Links on a route go last, so they draw over the quiet links they cross.
  const edges = useMemo<LinkEdge[]>(() => {
    const shown = links(graph).filter((l) => visible.has(l.source) && visible.has(l.target));
    const lit = (l: (typeof shown)[number]) => route.has(l.source) && route.has(l.target);
    return [...shown.filter((l) => !lit(l)), ...shown.filter(lit)].map((l) => ({
      id: l.id,
      source: l.source,
      target: l.target,
      type: "link",
      data: { points: plan.paths.get(l.id)! },
      className: [`link link--${l.kind}`, lit(l) ? "link--route" : isDone(graph, l.source) ? "link--done" : ""].join(" "),
    }));
  }, [graph, plan, visible, route]);
  return (
    <ReactFlow
      nodes={nodes}
      edges={edges}
      nodeTypes={nodeTypes}
      edgeTypes={edgeTypes}
      nodesDraggable={false}
      nodesConnectable={false}
      elementsSelectable={false}
      onNodeMouseEnter={(_, n) => onPoint(n.data.piece.node.id)}
      onNodeMouseLeave={() => onPoint(null)}
      fitView
      fitViewOptions={{ padding: "32px", maxZoom: 1.25 }}
      minZoom={0.3}
      maxZoom={2}
    >
      <Background variant={BackgroundVariant.Dots} gap={22} size={1.2} />
      <Controls showInteractive={false} />
    </ReactFlow>
  );
}

const ALL = "all";

/** The slim row under the title: which tree to show, then what needs you and what is ready, ranked by unblocks. */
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
}) {
  const { graph, root, onRoot, needsYou, ready, plan, visible, changes, onPoint } = props;
  const flow = useReactFlow();
  const focus = (id: NodeId) => {
    if (!visible.has(id)) return onRoot(ALL);
    const p = plan.positions.get(id);
    if (p) void flow.setCenter(p.x + NODE.width / 2, p.y + NODE.height / 2, { zoom: 1.25, duration: reducedMotion() ? 0 : 400 });
  };
  const chip = (p: Piece, prefix: string) => (
    <li key={p.node.id} data-testid={`${prefix}-${p.node.id}`}>
      <button
        type="button"
        className={`chip tone--${p.tone}`}
        onClick={() => focus(p.node.id)}
        onMouseEnter={() => onPoint(p.node.id)}
        onMouseLeave={() => onPoint(null)}
        onFocus={() => onPoint(p.node.id)}
        onBlur={() => onPoint(null)}
      >
        {(changes.get(p.node.id) ?? 0) > 0 && <span key={changes.get(p.node.id)} className="flash" aria-hidden="true" />}
        <Glyph tone={p.tone} />
        <span className="chip__title">{p.node.title}</span>
        <span className="chip__count">
          unblocks <b>{p.unblocks}</b>
        </span>
      </button>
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

/** Thread counts by status. Its marks double as the map's key. */
function Tally({ pieces }: { pieces: Piece[] }) {
  const threads = pieces.filter((p) => p.node.kind === "thread");
  const n = (tone: Tone) => threads.filter((p) => p.tone === tone).length;
  const entries: [Tone, string][] = [
    ["needs_you", `${n("needs_you")} need you`],
    ["building", `${n("building")} building`],
    ["ready", `${n("ready")} ready`],
    ["queued", `${n("queued")} queued`],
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

const CONNECTION_LABEL: Record<Connection, string> = { connecting: "Connecting", live: "Live", lost: "Reconnecting" };

export function App() {
  const { graph, connection } = useGraph();
  const plan = useMemo<Plan>(() => (graph ? layout(graph) : { positions: new Map(), paths: new Map() }), [graph]);
  const pieces = useMemo(() => (graph ? graph.nodes.map((n) => toPiece(graph, n)) : []), [graph]);
  const changes = useChangeCounts(pieces);
  const needsYou = pieces.filter((p) => p.tone === "needs_you").sort(byUnblocks);
  const ready = pieces.filter((p) => p.tone === "ready").sort(byUnblocks);

  const [root, setRoot] = useState<string>(ALL);
  const shownRoot = graph && graph.nodes.some((n) => n.id === root) ? root : ALL;
  const visible = useMemo(
    () => new Set(graph?.nodes.filter((n) => shownRoot === ALL || rootOf(graph, n.id) === shownRoot).map((n) => n.id)),
    [graph, shownRoot],
  );

  // Amber marks what is blocked on you: every Needs-you piece and all it unblocks, or, while one of
  // them is pointed at, only that one's.
  const [pointed, setPointed] = useState<NodeId | null>(null);
  const route = useMemo(() => {
    const from = needsYou.some((p) => p.node.id === pointed) ? [pointed!] : needsYou.map((p) => p.node.id);
    return new Set(graph ? from.flatMap((id) => [id, ...waiters(graph, id)]) : []);
  }, [graph, pointed, needsYou]);

  useEffect(() => {
    document.title = graph ? `${needsYou.length > 0 ? `(${needsYou.length}) ` : ""}${graph.feature}` : "agent-tree";
  }, [graph, needsYou.length]);

  return (
    <ReactFlowProvider>
      <div className="app">
        <header className="bar">
          <svg className="mark" viewBox="0 0 24 24" role="img" aria-label="agent-tree">
            <path d="M12 5v4.5M12 9.5c0 3-6 2-6 6V19M12 9.5c0 3 6 2 6 6V19" className="mark__line" />
            <rect x="9.4" y="2.4" width="5.2" height="5.2" rx="1.2" className="mark__dot" />
            <circle cx="6" cy="19" r="2.6" className="mark__dot" />
            <path d="M18 16.2l3 5.2h-6z" className="mark__dot mark__dot--attention" />
          </svg>
          <h1>{graph?.feature ?? "agent-tree"}</h1>
          {graph && <Tally pieces={pieces} />}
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
          />
        )}
        {connection === "lost" && graph && (
          <p className="banner" role="status">
            Lost the connection to <code>agent-tree serve</code>, so this plan may be out of date. Run <code>agent-tree open</code> to restart it. This
            page reconnects on its own.
          </p>
        )}
        <main className="map">
          {graph && graph.nodes.length > 0 ? (
            <Canvas
              key={shownRoot}
              graph={graph}
              pieces={pieces}
              plan={plan}
              visible={visible}
              route={route}
              pointed={pointed}
              changes={changes}
              onPoint={setPointed}
            />
          ) : graph ? (
            <Placeholder title="This plan has no pieces yet">
              Add one with <code>agent-tree add &lt;id&gt; --kind thread --mode build --title "…"</code>.
            </Placeholder>
          ) : connection === "live" ? (
            <Placeholder title="No plan in this repo yet">
              Start one with <code>agent-tree init "Feature name"</code>, then add pieces with <code>agent-tree add</code>.
            </Placeholder>
          ) : connection === "lost" ? (
            <Placeholder title="Can't reach agent-tree serve">
              Run <code>agent-tree open</code> in this repo. This page reconnects on its own.
            </Placeholder>
          ) : (
            <Placeholder title="Connecting to agent-tree serve" />
          )}
        </main>
      </div>
    </ReactFlowProvider>
  );
}
