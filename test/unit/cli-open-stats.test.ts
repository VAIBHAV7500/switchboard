import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { dashboardUrl, openDashboard, type OpenDeps } from "../../src/cli/open";
import { formatDuration, parseDays, renderStats, statsText } from "../../src/cli/stats";
import { createStore, migrate, openDb } from "../../src/server/db";
import { at, session, tmp } from "../helpers";

function deps(healthy: boolean) {
  const lines: string[] = [];
  const opened: string[] = [];
  const home = tmp();
  migrate(openDb(join(home, "switchboard.db"))); // a server has run here
  const d: OpenDeps = { platform: "darwin", env: { SWITCHBOARD_HOME: home }, fetchHealth: async () => healthy, openUrl: (u) => opened.push(u), print: (l) => lines.push(l) };
  return { d, lines, opened };
}

describe("sb open", () => {
  test("refuses with a hint when the server is down", async () => {
    const { d, lines, opened } = deps(false);
    expect(await openDashboard(d)).toBe(1);
    expect(lines[0]).toContain("sb start");
    expect(opened).toHaveLength(0);
  });

  test("opens a one-time ticket URL (never the access token), and prints no secret", async () => {
    const { d, lines, opened } = deps(true);
    expect(await openDashboard(d)).toBe(0);
    expect(opened[0]).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/#ticket=[0-9a-f]{64}$/);
    const token = JSON.parse(readFileSync(join(d.env.SWITCHBOARD_HOME!, "config.json"), "utf8")).token as string;
    expect(opened[0]).not.toContain(token);
    expect(lines.join("\n")).not.toContain("ticket=");
  });

  test("--print prints the URL instead of opening it; each call is a new ticket", async () => {
    const { d, lines, opened } = deps(true);
    await openDashboard(d, { printOnly: true });
    await openDashboard(d, { printOnly: true });
    expect(opened).toHaveLength(0);
    expect(lines[0]).toContain("#ticket=");
    expect(lines[0]).not.toBe(lines[1]);
    expect(dashboardUrl(7430, "ab")).toBe("http://127.0.0.1:7430/#ticket=ab");
  });

  test("no database yet (the server never ran): explains instead of opening", async () => {
    const lines: string[] = [];
    const d: OpenDeps = { platform: "darwin", env: { SWITCHBOARD_HOME: tmp() }, fetchHealth: async () => true, openUrl: () => {}, print: (l) => lines.push(l) };
    expect(await openDashboard(d)).toBe(1);
    expect(lines[0]).toContain("sb start");
  });
});

describe("sb stats", () => {
  test("formatDuration and parseDays", () => {
    expect(formatDuration(null)).toBe("—");
    expect(formatDuration(42_000)).toBe("42s");
    expect(formatDuration(125_000)).toBe("2m 5s");
    expect(formatDuration(3_900_000)).toBe("1h 5m");
    expect(parseDays(["--days", "30"])).toBe(30);
    expect(parseDays(["--days", "999"])).toBe(90);
    expect(parseDays([])).toBe(7);
  });

  test("renders a row per wait type from recorded transitions", () => {
    const home = tmp();
    const db = openDb(join(home, "switchboard.db"));
    migrate(db);
    const store = createStore(db);
    store.putSession(session({ sessionId: "a", status: "working", statusTs: at(0) }));
    store.putSession(session({ sessionId: "a", status: "needs_approval", statusTs: at(10) }));
    store.putSession(session({ sessionId: "a", status: "working", statusTs: at(40) }));
    db.close();
    const { text, code } = statsText({ SWITCHBOARD_HOME: home }, 7, at(59));
    expect(code).toBe(0);
    expect(text).toContain("Needs approval  1");
    expect(text).toContain("30s");
    expect(renderStats({ days: 1, since: at(0), byStatus: { needs_approval: { count: 0, medianMs: null, p90Ms: null, maxMs: null, over5m: 0, open: 0 }, waiting_for_input: { count: 0, medianMs: null, p90Ms: null, maxMs: null, over5m: 0, open: 0 } } })).toContain("last 1 day ");
  });

  test("migrates an older database before reading metrics", () => {
    const home = tmp();
    const db = openDb(join(home, "switchboard.db"));
    migrate(db);
    createStore(db).putSession(session({ sessionId: "old", status: "working", statusTs: at(0) }));
    db.run("ALTER TABLE session_usage DROP COLUMN has_cost");
    db.run("ALTER TABLE session_usage DROP COLUMN effort");
    db.close();
    expect(statsText({ SWITCHBOARD_HOME: home }, 7, at(59)).code).toBe(0);
  });

  test("hints at setup when there is no database", () => {
    expect(statsText({ SWITCHBOARD_HOME: tmp() }).code).toBe(1);
  });
});
