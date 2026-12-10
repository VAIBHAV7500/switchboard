import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { createStore, migrate, openDb, schemaVersion } from "../../src/server/db";
import { at, session, tmp } from "../helpers";

/** Undo migration 9 (session groups), to recreate an older database. */
function dropGroupTables(db: ReturnType<typeof openDb>): void {
  for (const table of ["session_groups", "group_repos", "board_groups"]) db.exec(`DROP TABLE ${table}`);
}

function fresh() {
  const db = openDb(join(tmp(), "switchboard.db"));
  migrate(db);
  return { db, store: createStore(db) };
}

describe("migrations", () => {
  test("migrate is idempotent and reaches the latest user_version (11)", () => {
    const { db } = fresh();
    expect(migrate(db)).toBe(11);
    expect(schemaVersion(db)).toBe(11);
  });

  test("version 10 upgrades existing approvals and persists decision details", () => {
    const { db, store } = fresh();
    store.putApproval({ id: "0123456789abcdef", sessionId: "a", toolName: "Bash", summary: "Bash", input: {}, createdAt: at(1), waitUntil: at(59) });
    db.exec("ALTER TABLE approvals DROP COLUMN decision_detail");
    db.exec("PRAGMA user_version = 10");
    expect(migrate(db)).toBe(11);
    const upgraded = createStore(db);
    upgraded.resolveApproval("0123456789abcdef", { decidedVia: "web", decidedAt: at(2), decisionDetail: { message: "Please revise" } });
    expect(createStore(db).getApproval("0123456789abcdef")?.decisionDetail).toEqual({ message: "Please revise" });
  });

  test("version 9 upgrades approvals without losing existing rows", () => {
    const { db, store } = fresh();
    store.putApproval({ id: "0123456789abcdef", sessionId: "a", toolName: "Bash", summary: "Bash", input: {}, createdAt: at(1), waitUntil: at(59) });
    db.exec("ALTER TABLE approvals DROP COLUMN decision_detail");
    db.exec("ALTER TABLE approvals DROP COLUMN caps");
    db.exec("ALTER TABLE approvals DROP COLUMN suggestions");
    db.exec("PRAGMA user_version = 9");
    expect(migrate(db)).toBe(11);
    expect(createStore(db).getApproval("0123456789abcdef")).toMatchObject({ sessionId: "a", input: {} });
  });

  test("a fresh database has the effort column", () => {
    const { db } = fresh();
    expect(db.query<{ name: string }, []>("PRAGMA table_info(session_usage)").all().some((column) => column.name === "effort")).toBe(true);
  });

  test("a higher-version database gains effort without losing usage", () => {
    const { db } = fresh();
    db.exec("ALTER TABLE session_usage DROP COLUMN effort");
    db.exec("PRAGMA user_version = 99");
    db.exec("INSERT INTO session_usage (session_id, cost_usd, sample_ts) VALUES ('kept', 1, '2026-01-01')");
    expect(migrate(db)).toBe(99);
    const store = createStore(db);
    expect(store.getUsage("kept")).toEqual({ costUsd: 1, sampleTs: "2026-01-01" });
    const usage = { costUsd: 2, sampleTs: "2026-01-02", effort: "high" };
    store.putUsage("kept", usage);
    expect(store.getUsage("kept")).toEqual(usage);
    expect(migrate(db)).toBe(99);
    expect(store.getUsage("kept")).toEqual(usage);
  });

  test("a version 3 database upgrades to 4 and keeps its sessions", () => {
    const db = openDb(join(tmp(), "switchboard.db"));
    // Recreate a version 3 database: everything except the v4 table, with one session in it.
    migrate(db);
    db.exec("DROP TABLE login_tickets");
    db.exec("DROP TABLE web_sessions");
    db.exec("DROP TABLE approvals");
    dropGroupTables(db);
    db.exec("ALTER TABLE session_usage DROP COLUMN effort");
    db.exec("PRAGMA user_version = 3");
    db.query("INSERT INTO sessions (session_id, status, updated_at, data) VALUES ('kept', 'idle', $ts, $data)").run({ ts: at(0), data: JSON.stringify(session({ sessionId: "kept" })) });
    expect(migrate(db)).toBe(11);
    const store = createStore(db);
    expect(store.getSession("kept")?.sessionId).toBe("kept");
  });
});

describe("approvals", () => {
  const approval = (id: string, createdAt: string) => ({ id, sessionId: "a", toolName: "Bash", summary: "Bash: ls", input: { command: "ls" }, createdAt, waitUntil: at(59) });

  test("put is insert-once; pending is oldest first; resolve settles once and keeps the input", () => {
    const { store } = fresh();
    expect(store.putApproval(approval("00000000000000b2", at(2)))).toBe(true);
    expect(store.putApproval(approval("00000000000000a1", at(1)))).toBe(true);
    expect(store.putApproval({ ...approval("00000000000000a1", at(9)), summary: "changed" })).toBe(false);
    expect(store.pendingApprovals().map((a) => a.id)).toEqual(["00000000000000a1", "00000000000000b2"]);
    expect(store.resolveApproval("00000000000000a1", { outcome: "allow", decidedVia: "web", decidedAt: at(3) })).toBe(true);
    expect(store.resolveApproval("00000000000000a1", { decidedVia: "terminal", decidedAt: at(4) })).toBe(false);
    expect(store.resolveApproval("missing", { decidedVia: "terminal", decidedAt: at(4) })).toBe(false);
    expect(store.getApproval("00000000000000a1")).toEqual({ ...approval("00000000000000a1", at(1)), outcome: "allow", decidedVia: "web", decidedAt: at(3) });
    expect(store.getApproval("00000000000000b2")).toEqual(approval("00000000000000b2", at(2)));
    expect(store.pendingApprovals().map((a) => a.id)).toEqual(["00000000000000b2"]);
  });
});

describe("artifacts table (removed with /sb:share)", () => {
  test("a version 7 database with shared files upgrades to 8 and drops the table; sessions are kept", () => {
    const db = openDb(join(tmp(), "switchboard.db"));
    migrate(db);
    db.exec("ALTER TABLE approvals DROP COLUMN decision_detail");
    db.exec("ALTER TABLE approvals DROP COLUMN caps");
    db.exec("ALTER TABLE approvals DROP COLUMN suggestions");
    db.exec("CREATE TABLE artifacts (id TEXT PRIMARY KEY, session_id TEXT NOT NULL)");
    db.exec("INSERT INTO artifacts VALUES ('00000001', 'a')");
    dropGroupTables(db);
    db.exec("ALTER TABLE session_usage DROP COLUMN effort");
    db.exec("PRAGMA user_version = 7");
    db.query("INSERT INTO sessions (session_id, status, updated_at, data) VALUES ('kept', 'idle', $ts, $data)").run({ ts: at(0), data: JSON.stringify(session({ sessionId: "kept" })) });
    expect(migrate(db)).toBe(11);
    expect(db.query("SELECT name FROM sqlite_master WHERE name = 'artifacts'").all()).toEqual([]);
    expect(createStore(db).getSession("kept")?.sessionId).toBe("kept");
  });

  test("a fresh database has no artifacts table", () => {
    const { db } = fresh();
    expect(db.query("SELECT name FROM sqlite_master WHERE name = 'artifacts'").all()).toEqual([]);
  });
});

describe("store", () => {
  test("putSession/getSession round-trip and upsert", () => {
    const { store } = fresh();
    store.putSession(session({ sessionId: "a" }));
    store.putSession(session({ sessionId: "a", status: "working" }));
    expect(store.getSession("a")?.status).toBe("working");
    expect(store.getSession("missing")).toBeUndefined();
  });

  test("liveSessions excludes ended; liveByPid filters by pid", () => {
    const { store } = fresh();
    store.putSession(session({ sessionId: "live", pid: 1 }));
    store.putSession(session({ sessionId: "other", pid: 2 }));
    store.putSession(session({ sessionId: "gone", pid: 1, status: "ended", endedAt: at(5) }));
    expect(store.liveSessions().map((s) => s.sessionId).sort()).toEqual(["live", "other"]);
    expect(store.liveByPid(1).map((s) => s.sessionId)).toEqual(["live"]);
  });

  test("listSessions returns live plus recently ended, or everything with all", () => {
    const { store } = fresh();
    store.putSession(session({ sessionId: "live" }));
    store.putSession(session({ sessionId: "recent", status: "ended", endedAt: at(30) }));
    store.putSession(session({ sessionId: "old", status: "ended", endedAt: at(1) }));
    expect(store.listSessions({ endedSinceIso: at(10) }).map((s) => s.sessionId).sort()).toEqual(["live", "recent"]);
    expect(store.listSessions({ all: true })).toHaveLength(3);
  });

  test("eventsFor returns newest first and honours the limit", () => {
    const { store } = fresh();
    store.insertEvent("a", at(1), "SessionStart", { n: 1 });
    store.insertEvent("a", at(3), "Stop", { n: 3 });
    store.insertEvent("a", at(2), "UserPromptSubmit", { n: 2 });
    const events = store.eventsFor("a", 2);
    expect(events.map((e) => e.event)).toEqual(["Stop", "UserPromptSubmit"]);
    expect(events[0]?.payload).toEqual({ n: 3 });
  });

  test("hookExtrasSince filters before limiting and orders matching hooks", () => {
    const { store } = fresh();
    store.insertEvent("a", at(1), "PermissionRequest", {});
    store.insertEvent("a", at(2), "Stop", {});
    store.insertEvent("a", at(2), "PreToolUse", {});
    store.insertEvent("a", at(2), "PostToolUse", { agent_id: 1 });
    store.insertEvent("b", at(2), "Notification", {});
    store.insertEvent("a", at(3), "PermissionDenied", {});
    store.insertEvent("a", at(3), "PreToolUse", { agent_id: "sub" });
    store.insertEvent("a", at(4), "PostToolUse", { agent_id: "sub" });
    store.insertEvent("a", at(5), "PostToolUseFailure", { agent_id: "sub" });
    store.insertEvent("a", at(6), "Notification", {});
    store.insertEvent("a", at(7), "SubagentStop", {});
    expect(store.hookExtrasSince("a", at(2), 10).map((e) => e.event)).toEqual([
      "PermissionDenied", "PreToolUse", "PostToolUse", "PostToolUseFailure", "Notification", "SubagentStop",
    ]);
    expect(store.hookExtrasSince("a", at(2), 2).map((e) => e.event)).toEqual(["PermissionDenied", "PreToolUse"]);
  });

  test("offsets default to 0 and upsert", () => {
    const { store } = fresh();
    expect(store.getOffset("f")).toBe(0);
    store.setOffset("f", 10);
    store.setOffset("f", 25);
    expect(store.getOffset("f")).toBe(25);
  });

  test("pruneEvents deletes older events and reports the count", () => {
    const { store } = fresh();
    store.insertEvent("a", at(1), "Old", {});
    store.insertEvent("a", at(9), "New", {});
    expect(store.pruneEvents(at(5))).toBe(1);
    expect(store.eventsFor("a", 10).map((e) => e.event)).toEqual(["New"]);
  });

  test("putSession records a transition only when the status changes", () => {
    const { store } = fresh();
    store.putSession(session({ sessionId: "a", status: "idle", statusTs: at(1) }));
    store.putSession(session({ sessionId: "a", status: "working", statusTs: at(2) }));
    store.putSession(session({ sessionId: "a", status: "working", statusTs: at(2), eventCount: 9 }));
    expect(store.transitionsSince(at(0))).toEqual([
      { sessionId: "a", from: null, to: "idle", ts: at(1) },
      { sessionId: "a", from: "idle", to: "working", ts: at(2) },
    ]);
    expect(store.transitionsSince(at(2))).toHaveLength(1);
  });

  test("transitions written inside an outer transaction commit or roll back with it", () => {
    const { store } = fresh();
    store.tx(() => {
      store.putSession(session({ sessionId: "a", status: "idle", statusTs: at(1) }));
      store.putSession(session({ sessionId: "a", status: "needs_approval", statusTs: at(2) }));
    });
    expect(store.transitionsSince(at(0))).toHaveLength(2);
    expect(() => store.tx(() => {
      store.putSession(session({ sessionId: "b", status: "working", statusTs: at(3) }));
      throw new Error("boom");
    })).toThrow("boom");
    expect(store.transitionsSince(at(0))).toHaveLength(2);
    expect(store.getSession("b")).toBeUndefined();
  });

  test("tx rolls back when the callback throws", () => {
    const { store } = fresh();
    expect(() =>
      store.tx(() => {
        store.insertEvent("a", at(1), "X", {});
        throw new Error("boom");
      }),
    ).toThrow("boom");
    expect(store.eventsFor("a", 10)).toHaveLength(0);
  });
});
