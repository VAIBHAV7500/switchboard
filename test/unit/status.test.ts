import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { activityText, relativeTime, renderStatus, sortForStatus, statusText, terminalSafe } from "../../src/cli/status";
import { createStore, migrate, openDb } from "../../src/server/db";
import { at, session, tmp } from "../helpers";

const NOW = Date.parse(at(59));

describe("renderStatus", () => {
  test("renders an aligned table, most urgent first, with pane and truncated activity", () => {
    const text = renderStatus(
      [
        session({ sessionId: "aaaaaaaa-1", status: "working", currentActivity: "Bash: npm test", updatedAt: at(50) }),
        session({ sessionId: "bbbbbbbb-2", status: "needs_approval", tmuxPane: "%3", pendingPermission: { toolName: "Bash", summary: "Bash: rm -rf build", since: at(40) }, updatedAt: at(40) }),
        session({ sessionId: "cccccccc-3", status: "waiting_for_input", lastMessage: "x".repeat(200), updatedAt: at(0) }),
      ],
      NOW,
    );
    const lines = text.split("\n");
    expect(lines[0]).toStartWith("STATUS");
    expect(lines[1]).toStartWith("needs_approval");
    expect(lines[1]).toContain("%3");
    expect(lines[1]).toContain("19s");
    expect(lines[2]).toStartWith("waiting_for_input");
    expect(lines[2]).toContain(" - ");
    expect(lines[2]?.length).toBeLessThan(160);
    expect(lines[2]).toContain("…");
    expect(lines[3]).toStartWith("working");
  });

  test("explains when there are no sessions", () => {
    expect(renderStatus([], NOW)).toContain("No sessions yet");
  });
});

describe("relativeTime", () => {
  test("formats seconds, minutes, hours and days; clamps the future; handles invalid input", () => {
    expect(relativeTime(new Date(NOW - 12_000).toISOString(), NOW)).toBe("12s");
    expect(relativeTime(new Date(NOW - 3 * 60_000).toISOString(), NOW)).toBe("3m");
    expect(relativeTime(new Date(NOW - 2 * 3600_000).toISOString(), NOW)).toBe("2h");
    expect(relativeTime(new Date(NOW - 4 * 86400_000).toISOString(), NOW)).toBe("4d");
    expect(relativeTime(new Date(NOW + 5000).toISOString(), NOW)).toBe("0s");
    expect(relativeTime("not a date", NOW)).toBe("?");
  });
});

describe("activityText / sortForStatus", () => {
  test("describes each status", () => {
    expect(activityText(session({ status: "working", currentPrompt: "hi" }))).toBe('"hi"');
    expect(activityText(session({ status: "ended", endReason: "process_exited" }))).toBe("ended (process_exited)");
    expect(activityText(session({ status: "error" }))).toBe("error");
    expect(activityText(session({ status: "idle", title: "my task" }))).toBe("my task");
  });

  test("describes background jobs and subagents", () => {
    const job = { id: "job-1", tool: "Bash", label: "Run tests", startedAt: at(1) };
    expect(activityText(session({ status: "background", backgroundTasks: [job] }))).toBe("Run tests");
    expect(activityText(session({ status: "background", backgroundTasks: [job, { ...job, id: "job-2" }] }))).toBe("Run tests (+1 more)");
    expect(activityText(session({ status: "background", lastMessage: "Done for now" }))).toBe('"Done for now"');
    expect(activityText(session({ status: "background" }))).toBe("running in background");
  });

  test("orders by urgency, then most recent", () => {
    const order = sortForStatus([
      session({ sessionId: "w-old", status: "working", updatedAt: at(1) }),
      session({ sessionId: "ended", status: "ended" }),
      session({ sessionId: "background", status: "background" }),
      session({ sessionId: "w-new", status: "working", updatedAt: at(9) }),
      session({ sessionId: "na", status: "needs_approval" }),
    ]).map((s) => s.sessionId);
    expect(order).toEqual(["na", "w-new", "w-old", "background", "ended"]);
  });
});

describe("statusText", () => {
  test("reads sessions from the database", () => {
    const home = tmp();
    mkdirSync(home, { recursive: true });
    const db = openDb(join(home, "switchboard.db"));
    migrate(db);
    createStore(db).putSession(session({ sessionId: "abcdef12-zzz", status: "working", updatedAt: new Date(NOW).toISOString() }));
    db.close();
    const result = statusText({ SWITCHBOARD_HOME: home }, NOW);
    expect(result.code).toBe(0);
    expect(result.text).toContain("abcdef12");
  });

  test("migrates an older database before listing sessions", () => {
    const home = tmp();
    const path = join(home, "switchboard.db");
    const db = openDb(path);
    migrate(db);
    createStore(db).putSession(session({ sessionId: "old-session", status: "working", updatedAt: new Date(NOW).toISOString() }));
    db.run("ALTER TABLE session_usage DROP COLUMN has_cost");
    db.run("ALTER TABLE session_usage DROP COLUMN effort");
    db.close();
    const result = statusText({ SWITCHBOARD_HOME: home }, NOW);
    expect(result.code).toBe(0);
    expect(result.text).toContain("old-sess");
    const migrated = openDb(path);
    const columns = migrated.query<{ name: string }, []>("PRAGMA table_info(session_usage)").all().map((column) => column.name);
    expect(columns).toContain("has_cost");
    expect(columns).toContain("effort");
    migrated.close();
  });

  test("initializes an empty database file", () => {
    const home = tmp();
    writeFileSync(join(home, "switchboard.db"), "");
    expect(statusText({ SWITCHBOARD_HOME: home }, NOW)).toMatchObject({ code: 0, text: expect.stringContaining("No sessions yet") });
  });

  test("reports an error when the database cannot be opened", () => {
    const home = tmp();
    mkdirSync(join(home, "switchboard.db"));
    expect(statusText({ SWITCHBOARD_HOME: home }, NOW)).toMatchObject({ code: 1, text: expect.stringContaining("Could not read") });
  });

  test("hints at setup when no database exists", () => {
    expect(statusText({ SWITCHBOARD_HOME: tmp() }, NOW)).toMatchObject({ code: 1, text: expect.stringContaining("sb install") });
  });
});

describe("terminal safety", () => {
  test("escape sequences and control characters from session data never reach the terminal", () => {
    const evil = session({ sessionId: "e1", project: "repo\u001b]52;c;cGF5bG9hZA==\u0007", gitBranch: "main\u001b[2J", lastMessage: "done\u001b[31m red", status: "waiting_for_input" });
    const out = renderStatus([evil], Date.parse(at(30)));
    expect(out).not.toMatch(/[\u0000-\u0008\u000b-\u001f\u007f]/);
    expect(out).toContain("repo]52;c;cGF5bG9hZA==");
    expect(terminalSafe("a\u001bb\u009bc")).toBe("abc");
  });
});
