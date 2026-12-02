import { useSyncExternalStore } from "react";
import { type NodeId, type PieceUsage, UsageReport } from "../../src/schema.js";

/** How often the viewer asks GET /usage again. The server streams no usage, and the files are small. */
export const POLL_MS = 5000;

let report: UsageReport | null = null;
const listeners = new Set<() => void>();
let timer: ReturnType<typeof setInterval> | undefined;

async function pull(): Promise<void> {
  let body: unknown;
  try {
    const res = await fetch("/usage");
    if (!res.ok) return;
    body = await res.json();
  } catch {
    return;
  }
  const parsed = UsageReport.safeParse(body);
  if (!parsed.success) return;
  // Only a change re-renders: the same answer keeps the same object.
  if (JSON.stringify(parsed.data) === JSON.stringify(report)) return;
  report = parsed.data;
  for (const listener of listeners) listener();
}

/** The first subscriber starts the polling and the last one stops it, so every card shares one request. */
function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  if (listeners.size === 1) {
    void pull();
    timer = setInterval(() => void pull(), POLL_MS);
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) {
      clearInterval(timer);
      timer = undefined;
    }
  };
}

/** The latest GET /usage answer, or null before the first one. */
export function useUsage(): UsageReport | null {
  return useSyncExternalStore(subscribe, () => report);
}

/** One piece's usage, or null when its session has reported none. */
export function usePieceUsage(id: NodeId): PieceUsage | null {
  const usage = useUsage();
  return usage?.pieces.find((p) => p.id === id)?.usage ?? null;
}

/** `$1.24`; a cost under a cent but above nothing is `<$0.01`. */
export function formatCost(usd: number): string {
  if (usd > 0 && usd < 0.005) return "<$0.01";
  return `$${usd.toFixed(2)}`;
}

const compact = new Intl.NumberFormat("en", { notation: "compact", maximumFractionDigits: 1 });
const whole = new Intl.NumberFormat("en");

/** `312.4K`. */
export const formatTokens = (n: number) => compact.format(n);
/** `312,400`. */
export const formatCount = (n: number) => whole.format(n);
