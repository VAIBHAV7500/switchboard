/**
 * Wait-time metrics for the observe-only baseline: how long sessions sit in
 * needs_approval / waiting_for_input before the user responds. Pure.
 */
import type { SessionStatus } from "../core/types";
import type { Store, Transition } from "./db";

export const WAIT_STATUSES = ["needs_approval", "waiting_for_input"] as const;
export type WaitStatus = (typeof WAIT_STATUSES)[number];
export const LONG_WAIT_MS = 5 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

export interface WaitInterval {
  sessionId: string;
  status: WaitStatus;
  start: string;
  end?: string;
  durationMs: number;
}

export interface WaitSummary {
  count: number;
  medianMs: number | null;
  p90Ms: number | null;
  maxMs: number | null;
  over5m: number;
  open: number;
}

export interface Metrics {
  days: number;
  since: string;
  byStatus: Record<WaitStatus, WaitSummary>;
}

const isWait = (s: SessionStatus | null): s is WaitStatus => s !== null && (WAIT_STATUSES as readonly string[]).includes(s);

function groupBySession(transitions: Transition[]): Map<string, Transition[]> {
  const groups = new Map<string, Transition[]>();
  for (const t of transitions) groups.set(t.sessionId, [...(groups.get(t.sessionId) ?? []), t]);
  return groups;
}

/** Pair each entry into a wait status with the next transition. A finished turn that is then closed is not a wait. */
export function waitIntervals(transitions: Transition[], nowIso: string): WaitInterval[] {
  const out: WaitInterval[] = [];
  for (const [sessionId, list] of groupBySession(transitions)) {
    const sorted = [...list].sort((a, b) => a.ts.localeCompare(b.ts));
    sorted.forEach((t, i) => {
      if (!isWait(t.to)) return;
      const next = sorted[i + 1];
      if (next?.to === "ended" && t.to === "waiting_for_input") return;
      const end = next?.ts;
      out.push({ sessionId, status: t.to, start: t.ts, ...(end ? { end } : {}), durationMs: Date.parse(end ?? nowIso) - Date.parse(t.ts) });
    });
  }
  return out;
}

/** Nearest-rank percentile of an ascending array. */
export function percentile(sortedAsc: number[], p: number): number | null {
  if (sortedAsc.length === 0) return null;
  return sortedAsc[Math.max(0, Math.ceil(p * sortedAsc.length) - 1)] ?? null;
}

function summarizeOne(intervals: WaitInterval[]): WaitSummary {
  const closed = intervals.filter((i) => i.end).map((i) => i.durationMs).sort((a, b) => a - b);
  return {
    count: closed.length,
    medianMs: percentile(closed, 0.5),
    p90Ms: percentile(closed, 0.9),
    maxMs: closed.at(-1) ?? null,
    over5m: closed.filter((d) => d > LONG_WAIT_MS).length,
    open: intervals.filter((i) => !i.end).length,
  };
}

export function summarize(intervals: WaitInterval[]): Record<WaitStatus, WaitSummary> {
  return {
    needs_approval: summarizeOne(intervals.filter((i) => i.status === "needs_approval")),
    waiting_for_input: summarizeOne(intervals.filter((i) => i.status === "waiting_for_input")),
  };
}

export function computeMetrics(store: Store, days: number, nowIso: string): Metrics {
  const since = new Date(Date.parse(nowIso) - days * DAY_MS).toISOString();
  return { days, since, byStatus: summarize(waitIntervals(store.transitionsSince(since), nowIso)) };
}
