import type { Activity } from "../../src/schema.js";

/** Head: a goal. Draft: a planned thread no session has started. Thread: a thread a session has started. */
export type Kind = "head" | "draft" | "thread";
export type Tone = "waiting" | "blocked" | "ready" | "building" | "needs_you" | "checking" | "done";

export const KIND_LABEL: Record<Kind, string> = { head: "Head", draft: "Draft", thread: "Thread" };

export function Glyph({ tone, head = false }: { tone: Tone; head?: boolean }) {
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
      case "blocked":
        return <circle cx="8" cy="8" r="5.25" className="g-hollow" />;
      case "ready":
        return <path d="M8 1.9L14.1 8 8 14.1 1.9 8z" className="g-hollow" />;
      case "building":
        return <circle cx="8" cy="8" r="6" className="g-fill" />;
      case "needs_you":
        return <path d="M8 1.6l6.6 12.1H1.4z" className="g-fill" />;
      case "checking":
        // Half full: its work is in, and the check on the combined code has not finished.
        return (
          <>
            <circle cx="8" cy="8" r="5.6" className="g-hollow" />
            <path d="M8 2.4a5.6 5.6 0 0 1 0 11.2z" className="g-fill" />
          </>
        );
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

export const cls = (...names: (string | false)[]) => names.filter(Boolean).join(" ");

/** What a session asks or says gets a second line when there is room. Tool lines change often, so they keep to one. */
const WORTH_TWO_LINES = new Set<Activity["kind"]>(["permission", "said"]);

/** The latest thing a session did. A new text remounts it, which plays its quiet change cue. */
export function Doing({ activity, room = 1, testId }: { activity: Activity; room?: 1 | 2; testId?: string }) {
  const two = room === 2 && WORTH_TWO_LINES.has(activity.kind);
  return (
    <span
      key={activity.text}
      className={cls("doing", `doing--${activity.kind}`, two && "doing--two")}
      data-testid={testId}
      title={activity.text}
    >
      {activity.text}
    </span>
  );
}
