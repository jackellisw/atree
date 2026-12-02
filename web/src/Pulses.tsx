import { ViewportPortal, useReactFlow } from "@xyflow/react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { Graph, LogEntry, NodeId } from "../../src/schema.js";
import type { Plan } from "./layout.js";
import { type PulseRoute, pulseRoute } from "./pulse-route.js";

/** How fast a pulse runs along its line, in flow pixels a second, and how long it takes at the least and most. */
const SPEED = 420;
const DURATION = { min: 700, max: 2200 };
const DOT = 9;

type Running = PulseRoute & { key: number; kind: LogEntry["kind"] };

const reducedMotion = () => window.matchMedia("(prefers-reduced-motion: reduce)").matches;

/**
 * Animates told, asked, answered and merged entries along the line between the two pieces. Rendered inside React
 * Flow. `entries`: the log entries streamed since the page opened, oldest first.
 * Only entries that arrive after it mounts run, so showing another root does not replay the old ones.
 */
export function Pulses({ graph, plan, entries }: { graph: Graph; plan: Plan; entries: readonly LogEntry[] }) {
  const flow = useReactFlow();
  const seen = useRef(entries.length);
  const nextKey = useRef(0);
  const [running, setRunning] = useState<Running[]>([]);

  useEffect(() => {
    const fresh = entries.slice(seen.current);
    seen.current = entries.length;
    if (fresh.length === 0 || reducedMotion()) return;
    // The cards React Flow draws are the shown ones: a card another root's filter hides is not among them.
    const shown = new Set(flow.getNodes().map((n) => n.id as NodeId));
    const started = fresh.flatMap((entry): Running[] => {
      const route = pulseRoute(graph, plan, shown, entry);
      return route ? [{ ...route, key: nextKey.current++, kind: entry.kind }] : [];
    });
    if (started.length > 0) setRunning((before) => [...before, ...started]);
  }, [entries, graph, plan, flow]);

  if (running.length === 0) return null;
  const finish = (key: number) => setRunning((before) => before.filter((p) => p.key !== key));
  return (
    <ViewportPortal>
      {running.map((p) => (
        <Pulse key={p.key} pulse={p} onDone={() => finish(p.key)} />
      ))}
    </ViewportPortal>
  );
}

function Pulse({ pulse, onDone }: { pulse: Running; onDone: () => void }) {
  const line = useRef<SVGPathElement>(null);
  const glows = useRef<SVGGElement>(null);
  const dot = useRef<HTMLDivElement>(null);
  const done = useRef(onDone);
  done.current = onDone;
  useLayoutEffect(() => {
    const length = line.current!.getTotalLength();
    const duration = Math.min(DURATION.max, Math.max(DURATION.min, (length / SPEED) * 1000));
    const run = dot.current!.animate([{ offsetDistance: "0%" }, { offsetDistance: "100%" }], { duration, easing: "ease-in-out" });
    const glow = glows.current!.animate([{ opacity: 0 }, { opacity: 0.55, offset: 0.2 }, { opacity: 0.55, offset: 0.7 }, { opacity: 0 }], {
      duration,
    });
    run.onfinish = () => done.current();
    return () => {
      run.cancel();
      glow.cancel();
    };
  }, []);
  return (
    <>
      <svg style={{ position: "absolute", left: 0, top: 0, width: 1, height: 1, overflow: "visible", pointerEvents: "none" }} aria-hidden="true">
        <path ref={line} d={pulse.d} fill="none" stroke="none" />
        {/* Each line lights on its own: the joins between them pass behind cards, where no line is drawn. */}
        <g ref={glows} opacity={0} fill="none" stroke="var(--flow)" strokeWidth={2.5} strokeLinecap="round">
          {pulse.links.map((l) => (
            <path key={l.id} d={l.d} />
          ))}
        </g>
      </svg>
      <div
        ref={dot}
        className={`pulse pulse--${pulse.kind}`}
        data-testid="pulse"
        data-kind={pulse.kind}
        data-from={pulse.from}
        data-to={pulse.to}
        data-links={pulse.links.map((l) => l.id).join(" ")}
        aria-hidden="true"
        style={{
          position: "absolute",
          left: 0,
          top: 0,
          width: DOT,
          height: DOT,
          borderRadius: "50%",
          background: "var(--flow)",
          boxShadow: "0 0 0 3px color-mix(in srgb, var(--flow) 25%, transparent), 0 0 12px var(--flow)",
          offsetPath: `path("${pulse.d}")`,
          offsetRotate: "0deg",
          offsetDistance: "0%",
          pointerEvents: "none",
          zIndex: 10,
        }}
      />
    </>
  );
}
