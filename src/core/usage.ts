/**
 * Cost / context / quota arithmetic for statusline samples. Claude Code's `cost.total_cost_usd` is a
 * per-process cumulative counter that can reset (e.g. on /clear), so spend is the sum of a process's
 * positive steps — never a sum of per-session totals. Pure: no I/O.
 */
import type { RateLimitName, RateLimitWindow, StatusSample } from "./types";

export interface CounterState {
  lastCost: number;
  lastTs: string;
}

/**
 * Spend since the previous sample of the same claude process: an increase is new spend, a drop means
 * the counter reset (so the whole new value is new spend), an older sample is stale and ignored.
 * A process's first sample is a baseline and books zero.
 */
export function costDelta(prev: CounterState | undefined, cost: number, ts: string): { delta: number; stale: boolean } {
  // The lifetime total may predate SwitchBoard (statusline added late), or have been booked by an
  // earlier process (claude --resume restores the session cost), so the first sample is a baseline.
  // The liveness sweep drops dead processes' counters, giving reused pids the same treatment.
  if (!prev) return { delta: 0, stale: false };
  if (ts < prev.lastTs) return { delta: 0, stale: true };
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
