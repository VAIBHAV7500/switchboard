/** `sb stats`: wait-time baseline (how long sessions waited for you), from recorded status transitions. */
import { existsSync } from "node:fs";
import type { Env } from "../core/env";
import { appPaths } from "../core/paths";
import { createStore, openDb } from "../server/db";
import { computeMetrics, WAIT_STATUSES, type Metrics } from "../server/metrics";

const LABELS: Record<(typeof WAIT_STATUSES)[number], string> = { needs_approval: "Needs approval", waiting_for_input: "Your turn" };

export function formatDuration(ms: number | null): string {
  if (ms === null) return "—";
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m ${s % 60}s`;
  return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
}

export function parseDays(args: string[]): number {
  const i = args.indexOf("--days");
  const n = i >= 0 ? Number(args[i + 1]) : 7;
  return Number.isFinite(n) ? Math.min(90, Math.max(1, Math.floor(n))) : 7;
}

export function renderStats(m: Metrics): string {
  const header = ["WAIT", "COUNT", "MEDIAN", "P90", "MAX", ">5 MIN", "WAITING NOW"];
  const rows = WAIT_STATUSES.map((status) => {
    const s = m.byStatus[status];
    return [LABELS[status], String(s.count), formatDuration(s.medianMs), formatDuration(s.p90Ms), formatDuration(s.maxMs), String(s.over5m), String(s.open)];
  });
  const widths = header.map((h, i) => Math.max(h.length, ...rows.map((r) => (r[i] ?? "").length)));
  const table = [header, ...rows].map((r) => r.map((c, i) => c.padEnd(widths[i] ?? 0)).join("  ").trimEnd());
  return [`Wait times over the last ${m.days} day${m.days === 1 ? "" : "s"} (since ${m.since.slice(0, 16).replace("T", " ")} UTC)`, "", ...table].join("\n");
}

export function statsText(env: Env = process.env, days = 7, nowIso = new Date().toISOString()): { text: string; code: number } {
  const paths = appPaths(env);
  if (!existsSync(paths.db)) return { text: "No database yet. Run `sb install` and `sb start` first.", code: 1 };
  const db = openDb(paths.db);
  try {
    return { text: renderStats(computeMetrics(createStore(db), days, nowIso)), code: 0 };
  } catch (e) {
    return { text: `Metrics need the latest database schema. Restart the server (sb stop && sb start). (${e})`, code: 1 };
  } finally {
    db.close();
  }
}
