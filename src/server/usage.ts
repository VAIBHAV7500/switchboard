/**
 * Statusline samples (spool records with `kind: "status"`) → cost tables, and the dashboard's usage
 * summary. A process's spend is the sum of its counter's steps within a session (src/core/usage.ts costDelta); each step
 * is attributed to the sample's session and local day. Samples never touch the events table or the
 * session state machine.
 */
import { DEFAULT_HARNESS, descriptorFor } from "../core/harnesses";
import { isRecord } from "../core/json";
import { isIsoTimestamp } from "../core/time";
import type { SessionUsage, SpoolRecord, StatusSample, UsageSummary } from "../core/types";
import { costDelta, liveWindows, localDay, parseRateLimits, recentDays } from "../core/usage";
import type { Store } from "./db";

const finite = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0;

/** Latest figures from the sample, keeping the previous value for anything the sample lacks (e.g. ctx % is null early). */
function nextUsage(prev: SessionUsage | undefined, sample: StatusSample, spent: number, ts: string, hasCost: boolean): SessionUsage {
  const cw = sample.context_window;
  const pick = (value: number | undefined, previous: number | undefined) => (finite(value) ? value : previous);
  const contextPct = pick(cw?.used_percentage, prev?.contextPct);
  const inputTokens = pick(cw?.total_input_tokens, prev?.inputTokens);
  const outputTokens = pick(cw?.total_output_tokens, prev?.outputTokens);
  const contextWindow = pick(cw?.context_window_size, prev?.contextWindow);
  const model = sample.model?.display_name ?? sample.model?.id ?? prev?.model;
  const effort = sample.effort?.level ?? prev?.effort;
  return {
    ...(hasCost ? { costUsd: (prev?.costUsd ?? 0) + spent } : {}),
    sampleTs: ts,
    ...(contextPct !== undefined ? { contextPct } : {}),
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(contextWindow !== undefined ? { contextWindow } : {}),
    ...(model !== undefined ? { model } : {}),
    ...(effort !== undefined ? { effort } : {}),
  };
}

/** Applies one statusline sample. Returns the session it touched, or undefined if it was skipped. */
export function applyStatusRecord(store: Store, rec: SpoolRecord, offsetMinutes?: number): { sessionId: string } | undefined {
  // Ordering and counter cleanup compare timestamps as strings.
  if (!isIsoTimestamp(rec.ts)) return undefined;
  const sample = (isRecord(rec.payload) ? rec.payload : {}) as StatusSample;
  const sessionId = typeof sample.session_id === "string" && sample.session_id ? sample.session_id : undefined;
  if (!sessionId) return undefined;
  const sessionScoped = rec.harness !== undefined && rec.harness !== DEFAULT_HARNESS;
  const supportsCost = !sessionScoped || descriptorFor({ harness: rec.harness }).caps.costUsd;
  // The hook pid is process.ppid, which becomes 1 once claude exits and belongs to no live process.
  if (!sessionScoped && (rec.pid === undefined || rec.pid <= 1)) return undefined;
  const prev = store.getUsage(sessionId);
  if (prev && rec.ts < prev.sampleTs) return undefined;
  let spent = 0;
  const cost = sample.cost?.total_cost_usd;
  if (sessionScoped && supportsCost && finite(cost)) {
    spent = Math.max(0, cost - (prev?.costUsd ?? 0));
    if (spent > 0) store.addDailyCost(localDay(rec.ts, offsetMinutes), sessionId, spent);
  } else if (!sessionScoped && finite(cost) && rec.pid !== undefined) {
    const { delta, stale } = costDelta(store.getCounter(rec.pid), cost, rec.ts, sessionId);
    if (stale) return undefined;
    spent = delta;
    if (delta > 0) store.addDailyCost(localDay(rec.ts, offsetMinutes), sessionId, delta);
    store.putCounter(rec.pid, { sessionId, lastCost: cost, lastTs: rec.ts });
  }
  const usage = nextUsage(prev, sample, spent, rec.ts, supportsCost && (!sessionScoped || finite(cost) || prev?.costUsd !== undefined));
  if (sessionScoped && supportsCost && finite(cost)) usage.costUsd = cost;
  store.putUsage(sessionId, usage);
  const rateTs = sample.rate_limits_timestamp && isIsoTimestamp(sample.rate_limits_timestamp) ? sample.rate_limits_timestamp : rec.ts;
  for (const window of parseRateLimits(sample.rate_limits, rateTs)) store.putRateLimit(sessionScoped ? { ...window, harness: rec.harness } : window);
  return { sessionId };
}

/** Today's spend, the last `days` local days (zero-filled, oldest first) and the quota windows still open. */
export function usageSummary(store: Store, days: number, nowMs: number, offsetMinutes?: number): UsageSummary {
  const today = localDay(new Date(nowMs).toISOString(), offsetMinutes);
  const span = recentDays(today, Math.max(1, days));
  const totals = new Map(store.dailyTotals(span[0] ?? today).map((r) => [r.day, r.costUsd]));
  return {
    today,
    todayUsd: totals.get(today) ?? 0,
    days: span.map((day) => ({ day, costUsd: totals.get(day) ?? 0 })),
    rateLimits: liveWindows(store.rateLimits(), nowMs),
  };
}
