import "./home.css";
import { useEffect, useState } from "react";
import type { HomePlan } from "../../src/registry.js";
import type { Status } from "../../src/schema.js";
import { Glyph } from "./marks.js";

/**
 * Every plan on this machine, from the registry at ~/.local/state/atree/plans.json, with what needs the user in each.
 * Served at /home by any repo's viewer. Each plan links to its own repo's viewer when one is running.
 */

/** How often the page asks again. The plans live in other repos, so no event stream covers them. */
const POLL_MS = 3000;

type Load = { state: "loading" } | { state: "failed"; message: string } | { state: "loaded"; plans: HomePlan[] };

function usePlans(): Load {
  const [load, setLoad] = useState<Load>({ state: "loading" });
  useEffect(() => {
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const ask = async () => {
      try {
        const res = await fetch("/plans", { cache: "no-store" });
        const body: unknown = await res.json();
        if (!res.ok) throw new Error((body as { error?: string }).error ?? `HTTP ${res.status}`);
        if (!stopped) setLoad({ state: "loaded", plans: body as HomePlan[] });
      } catch (err) {
        // Keep showing the last plans while the server is briefly away.
        if (!stopped) setLoad((was) => (was.state === "loaded" ? was : { state: "failed", message: err instanceof Error ? err.message : String(err) }));
      }
      if (!stopped) timer = setTimeout(ask, POLL_MS);
    };
    void ask();
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, []);
  return load;
}

const TALLY: [Status, (n: number) => string][] = [
  ["needs_you", (n) => `${n} need you`],
  ["building", (n) => `${n} building`],
  ["checking", (n) => `${n} checking`],
  ["queued", (n) => `${n} not started`],
];

function ago(iso: string, now: number): string {
  const s = Math.max(0, Math.round((now - Date.parse(iso)) / 1000));
  if (s < 60) return "just now";
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  if (h < 48) return `${h} h ago`;
  return `${Math.round(h / 24)} days ago`;
}

function PlanCard({ plan, now }: { plan: HomePlan; now: number }) {
  const total = Object.values(plan.counts).reduce((a, b) => a + b, 0);
  const name = plan.root.split("/").filter(Boolean).at(-1) ?? plan.root;
  return (
    <li className={`home-plan${plan.needs_you.length > 0 ? " home-plan--needs" : ""}`} data-testid="plan" aria-label={plan.feature ?? name}>
      <div className="home-plan__head">
        <h2 className="home-plan__feature">
          {plan.feature === null ? "No plan now" : plan.viewer === null ? plan.feature : <a href={plan.viewer}>{plan.feature}</a>}
        </h2>
        <span className="home-plan__repo" title={plan.root}>
          {name}
        </span>
        <span className="home-plan__when" title={plan.updated_at}>
          {ago(plan.updated_at, now)}
        </span>
      </div>
      {plan.feature !== null && (
        <ul className="tally home-plan__tally" data-testid="plan-tally">
          {TALLY.filter(([s]) => plan.counts[s] > 0).map(([s, text]) => (
            <li key={s}>
              <Glyph tone={s === "queued" ? "waiting" : s} />
              {text(plan.counts[s])}
            </li>
          ))}
          <li>
            <Glyph tone="done" />
            {plan.counts.done} of {total} done
          </li>
        </ul>
      )}
      {plan.needs_you.length > 0 && (
        <ol className="home-plan__needs" data-testid="plan-needs-you">
          {plan.needs_you.map((p) => {
            const body = (
              <>
                <Glyph tone="needs_you" />
                <span className="chip__title">{p.title}</span>
                {p.text !== null && <span className="doing doing--said">{p.text}</span>}
              </>
            );
            return (
              <li key={p.id}>
                {plan.viewer === null ? (
                  <span className="chip tone--needs_you">{body}</span>
                ) : (
                  <a className="chip tone--needs_you" href={plan.viewer} title={p.text ?? undefined}>
                    {body}
                  </a>
                )}
              </li>
            );
          })}
        </ol>
      )}
      {plan.feature === null ? (
        <p className="home-plan__off">
          Run <code>atree init</code> in <span title={plan.root}>{plan.root}</span> to start the next plan.
        </p>
      ) : (
        plan.viewer === null && (
          <p className="home-plan__off">
            No viewer running. Run <code>atree open</code> in <span title={plan.root}>{plan.root}</span>.
          </p>
        )
      )}
      {plan.archived.length > 0 && (
        <ol className="tally home-plan__tally" data-testid="plan-archived" aria-label="Archived plans">
          {plan.archived.map((a) => (
            <li key={a.dir} title={`.atree/history/${a.dir}`}>
              <Glyph tone="done" />
              {a.feature}, {a.pieces} {a.pieces === 1 ? "piece" : "pieces"}, archived {a.archived_at.slice(0, 10)}
            </li>
          ))}
        </ol>
      )}
    </li>
  );
}

export function Home() {
  const load = usePlans();
  const plans = load.state === "loaded" ? load.plans : [];
  const live = plans.filter((p) => p.feature !== null).length;
  const waiting = plans.reduce((n, p) => n + p.needs_you.length, 0);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(t);
  }, []);
  useEffect(() => {
    setNow(Date.now());
  }, [load]);
  useEffect(() => {
    document.title = `${waiting > 0 ? `(${waiting}) ` : ""}atree plans`;
  }, [waiting]);
  return (
    <main className="home">
      <header className="home__header">
        <h1>Plans on this machine</h1>
        {load.state === "loaded" && plans.length > 0 && (
          <p className="home__summary" data-testid="home-summary">
            {waiting === 0 ? "Nothing needs you" : `${waiting} ${waiting === 1 ? "piece needs" : "pieces need"} you`} across {live} {live === 1 ? "plan" : "plans"}
          </p>
        )}
      </header>
      {load.state === "loading" && <p className="home__empty">Loading</p>}
      {load.state === "failed" && <p className="home__empty">Could not read the plans: {load.message}</p>}
      {load.state === "loaded" && plans.length === 0 && (
        <p className="home__empty">
          No plans yet. <code>atree init</code> in a repo adds its plan here.
        </p>
      )}
      {plans.length > 0 && (
        <ol className="home__plans">
          {plans.map((p) => (
            <PlanCard key={p.root} plan={p} now={now} />
          ))}
        </ol>
      )}
    </main>
  );
}
