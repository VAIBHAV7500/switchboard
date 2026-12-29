import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { REPORT_USAGE, reportCommand } from "../../src/cli/report";
import { formatDuration } from "../../src/cli/stats";
import type { SessionStatus } from "../../src/core/types";
import { createStore, migrate, openDb, type Store } from "../../src/server/db";
import { compareRows, dayWindow, defaultWindows, localDayOf, localMidnight, parseWindow, windowMetrics, type WindowMetrics } from "../../src/server/report";
import { session, tmp } from "../helpers";

/** An instant `seconds` after local midnight of `day`. */
const atLocal = (day: string, seconds: number) => new Date(Date.parse(localMidnight(day)) + seconds * 1000).toISOString();
const HOUR = 3600;

function freshStore(home = tmp("sbreport-")): Store {
  const db = openDb(join(home, "switchboard.db"));
  migrate(db);
  return createStore(db);
}

/** Walks a session through statuses (each putSession records a transition when the status changes). */
function walk(store: Store, sessionId: string, steps: Array<[SessionStatus, string]>, extra: Parameters<typeof session>[0] = {}): void {
  for (const [status, ts] of steps) store.putSession(session({ sessionId, status, statusTs: ts, updatedAt: ts, startedAt: steps[0]?.[1] ?? ts, ...extra }));
}

describe("windows", () => {
  test("local calendar days, end inclusive; malformed or reversed ranges are refused", () => {
    const w = parseWindow("2026-11-27..2026-12-03");
    expect(w).toMatchObject({ from: "2026-11-27", to: "2026-12-03", days: 7, startIso: localMidnight("2026-11-27"), endIso: localMidnight("2026-12-04") });
    for (const bad of ["2026-11-27", "2026-12-03..2026-11-27", "2026-02-30..2026-03-01", "a..b", "2026-11-27..2026-11-28..2026-11-29", ""]) expect(parseWindow(bad)).toBeUndefined();
    expect(dayWindow("2026-11-28", "2026-11-28")?.days).toBe(1);
    expect(localDayOf(atLocal("2026-11-28", 23 * HOUR))).toBe("2026-11-28");
  });

  test("defaults: the first 7 days with data, and the last 7 complete days", () => {
    const store = freshStore();
    walk(store, "s1", [["idle", atLocal("2026-11-27", 10 * HOUR)], ["working", atLocal("2026-11-27", 11 * HOUR)]]);
    const w = defaultWindows(store, new Date(atLocal("2026-12-20", 9 * HOUR)));
    expect(w?.baseline).toMatchObject({ from: "2026-11-27", to: "2026-12-03" });
    expect(w?.compare).toMatchObject({ from: "2026-12-13", to: "2026-12-19" });
    expect(defaultWindows(freshStore(), new Date())).toBeUndefined();
  });
});

describe("window metrics", () => {
  // 2026-11-30 is a Monday; 2026-12-05 a Saturday.
  function seeded() {
    const store = freshStore();
    walk(
      store,
      "s1",
      [
        ["idle", atLocal("2026-11-30", 8 * HOUR)],
        ["needs_approval", atLocal("2026-11-30", 9 * HOUR)],
        ["working", atLocal("2026-11-30", 9 * HOUR + 60)], // 60 s
        ["waiting_for_input", atLocal("2026-11-30", 10 * HOUR)],
        ["working", atLocal("2026-11-30", 10 * HOUR + 600)], // 10 min: a long wait on Monday
        ["needs_approval", atLocal("2026-12-01", 9 * HOUR)],
        ["working", atLocal("2026-12-01", 9 * HOUR + 30)], // 30 s
        ["needs_approval", atLocal("2026-12-05", 9 * HOUR)],
        ["working", atLocal("2026-12-05", 9 * HOUR + 120)], // 120 s, Saturday
      ],
      { tmuxPane: "%1", tmuxSocket: "/tmp/s" },
    );
    walk(store, "s2", [["idle", atLocal("2026-12-01", 8 * HOUR)]]);
    walk(store, "s0", [["idle", atLocal("2026-11-20", 8 * HOUR)]], { tmuxPane: "%2" });
    store.putApproval({ id: "0000000000000001", sessionId: "s1", toolName: "Bash", summary: "Bash: ls", input: {}, createdAt: atLocal("2026-11-30", 9 * HOUR), waitUntil: atLocal("2026-11-30", 10 * HOUR) });
    store.resolveApproval("0000000000000001", { outcome: "allow", decidedVia: "web", decidedAt: atLocal("2026-11-30", 9 * HOUR + 60) });
    store.putApproval({ id: "0000000000000002", sessionId: "s1", toolName: "Bash", summary: "Bash: ls", input: {}, createdAt: atLocal("2026-12-01", 9 * HOUR), waitUntil: atLocal("2026-12-01", 10 * HOUR) });
    store.resolveApproval("0000000000000002", { decidedVia: "terminal", decidedAt: atLocal("2026-12-01", 9 * HOUR + 30) });
    return store;
  }

  test("medians by status, workdays (weekend excluded), dashboard share and tmux share", () => {
    const window = parseWindow("2026-11-30..2026-12-06")!;
    const m = windowMetrics(seeded(), window, atLocal("2026-12-20", 0));
    expect(m.needsApproval).toEqual({ count: 3, medianMs: 60_000 });
    expect(m.yourTurn).toEqual({ count: 1, medianMs: 600_000 });
    expect(m.workdays).toEqual({ active: 2, clean: 1 });
    expect(m.dashboard).toEqual({ web: 1, prompts: 3 });
    expect(m.tmux).toEqual({ inTmux: 1, total: 2 });
  });

  test("waits are counted in the window they started in; an empty window has no medians", () => {
    const store = seeded();
    expect(windowMetrics(store, parseWindow("2026-12-01..2026-12-01")!, atLocal("2026-12-20", 0)).needsApproval).toEqual({ count: 1, medianMs: 30_000 });
    const empty = windowMetrics(store, parseWindow("2026-12-10..2026-12-11")!, atLocal("2026-12-20", 0));
    expect(empty).toMatchObject({ needsApproval: { count: 0, medianMs: null }, workdays: { active: 0, clean: 0 }, dashboard: { web: 0, prompts: 0 }, tmux: { inTmux: 0, total: 0 } });
  });
});

describe("report rows", () => {
  const metrics = (over: Partial<WindowMetrics>): WindowMetrics => ({
    window: parseWindow("2026-11-27..2026-12-03")!,
    needsApproval: { count: 10, medianMs: 120_000 },
    yourTurn: { count: 10, medianMs: 240_000 },
    workdays: { active: 5, clean: 1 },
    dashboard: { web: 0, prompts: 10 },
    tmux: { inTmux: 2, total: 10 },
    ...over,
  });

  test("targets: −50% medians, ≥ 4 of 5 clean workdays, ≥ 70% from the dashboard, ≥ 80% in tmux", () => {
    const rows = compareRows(
      metrics({}),
      metrics({ needsApproval: { count: 12, medianMs: 50_000 }, yourTurn: { count: 9, medianMs: 200_000 }, workdays: { active: 5, clean: 4 }, dashboard: { web: 8, prompts: 10 }, tmux: { inTmux: 7, total: 10 } }),
      formatDuration,
    );
    expect(rows.map((r) => [r.metric, r.met, r.note])).toEqual([
      ["Median wait: needs approval", true, "−58%"],
      ["Median wait: your turn", false, "−17%"],
      ["Workdays with no wait > 5 min", true, undefined],
      ["Prompts answered from the dashboard", true, "80%"],
      ["New sessions in tmux", false, "70%"],
    ]);
    expect(rows[0]?.baseline).toBe("2m 0s (n=10)");
  });

  test("no data means no verdict, never a false pass", () => {
    const empty = metrics({ needsApproval: { count: 0, medianMs: null }, workdays: { active: 0, clean: 0 }, dashboard: { web: 0, prompts: 0 }, tmux: { inTmux: 0, total: 0 } });
    const rows = compareRows(metrics({}), empty, formatDuration);
    expect(rows.map((r) => r.met)).toEqual([undefined, false, undefined, undefined, undefined]);
    expect(rows[0]?.compare).toBe("— (n=0)");
  });
});

describe("sb report", () => {
  test("renders the table for explicit windows; overlapping windows are called out", () => {
    const home = tmp("sbreport-home-");
    const store = freshStore(home);
    walk(store, "s1", [["idle", atLocal("2026-11-30", 8 * HOUR)], ["needs_approval", atLocal("2026-11-30", 9 * HOUR)], ["working", atLocal("2026-11-30", 9 * HOUR + 60)]]);
    const r = reportCommand(["--baseline", "2026-11-30..2026-12-06", "--compare", "2026-12-07..2026-12-13"], { SWITCHBOARD_HOME: home }, new Date(atLocal("2026-12-20", 0)));
    expect(r.code).toBe(0);
    expect(r.text).toContain("Baseline 2026-11-30 → 2026-12-06 (7 days)   Compare 2026-12-07 → 2026-12-13 (7 days)");
    expect(r.text).toContain("Median wait: needs approval");
    expect(r.text).toContain("1m 0s (n=1)");
    expect(r.text).toContain("bun run measure:hooks");
    expect(r.text).not.toContain("overlap");
    expect(reportCommand(["--baseline", "2026-11-30..2026-12-06", "--compare", "2026-12-01..2026-12-07"], { SWITCHBOARD_HOME: home }).text).toContain("The windows overlap");
  });

  test("migrates an older database before rendering a report", () => {
    const home = tmp("sbreport-home-");
    const db = openDb(join(home, "switchboard.db"));
    migrate(db);
    walk(createStore(db), "old", [["working", atLocal("2026-11-30", 8 * HOUR)]]);
    db.run("ALTER TABLE session_usage DROP COLUMN has_cost");
    db.run("ALTER TABLE session_usage DROP COLUMN effort");
    db.close();
    const result = reportCommand([], { SWITCHBOARD_HOME: home }, new Date(atLocal("2026-12-20", 0)));
    expect(result.code).toBe(0);
    expect(result.text).toContain("Switchboard: success metrics");
  });

  test("bad arguments are a usage error; no database or no activity is explained", () => {
    const home = tmp("sbreport-home-");
    expect(reportCommand([], { SWITCHBOARD_HOME: home })).toEqual({ text: "No database yet. Run `sb install` and `sb start` first.", code: 1 });
    freshStore(home);
    expect(reportCommand([], { SWITCHBOARD_HOME: home })).toEqual({ text: "No recorded activity yet.", code: 1 });
    expect(reportCommand(["--baseline"], { SWITCHBOARD_HOME: home })).toEqual({ text: REPORT_USAGE, code: 2 });
    expect(reportCommand(["--compare", "last week"], { SWITCHBOARD_HOME: home })).toEqual({ text: REPORT_USAGE, code: 2 });
  });
});
