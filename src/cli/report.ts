/** `sb report [--baseline A..B] [--compare C..D]`: success metrics, baseline vs comparison window. */
import { existsSync } from "node:fs";
import type { Env } from "../core/env";
import { appPaths } from "../core/paths";
import { createStore, openDb } from "../server/db";
import { compareRows, defaultWindows, parseWindow, windowMetrics, type DayWindow, type ReportRow } from "../server/report";
import { formatDuration } from "./stats";

export const REPORT_USAGE = "Usage: sb report [--baseline YYYY-MM-DD..YYYY-MM-DD] [--compare YYYY-MM-DD..YYYY-MM-DD]  (local dates, end inclusive)";
const FOOTER = "Not from the database: hook overhead `bun run measure:hooks` · cost accuracy `bun scripts/compare-ccusage.ts` · session coverage `sb doctor`";

function flag(argv: string[], name: string): string | undefined | null {
  const i = argv.indexOf(name);
  if (i < 0) return undefined;
  return argv[i + 1] ?? null;
}

const describe = (w: DayWindow) => `${w.from} → ${w.to} (${w.days} day${w.days === 1 ? "" : "s"})`;

export function renderReport(rows: ReportRow[], baseline: DayWindow, compare: DayWindow): string {
  const header = ["METRIC", "BASELINE", "COMPARE", "TARGET", "MET"];
  const body = rows.map((r) => [r.metric, r.baseline, r.compare, r.target, r.met === undefined ? "—" : `${r.met ? "✓" : "✗"}${r.note ? ` (${r.note})` : ""}`]);
  const widths = header.map((h, i) => Math.max(h.length, ...body.map((row) => (row[i] ?? "").length)));
  const table = [header, ...body].map((row) => row.map((c, i) => c.padEnd(widths[i] ?? 0)).join("  ").trimEnd());
  const overlap = baseline.startIso < compare.endIso && compare.startIso < baseline.endIso;
  const note = overlap ? ["", "The windows overlap, so this compares data with itself. Pass --compare with days after the baseline week."] : [];
  return ["Switchboard: success metrics", `Baseline ${describe(baseline)}   Compare ${describe(compare)}`, "", ...table, ...note, "", FOOTER].join("\n");
}

export function reportCommand(argv: string[], env: Env, now: Date = new Date()): { text: string; code: number } {
  const baselineArg = flag(argv, "--baseline");
  const compareArg = flag(argv, "--compare");
  if (baselineArg === null || compareArg === null) return { text: REPORT_USAGE, code: 2 };
  const paths = appPaths(env);
  if (!existsSync(paths.db)) return { text: "No database yet. Run `sb install` and `sb start` first.", code: 1 };
  const db = openDb(paths.db);
  try {
    const store = createStore(db);
    const defaults = defaultWindows(store, now);
    const baseline = baselineArg !== undefined ? parseWindow(baselineArg) : defaults?.baseline;
    const compare = compareArg !== undefined ? parseWindow(compareArg) : defaults?.compare;
    if ((baselineArg !== undefined && !baseline) || (compareArg !== undefined && !compare)) return { text: REPORT_USAGE, code: 2 };
    if (!baseline || !compare) return { text: "No recorded activity yet.", code: 1 };
    const nowIso = now.toISOString();
    return { text: renderReport(compareRows(windowMetrics(store, baseline, nowIso), windowMetrics(store, compare, nowIso), formatDuration), baseline, compare), code: 0 };
  } catch (e) {
    return { text: `The report needs the latest database schema. Restart the server (sb stop && sb start). (${e})`, code: 1 };
  } finally {
    db.close();
  }
}
