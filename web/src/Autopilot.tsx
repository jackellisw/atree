import { useState } from "react";
import { z } from "zod";
import type { Graph } from "../../src/schema.js";
import { cls } from "./marks.js";

const DEFAULT_BUDGET = 0.8;
const Answer = z.object({ error: z.string() }).partial();

/** Turns autopilot on or off through the server, which then runs the pump. The new graph arrives on /events. */
async function toggle(on: boolean): Promise<string | null> {
  let res: Response;
  try {
    res = await fetch(`/autopilot?on=${on}`, { method: "POST", headers: { "X-Atree": "autopilot" } });
  } catch {
    return "Couldn't reach atree serve.";
  }
  if (res.ok) return null;
  const body: unknown = await res.json().catch(() => null);
  return Answer.safeParse(body).data?.error ?? `HTTP ${res.status}`;
}

/**
 * Whether autopilot is on, in the header, and a switch for it. With it on, every ready build piece starts on its own
 * while the 5-hour limit is under the budget; discuss pieces still wait for the user.
 */
export function Autopilot({ graph }: { graph: Graph }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const on = graph.autopilot?.on === true;
  const budget = Math.round((graph.autopilot?.budget ?? DEFAULT_BUDGET) * 100);
  const max = graph.max_builds ?? 1;
  const hint = on
    ? `Autopilot is on: up to ${max} build piece${max === 1 ? "" : "s"} start on their own while the 5-hour limit is under ${budget}%. Click to turn it off.`
    : "Autopilot is off. Turn it on to start every ready build piece on its own; discuss pieces still wait for you.";
  const flip = () => {
    setBusy(true);
    setError(null);
    void toggle(!on).then((err) => {
      setError(err);
      setBusy(false);
    });
  };
  return (
    <div className="open-in" data-testid="autopilot">
      <button
        type="button"
        role="switch"
        aria-checked={on}
        aria-label="Autopilot"
        aria-busy={busy}
        // The new state shows from /events before the pump that follows it is done; a click then waits for it.
        disabled={busy}
        title={error === null ? hint : `Couldn't change autopilot: ${error}`}
        className={cls("open-in__option", on && "is-chosen")}
        data-testid="autopilot-toggle"
        onClick={flip}
      >
        Autopilot {on ? `on · ${budget}%` : "off"}
      </button>
      {error !== null && (
        <span className="open-in__label" role="alert" data-testid="autopilot-error">
          {error}
        </span>
      )}
    </div>
  );
}
