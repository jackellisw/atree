import { useEffect, useState } from "react";
import type { LimitWindow } from "../../src/schema.js";
import { cls } from "./marks.js";
import "./usage.css";
import { formatCost, useUsage } from "./useUsage.js";

/** At or above this share of a window, its bar turns to the alarm colour: autopilot's default budget. */
const HIGH = 0.8;

const WINDOWS = [
  { key: "five_hour", short: "5h", name: "5-hour limit" },
  { key: "seven_day", short: "Week", name: "Weekly limit" },
] as const;

const time = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" });
const dayAndTime = new Intl.DateTimeFormat(undefined, { weekday: "short", hour: "numeric", minute: "2-digit" });
const DAY_MS = 24 * 60 * 60 * 1000;

/** `resets 3:40 PM` within a day, `resets Fri 9:00 AM` after that, and `reset` once the time has passed. */
export function resetText(resetsAt: string | null, now: number): string | null {
  if (resetsAt === null) return null;
  const at = Date.parse(resetsAt);
  if (at <= now) return "reset";
  return `resets ${(at - now < DAY_MS ? time : dayAndTime).format(at)}`;
}

/** The clock, a minute at a time, so a window whose reset time passes empties without a new reading. */
function useMinute(): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const tick = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(tick);
  }, []);
  return now;
}

function Window({ id, short, name, window, now }: { id: string; short: string; name: string; window: LimitWindow; now: number }) {
  const reset = resetText(window.resets_at, now);
  // A window that has reset since the reading is empty, whatever the reading said.
  const used = reset === "reset" ? 0 : Math.min(window.utilization, 1);
  const percent = Math.round(used * 100);
  const full = reset === null ? `${name}: ${percent}% used` : `${name}: ${percent}% used, ${reset}`;
  return (
    <span className={cls("limit", used >= HIGH && "limit--high")} data-testid={`usage-${id}`} title={full}>
      <span className="limit__name">{short}</span>
      <span className="limit__meter" role="meter" aria-label={name} aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent} aria-valuetext={full}>
        <span style={{ width: `${percent}%` }} />
      </span>
      <span className="limit__percent">{percent}%</span>
      {reset !== null && <span className="limit__reset">{reset}</span>}
    </span>
  );
}

/**
 * The model limits in the header: how much of the 5-hour and weekly windows is used and when each resets, and what
 * the plan's pieces have cost so far, from GET /usage. Nothing until a session has reported either.
 */
export function UsageBar() {
  const usage = useUsage();
  const now = useMinute();
  if (usage === null) return null;
  const { limits, pieces } = usage;
  const shown = WINDOWS.flatMap((w) => {
    const window = limits?.[w.key];
    return window === undefined ? [] : [{ ...w, window }];
  });
  if (shown.length === 0 && pieces.length === 0) return null;
  const cost = pieces.reduce((sum, p) => sum + p.usage.cost, 0);
  return (
    <div className="usage-bar" data-testid="usage-bar" role="group" aria-label="Model usage">
      {shown.map((w) => (
        <Window key={w.key} id={w.key} short={w.short} name={w.name} window={w.window} now={now} />
      ))}
      {pieces.length > 0 && (
        <span className="usage-bar__cost" data-testid="usage-cost" title={`The plan's pieces have cost ${formatCost(cost)} so far`}>
          {formatCost(cost)}
        </span>
      )}
    </div>
  );
}
