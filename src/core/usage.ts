/**
 * Cost / context / quota arithmetic for statusline samples. Claude Code's `cost.total_cost_usd` is a
 * per-process cumulative counter that can reset or be restored, so spend is the sum of its steps
 * within each session — never a sum of per-session totals. Pure: no I/O.
 */
import type { RateLimitName, RateLimitWindow, StatusSample } from "./types";

export interface CounterState {
  sessionId: string;
  lastCost: number;
  lastTs: string;
}

/**
 * The first sample of a process or after a session switch is a zero baseline. Within a session,
 * an increase is spend and a drop is a reset whose whole new value is spend; older samples are stale.
 */
export function costDelta(prev: CounterState | undefined, cost: number, ts: string, sessionId: string): { delta: number; stale: boolean } {
  if (prev && ts < prev.lastTs) return { delta: 0, stale: true };
  // First samples and session switches are baselines: totals may predate Switchboard, and claude --resume / in-process /resume restore them.
  // This assumes a sample before spend (statusline renders at startup and every message change); otherwise the first turn goes uncounted.
  // Real spool data agreed: every startup's first sample was $0 and no turn-end sample was missed.
  // scripts/e2e-phase3.ts checks this at startup and after /clear.
  if (!prev || prev.sessionId !== sessionId) return { delta: 0, stale: false };
  return { delta: cost >= prev.lastCost ? cost - prev.lastCost : cost, stale: false };
}

/** Local calendar day (YYYY-MM-DD) of an ISO timestamp; the offset defaults to this machine's, DST-aware. */
export function localDay(iso: string, offsetMinutes?: number): string {
  const ms = Date.parse(iso);
  const offset = offsetMinutes ?? -new Date(ms).getTimezoneOffset();
  return new Date(ms + offset * 60_000).toISOString().slice(0, 10);
}

/** The local days from `today` back `count - 1` days, oldest first. */
export function recentDays(today: string, count: number): string[] {
  const base = Date.parse(`${today}T00:00:00Z`);
  return Array.from({ length: count }, (_, i) => new Date(base - (count - 1 - i) * 86_400_000).toISOString().slice(0, 10));
}

const WINDOWS: RateLimitName[] = ["five_hour", "seven_day", "spend_limit"];
const finite = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);

/** Quota windows present in a sample (each may be absent; spend_limit may exceed 100%). */
export function parseRateLimits(limits: StatusSample["rate_limits"], sampleTs: string): RateLimitWindow[] {
  if (!limits) return [];
  const out: RateLimitWindow[] = [];
  for (const window of WINDOWS) {
    const w = limits[window];
    const usedPct = finite(w?.used_percentage);
    if (!w || usedPct === undefined || usedPct < 0) continue;
    const resetsAt = finite(w.resets_at);
    const usedUsd = finite(w.used_usd);
    const limitUsd = finite(w.limit_usd);
    out.push({
      window,
      usedPct,
      sampleTs,
      ...(resetsAt !== undefined ? { resetsAt } : {}),
      ...(usedUsd !== undefined ? { usedUsd } : {}),
      ...(limitUsd !== undefined ? { limitUsd } : {}),
      ...(typeof w.period === "string" ? { period: w.period } : {}),
    });
  }
  return out;
}

/** Windows still open at `nowMs` (Claude Code drops a window once its reset time passes). */
export function liveWindows(windows: RateLimitWindow[], nowMs: number): RateLimitWindow[] {
  return windows.filter((w) => w.resetsAt === undefined || w.resetsAt * 1000 > nowMs);
}

/** `$0.00`, `$0.004` under a cent, otherwise two decimals. */
export function formatCost(usd: number): string {
  if (!(usd > 0)) return "$0.00";
  return usd < 0.01 ? `$${usd.toFixed(3)}` : `$${usd.toFixed(2)}`;
}
