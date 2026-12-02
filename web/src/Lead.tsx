import type { Graph, LogEntry } from "../../src/schema.js";
import "./lead.css";

/** Whether a log entry went to the lead or came from it: a question, an answer, a report or the lead's own start. */
export function involvesLead(e: LogEntry): boolean {
  return e.to === "lead" || e.data?.asked === "lead" || e.data?.lead === true || e.text.startsWith("The lead ");
}

const time = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" });

/**
 * The plan's lead session as its own card above the plan, while one runs: it takes failed checks, conflicts and
 * questions before the user. `entries`: the log entries streamed since the page opened; the card shows the latest
 * one that went to or came from the lead.
 */
export function Lead({ graph, entries }: { graph: Graph; entries: readonly LogEntry[] }) {
  const session = graph.lead_session_id;
  if (session === undefined) return null;
  const latest = entries.findLast(involvesLead);
  return (
    <section className="lead" aria-label="Lead session" data-testid="lead">
      <div className="card lead__card">
        <div className="card__top">
          <span className="card__kind">Lead</span>
          <span className="card__mode">{session}</span>
        </div>
        <p className="lead__title">Takes failed checks, conflicts and questions before you</p>
        <p className="lead__latest" data-testid="lead-latest">
          {latest === undefined ? (
            "Waiting for questions and reports"
          ) : (
            <>
              <time dateTime={latest.at}>{time.format(Date.parse(latest.at))}</time> {latest.text}
            </>
          )}
        </p>
        <div className="card__status">
          <span className="lead__dot" aria-hidden="true" />
          <span data-testid="lead-status">Running</span>
        </div>
      </div>
    </section>
  );
}
