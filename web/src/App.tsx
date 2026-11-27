import {
  Background,
  Controls,
  type Edge as FlowEdge,
  type Node as FlowNode,
  Handle,
  MarkerType,
  type NodeProps,
  Position,
  ReactFlow,
  ReactFlowProvider,
  useReactFlow,
} from "@xyflow/react";
import { useEffect, useMemo, useState } from "react";
import { type Graph, type Node, type NodeId, type Status, headStatus, isDone, isReady, parseGraph, unblocks } from "../../src/schema.js";
import { CARD, type Point, layout, links } from "./layout.js";

type Tone = Status | "waiting";

/** Everything a node card shows. All of it is derived here from the stored graph. */
type Card = { node: Node; unblocks: number; ready: boolean; badge: { label: string; tone: Tone } };

const STATUS_LABEL: Record<Status, string> = {
  queued: "Queued",
  building: "Building",
  needs_you: "Needs you",
  done: "Done",
};

function toCard(graph: Graph, node: Node): Card {
  let badge: Card["badge"];
  if (node.kind === "thread") badge = { label: STATUS_LABEL[node.status], tone: node.status };
  else if (isDone(graph, node.id)) badge = { label: "Done", tone: "done" };
  else {
    const { done, total } = headStatus(graph, node.id);
    badge = { label: `Waiting ${done}/${total}`, tone: "waiting" };
  }
  return { node, unblocks: unblocks(graph, node.id), ready: isReady(graph, node.id), badge };
}

/** Most unblocking first; ties by id so the order is stable. */
const byUnblocks = (a: Card, b: Card) => b.unblocks - a.unblocks || a.node.id.localeCompare(b.node.id);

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

type CardNode = FlowNode<Card, "card">;

function CardView({ data }: NodeProps<CardNode>) {
  const { node, badge, ready } = data;
  return (
    <div className={`card card--${node.kind} tone--${badge.tone}`} data-testid={`node-${node.id}`}>
      <Handle type="target" position={Position.Left} isConnectable={false} />
      <div className="card__top">
        <span className="tag">{node.kind === "head" ? "head" : node.mode}</span>
        {ready && <span className="ready">Ready</span>}
        <span className="badge" data-testid={`status-${node.id}`}>
          {badge.label}
        </span>
      </div>
      <div className="card__title">{node.title}</div>
      <div className="card__meta">
        <code>{node.id}</code>
        <span>unblocks {data.unblocks}</span>
      </div>
      <Handle type="source" position={Position.Right} isConnectable={false} />
    </div>
  );
}

const nodeTypes = { card: CardView };

function Canvas({ graph, positions }: { graph: Graph; positions: Map<NodeId, Point> }) {
  const nodes = useMemo<CardNode[]>(
    () => graph.nodes.map((n) => ({ id: n.id, type: "card", position: positions.get(n.id)!, data: toCard(graph, n) })),
    [graph, positions],
  );
  const edges = useMemo<FlowEdge[]>(
    () =>
      links(graph).map((l) => ({
        id: l.id,
        source: l.source,
        target: l.target,
        className: `edge--${l.kind}${isDone(graph, l.source) ? " edge--done" : ""}`,
        markerEnd: { type: MarkerType.ArrowClosed, width: 18, height: 18 },
      })),
    [graph],
  );
  if (nodes.length === 0) {
    return <div className="placeholder">No pieces yet. Add some with agent-tree add.</div>;
  }
  return (
    <ReactFlow
      nodes={nodes}
      edges={edges}
      nodeTypes={nodeTypes}
      nodesDraggable={false}
      nodesConnectable={false}
      elementsSelectable={false}
      fitView
      fitViewOptions={{ padding: "48px", maxZoom: 1.1 }}
      minZoom={0.2}
    >
      <Background gap={24} />
      <Controls showInteractive={false} />
    </ReactFlow>
  );
}

function Queue({ cards, positions }: { cards: Card[]; positions: Map<NodeId, Point> }) {
  const flow = useReactFlow();
  const focus = (id: NodeId) => {
    const p = positions.get(id);
    if (p) void flow.setCenter(p.x + CARD.width / 2, p.y + CARD.height / 2, { zoom: 1.1, duration: 400 });
  };
  const needsYou = cards.filter((c) => c.node.kind === "thread" && c.node.status === "needs_you").sort(byUnblocks);
  const ready = cards.filter((c) => c.ready).sort(byUnblocks);
  const item = (c: Card, prefix: string) => (
    <li key={c.node.id} data-testid={`${prefix}-${c.node.id}`}>
      <button type="button" onClick={() => focus(c.node.id)}>
        <span className="item__title">{c.node.title}</span>
        <span className="item__meta">
          <code>{c.node.id}</code>
          <span className="item__unblocks">unblocks {c.unblocks}</span>
        </span>
      </button>
    </li>
  );
  return (
    <aside className="queue">
      <section>
        <h2>
          Needs you <span className="count">{needsYou.length}</span>
        </h2>
        <p className="hint">Answer the one that unblocks the most first.</p>
        <ol data-testid="needs-you" className="needs-you">
          {needsYou.map((c) => item(c, "needs-you"))}
        </ol>
        {needsYou.length === 0 && <p className="empty">Nothing is waiting on you.</p>}
      </section>
      <section>
        <h2>
          Ready to launch <span className="count">{ready.length}</span>
        </h2>
        <ol data-testid="ready" className="ready-list">
          {ready.map((c) => item(c, "ready"))}
        </ol>
        {ready.length === 0 && <p className="empty">Nothing is ready.</p>}
      </section>
    </aside>
  );
}

const CONNECTION_LABEL: Record<Connection, string> = { connecting: "Connecting", live: "Live", lost: "Reconnecting" };

export function App() {
  const { graph, connection } = useGraph();
  const positions = useMemo(() => (graph ? layout(graph) : new Map<NodeId, Point>()), [graph]);
  const cards = useMemo(() => (graph ? graph.nodes.map((n) => toCard(graph, n)) : []), [graph]);
  const threads = cards.filter((c) => c.node.kind === "thread");
  const done = threads.filter((c) => c.badge.tone === "done").length;
  return (
    <ReactFlowProvider>
      <div className="app">
        <header>
          <div className="title">
            <span className="brand">agent-tree</span>
            <h1>{graph?.feature ?? "No graph yet"}</h1>
          </div>
          {graph && (
            <span className="progress">
              {done}/{threads.length} pieces done
            </span>
          )}
          <span className={`connection connection--${connection}`}>{CONNECTION_LABEL[connection]}</span>
        </header>
        <main>
          <div className="canvas">
            {graph ? (
              <Canvas graph={graph} positions={positions} />
            ) : (
              <div className="placeholder">
                {connection === "live" ? "Waiting for .agent-tree/graph.json. Run agent-tree init." : "Connecting to agent-tree serve."}
              </div>
            )}
          </div>
          <Queue cards={cards} positions={positions} />
        </main>
      </div>
    </ReactFlowProvider>
  );
}
