/**
 * Success metrics for a window of local calendar days, and a baseline-vs-comparison
 * report with their targets. Waits are counted in the window they started in (as `sb stats` does).
 * Hook overhead, cost accuracy and session coverage live outside the database (see their scripts).
 */
import type { Store } from "./db";
import { LONG_WAIT_MS, percentile, waitIntervals, type WaitInterval } from "./metrics";

const DAY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

export interface DayWindow {
  /** First local day (YYYY-MM-DD). */
  from: string;
  /** Last local day, inclusive. */
  to: string;
  startIso: string;
  endIso: string;
  days: number;
}

/** Local midnight at the start of `day` plus `add` days, as ISO (local date arithmetic, so DST is handled). */
export function localMidnight(day: string, add = 0): string {
  const [, y, m, d] = day.match(DAY_RE) ?? [];
  return new Date(Number(y), Number(m) - 1, Number(d) + add).toISOString();
}

/** The local calendar day of an instant. */
export function localDayOf(iso: string): string {
  const d = new Date(iso);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

export function dayWindow(from: string, to: string): DayWindow | undefined {
  if (!DAY_RE.test(from) || !DAY_RE.test(to) || localDayOf(localMidnight(from)) !== from || localDayOf(localMidnight(to)) !== to || from > to) return undefined;
  const startIso = localMidnight(from);
  const endIso = localMidnight(to, 1);
  return { from, to, startIso, endIso, days: Math.round((Date.parse(endIso) - Date.parse(startIso)) / 86_400_000) };
}

/** "2026-11-27..2026-12-03" → that window, or undefined if malformed. */
export function parseWindow(text: string): DayWindow | undefined {
  const [from, to, extra] = text.split("..");
  return from && to && extra === undefined ? dayWindow(from, to) : undefined;
}

export interface WaitStat {
  count: number;
  medianMs: number | null;
}

export interface WindowMetrics {
  window: DayWindow;
  needsApproval: WaitStat;
  yourTurn: WaitStat;
  /** Mon–Fri days with at least one wait, and how many of them had none over 5 minutes. */
  workdays: { active: number; clean: number };
  /** Permission prompts in the window, and how many were answered from the dashboard. */
  dashboard: { web: number; prompts: number };
  /** Sessions first seen in the window, and how many ran in tmux. */
  tmux: { inTmux: number; total: number };
}

function waitStat(intervals: WaitInterval[]): WaitStat {
  const closed = intervals.filter((i) => i.end).map((i) => i.durationMs).sort((a, b) => a - b);
  return { count: closed.length, medianMs: percentile(closed, 0.5) };
}

function workdays(intervals: WaitInterval[]): { active: number; clean: number } {
  const byDay = new Map<string, boolean>();
  for (const i of intervals) {
    const day = localDayOf(i.start);
    const weekday = new Date(localMidnight(day)).getDay();
    if (weekday === 0 || weekday === 6) continue;
    byDay.set(day, (byDay.get(day) ?? false) || i.durationMs > LONG_WAIT_MS);
  }
  return { active: byDay.size, clean: [...byDay.values()].filter((long) => !long).length };
}

export function windowMetrics(store: Store, window: DayWindow, nowIso: string): WindowMetrics {
  const inWindow = (iso: string) => iso >= window.startIso && iso < window.endIso;
  const intervals = waitIntervals(store.transitionsSince(window.startIso), nowIso).filter((i) => inWindow(i.start));
  const approvalsWaits = intervals.filter((i) => i.status === "needs_approval");
  const sessions = store.listSessions({ all: true }).filter((s) => inWindow(s.startedAt));
  return {
    window,
    needsApproval: waitStat(approvalsWaits),
    yourTurn: waitStat(intervals.filter((i) => i.status === "waiting_for_input")),
    workdays: workdays(intervals.filter((i) => i.end)),
    dashboard: { web: store.approvalsBetween(window.startIso, window.endIso).filter((a) => a.decidedVia === "web").length, prompts: approvalsWaits.length },
    tmux: { inTmux: sessions.filter((s) => s.tmuxPane).length, total: sessions.length },
  };
}

/** Default windows: the first 7 days with data (the observe-only baseline) and the last 7 complete days. */
export function defaultWindows(store: Store, now: Date): { baseline: DayWindow; compare: DayWindow } | undefined {
  const first = store.transitionsSince("")[0]?.ts;
  if (!first) return undefined;
  const today = localDayOf(now.toISOString());
  const firstDay = localDayOf(first);
  const yesterday = localDayOf(localMidnight(today, -1));
  const baseline = dayWindow(firstDay, localDayOf(localMidnight(firstDay, 6)));
  const compare = dayWindow(localDayOf(localMidnight(today, -7)), yesterday < firstDay ? firstDay : yesterday);
  return baseline && compare ? { baseline, compare } : undefined;
}

export interface ReportRow {
  metric: string;
  baseline: string;
  compare: string;
  target: string;
  /** undefined: not enough data to judge. */
  met?: boolean;
  note?: string;
}

const pct = (n: number, d: number) => (d === 0 ? undefined : n / d);
const showPct = (r: number | undefined) => (r === undefined ? "—" : `${Math.round(r * 100)}%`);

export function compareRows(b: WindowMetrics, c: WindowMetrics, duration: (ms: number | null) => string): ReportRow[] {
  const waitRow = (metric: string, x: WaitStat, y: WaitStat): ReportRow => {
    const change = x.medianMs && y.medianMs !== null ? (y.medianMs - x.medianMs) / x.medianMs : undefined;
    return {
      metric,
      baseline: `${duration(x.medianMs)} (n=${x.count})`,
      compare: `${duration(y.medianMs)} (n=${y.count})`,
      target: "−50%",
      ...(change !== undefined ? { met: change <= -0.5, note: `${change > 0 ? "+" : "−"}${Math.abs(Math.round(change * 100))}%` } : {}),
    };
  };
  const clean = pct(c.workdays.clean, c.workdays.active);
  const web = pct(c.dashboard.web, c.dashboard.prompts);
  const tmux = pct(c.tmux.inTmux, c.tmux.total);
  return [
    waitRow("Median wait: needs approval", b.needsApproval, c.needsApproval),
    waitRow("Median wait: your turn", b.yourTurn, c.yourTurn),
    {
      metric: "Workdays with no wait > 5 min",
      baseline: `${b.workdays.clean} of ${b.workdays.active}`,
      compare: `${c.workdays.clean} of ${c.workdays.active}`,
      target: "≥ 4 of 5",
      ...(clean !== undefined ? { met: clean >= 0.8 } : {}),
    },
    {
      metric: "Prompts answered from the dashboard",
      baseline: `${b.dashboard.web} of ${b.dashboard.prompts}`,
      compare: `${c.dashboard.web} of ${c.dashboard.prompts}`,
      target: "≥ 70%",
      ...(web !== undefined ? { met: web >= 0.7, note: showPct(web) } : {}),
    },
    {
      metric: "New sessions in tmux",
      baseline: `${b.tmux.inTmux} of ${b.tmux.total}`,
      compare: `${c.tmux.inTmux} of ${c.tmux.total}`,
      target: "≥ 80%",
      ...(tmux !== undefined ? { met: tmux >= 0.8, note: showPct(tmux) } : {}),
    },
  ];
}
