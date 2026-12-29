import { expect, test } from "bun:test";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createStore, migrate, openDb } from "../../src/server/db";
import { ingestOnce } from "../../src/server/ingest";
import { applyBinding, currentBinding } from "../../src/server/bindings";
import type { SpoolRecord } from "../../src/core/types";
import { checkSession } from "../../src/server/liveness";
import { typingProblem } from "../../src/server/session-input";
import { at, tmp } from "../helpers";
import { buildTurns } from "../../web/lib/turns";
import type { EventItem } from "../../web/lib/api";

test("start and route shows resume eligible sessions, while heartbeat and stale shows do not", () => {
  const dir = tmp(), spool = join(dir, "spool"); mkdirSync(spool);
  const db = openDb(join(dir, "db")); migrate(db); const store = createStore(db), file = join(spool, "events.jsonl");
  const line = (payload: object, second: number, extra: object = {}) => JSON.stringify({ v: 1, ts: at(second), harness: "opencode", payload, ...extra }) + "\n";
  const native = (type: string, id: string, second: number) => line({ type, data: { sessionID: id, cwd: "/tmp" } }, second);
  const show = (id: string, tui: string, generation: number, reason: string, second: number) => line({ event: "show", session_id: id, tui_id: tui, generation, reason, cwd: "/work/repo" }, second, { kind: "binding", pid: 42 });
  const enrich = { gitBranch: (cwd: string) => cwd === "/work/repo" ? "main" : undefined, gitRepo: (cwd: string) => cwd === "/work/repo" ? "/work/repo" : undefined };
  writeFileSync(file, show("ses_new", "new", 1, "start", 1) + native("session.created", "ses_closed", 2) + native("session.deleted", "ses_deleted", 3) + native("session.archived", "ses_archived", 4));
  ingestOnce(store, spool, enrich);
  const closed = store.getSession("ses_closed")!;
  store.putSession({ ...closed, status: "ended", statusTs: at(5), endedAt: at(5), endReason: "stale" });
  expect(store.getSession("ses_new")).toMatchObject({ cwd: "/work/repo", status: "idle", source: "resume", gitBranch: "main", repoRoot: "/work/repo" });
  expect(store.eventsFor("ses_new", 10).map((e) => e.event)).toEqual(["SessionStart"]);
  appendFileSync(file, show("ses_closed", "closed", 2, "heartbeat", 6) + show("ses_closed", "closed", 1, "start", 7) + show("ses_deleted", "deleted", 1, "route", 8) + show("ses_archived", "archived", 1, "route", 9));
  ingestOnce(store, spool, enrich);
  expect(store.getSession("ses_closed")?.status).toBe("ended");
  expect(store.getSession("ses_deleted")?.status).toBe("ended");
  expect(store.getSession("ses_archived")?.status).toBe("ended");
  appendFileSync(file, show("ses_closed", "closed", 3, "route", 10));
  ingestOnce(store, spool, enrich);
  expect(store.getSession("ses_closed")).toMatchObject({ status: "idle", source: "resume", cwd: "/work/repo", binding: { tuiId: "closed", generation: 3 } });
  expect(store.eventsFor("ses_closed", 10).filter((e) => e.event === "SessionStart")).toHaveLength(2);
});

test("bindings survive pre-start ordering, revoke on navigation and ignore delayed detach", () => {
  const dir = tmp(), spool = join(dir, "spool"); mkdirSync(spool);
  const db = openDb(join(dir, "db")); migrate(db); const store = createStore(db), file = join(spool, "events.jsonl");
  const line = (payload: unknown, second: number, extra: object = {}) => JSON.stringify({ v: 1, ts: at(second), harness: "opencode", payload, ...extra }) + "\n";
  const bind = (event: string, id: string, generation: number, second: number) => line({ event, session_id: id, tui_id: "tui", generation }, second, { kind: "binding", pid: 42, tmux: { socket: "/tmp/tmux", pane: "%1" } });
  const start = (id: string, second: number) => line({ type: "session.created", data: { sessionID: id, cwd: "/tmp" } }, second);
  writeFileSync(file, bind("show", "ses_a", 1, 1) + start("ses_a", 2) + start("ses_b", 3));
  ingestOnce(store, spool, { gitBranch: () => undefined });
  expect(currentBinding(store, store.getSession("ses_a")!)).toBe(true);
  appendFileSync(file, bind("show", "ses_b", 2, 4) + bind("detach", "ses_a", 1, 5));
  ingestOnce(store, spool, { gitBranch: () => undefined });
  expect(store.getSession("ses_a")?.tmuxPane).toBeUndefined();
  expect(store.getSession("ses_a")?.status).not.toBe("ended");
  expect(currentBinding(store, store.getSession("ses_b")!)).toBe(true);
  appendFileSync(file, line({ event: "detach", tui_id: "tui", generation: 2 }, 6, { kind: "binding" }));
  ingestOnce(store, spool, { gitBranch: () => undefined });
  expect(store.getSession("ses_b")?.tmuxPane).toBeUndefined();
  expect(store.getSession("ses_b")?.status).not.toBe("ended");
});

test("a dead OpenCode TUI removes terminal access without ending its session", () => {
  const s = { harness: "opencode" as const, sessionId: "ses_a", status: "working" as const, statusTs: at(1), cwd: "/tmp", project: "tmp", tasks: [], startedAt: at(1), updatedAt: at(1), eventCount: 1, pid: 42, tmuxPane: "%1", tmuxSocket: "/tmp/tmux", binding: { tuiId: "tui", generation: 1 } };
  const next = checkSession(s, { alive: () => false, startTime: () => undefined }, at(2));
  expect(next?.status).toBe("working"); expect(next?.binding).toBeUndefined(); expect(next?.tmuxPane).toBeUndefined();
});

test("OpenCode rejection clears only the current matching request, including after restart", () => {
  const dir = tmp(), spool = join(dir, "spool"); mkdirSync(spool);
  const db = openDb(join(dir, "db")); migrate(db); const store = createStore(db), file = join(spool, "events.jsonl");
  const line = (type: string, data: object, second: number) => JSON.stringify({ v: 1, ts: at(second), harness: "opencode", payload: { type, data } }) + "\n";
  const start = (sessionID: string, second: number) => line("session.created", { sessionID, cwd: "/tmp" }, second);
  const asked = (sessionID: string, id: string, call: string, second: number) => line("permission.asked", { sessionID, id, action: "bash", source: { id: call } }, second);
  const reject = (sessionID: string, requestID: string, second: number) => line("permission.replied", { sessionID, requestID, reply: "reject" }, second);
  writeFileSync(file, start("ses_a", 1) + start("ses_b", 2) + asked("ses_a", "req_old", "call_old", 3) + asked("ses_a", "req_new", "call_new", 4) + asked("ses_b", "req_other", "call_b", 5));
  const enrich = { gitBranch: () => undefined };
  ingestOnce(store, spool, enrich);
  appendFileSync(file, reject("ses_a", "req_old", 6) + reject("ses_b", "req_new", 7));
  ingestOnce(store, spool, enrich);
  expect(store.getSession("ses_a")?.pendingPermission?.toolUseId).toBe("call_new");
  expect(store.getSession("ses_b")?.pendingPermission?.toolUseId).toBe("call_b");
  appendFileSync(file, reject("ses_a", "req_new", 8));
  ingestOnce(createStore(db), spool, enrich);
  expect(store.getSession("ses_a")?.pendingPermission).toBeUndefined();
  expect(store.getSession("ses_a")?.status).toBe("working");
  expect(store.getSession("ses_b")?.pendingPermission?.toolUseId).toBe("call_b");
  const denied = store.eventsFor("ses_a", 10).find((event) => event.event === "PermissionDenied" && (event.payload as { request_id?: string }).request_id === "req_new");
  expect(denied).toBeDefined();
});

test("reordered shows retain the newest generation and independent TUIs stay live", () => {
  const dir = tmp(), spool = join(dir, "spool"); mkdirSync(spool);
  const db = openDb(join(dir, "db")); migrate(db); const store = createStore(db), file = join(spool, "events.jsonl");
  const line = (payload: unknown, second: number, extra: object = {}) => JSON.stringify({ v: 1, ts: at(second), harness: "opencode", payload, ...extra }) + "\n";
  const start = (id: string, second: number) => line({ type: "session.created", data: { sessionID: id, cwd: "/tmp" } }, second);
  const show = (id: string, tui: string, generation: number, pane: string, second: number) => line({ event: "show", session_id: id, tui_id: tui, generation }, second, { kind: "binding", pid: 42, tmux: { socket: "/tmp/tmux", pane } });
  const enrich = { gitBranch: () => undefined };
  writeFileSync(file, start("ses_a", 1) + start("ses_b", 2) + show("ses_b", "tui_1", 2, "%1", 3) + show("ses_a", "tui_2", 1, "%2", 4));
  ingestOnce(store, spool, enrich);
  appendFileSync(file, show("ses_a", "tui_1", 1, "%1", 5));
  ingestOnce(store, spool, enrich);
  expect(store.getSession("ses_a")).toMatchObject({ status: "idle", tmuxPane: "%2", binding: { tuiId: "tui_2", generation: 1 } });
  expect(store.getSession("ses_b")).toMatchObject({ status: "idle", tmuxPane: "%1", binding: { tuiId: "tui_1", generation: 2 } });
  expect(currentBinding(store, store.getSession("ses_a")!)).toBe(true);
  expect(currentBinding(store, store.getSession("ses_b")!)).toBe(true);
});

test("a show without tmux records the pid, and equal-generation detach revokes it", () => {
  const dir = tmp(), spool = join(dir, "spool"); mkdirSync(spool);
  const db = openDb(join(dir, "db")); migrate(db); const store = createStore(db), file = join(spool, "events.jsonl");
  const line = (payload: unknown, second: number, extra: object = {}) => JSON.stringify({ v: 1, ts: at(second), harness: "opencode", payload, ...extra }) + "\n";
  const enrich = { gitBranch: () => undefined };
  writeFileSync(file, line({ type: "session.created", data: { sessionID: "ses_a", cwd: "/tmp" } }, 1) + line({ event: "show", session_id: "ses_a", tui_id: "tui", generation: 4 }, 2, { kind: "binding", pid: 42 }));
  ingestOnce(store, spool, enrich);
  expect(store.getSession("ses_a")).toMatchObject({ pid: 42, binding: { tuiId: "tui", generation: 4 } });
  expect(store.getSession("ses_a")?.tmuxPane).toBeUndefined();
  appendFileSync(file, line({ event: "detach", tui_id: "tui", generation: 4 }, 3, { kind: "binding" }) + line({ event: "show", session_id: "ses_a", tui_id: "tui", generation: 4 }, 4, { kind: "binding", pid: 42 }));
  ingestOnce(store, spool, enrich);
  expect(store.getSession("ses_a")?.pid).toBeUndefined();
  expect(store.getSession("ses_a")?.binding).toBeUndefined();
  expect(store.getSession("ses_a")?.status).toBe("idle");
});

test("stale sweep preserves a live bound TUI and clears a dead binding before ending", () => {
  const s = { harness: "opencode" as const, sessionId: "ses_a", status: "working" as const, statusTs: at(1), cwd: "/tmp", project: "tmp", tasks: [], startedAt: at(1), updatedAt: at(1), eventCount: 1, pid: 42, pidStartedAt: "start", tmuxPane: "%1", tmuxSocket: "/tmp/tmux", binding: { tuiId: "tui", generation: 1 } };
  const now = new Date(Date.parse(at(1)) + 25 * 60 * 60 * 1000).toISOString();
  expect(checkSession(s, { alive: () => true, startTime: () => "start" }, now)).toBeUndefined();
  const cleared = checkSession(s, { alive: () => false, startTime: () => undefined }, now)!;
  expect(cleared.status).toBe("working");
  expect(cleared.pid).toBeUndefined();
  expect(checkSession(cleared, { alive: () => false, startTime: () => undefined }, now)?.endReason).toBe("stale");
});

test("native allow waits for matching tool completion and creates no denial", () => {
  const dir = tmp(), spool = join(dir, "spool"); mkdirSync(spool);
  const db = openDb(join(dir, "db")); migrate(db); const store = createStore(db), file = join(spool, "events.jsonl");
  const line = (payload: unknown, second: number, extra: object = {}) => JSON.stringify({ v: 1, ts: at(second), harness: "opencode", payload, ...extra }) + "\n";
  const native = (type: string, data: object, second: number) => line({ type, data }, second);
  const approvalId = "0123456789abcdef";
  writeFileSync(file,
    native("session.created", { sessionID: "ses_a", cwd: "/tmp" }, 1) +
    native("session.prompt", { sessionID: "ses_a", messageID: "msg_1", prompt: { text: "run" } }, 2) +
    native("tool.execute.before", { sessionID: "ses_a", messageID: "msg_assistant", turn_id: "msg_1", tool: "bash", id: "call_1" }, 2) +
    native("permission.asked", { sessionID: "ses_a", id: "req_1", action: "bash", source: { id: "call_1" } }, 2) +
    line({ event: "waiting", request_id: approvalId, session_id: "ses_a", tool_name: "bash", wait_until: at(100) }, 3, { kind: "approval" }) +
    native("permission.replied", { sessionID: "ses_a", requestID: "other", reply: "once" }, 4) +
    line({ event: "ended", request_id: approvalId, session_id: "ses_a", outcome: "cancelled" }, 5, { kind: "approval" }));
  const enrich = { gitBranch: () => undefined };
  ingestOnce(store, spool, enrich);
  expect(store.getApproval(approvalId)?.decidedVia).toBe("terminal");
  expect(store.getSession("ses_a")?.pendingPermission?.toolUseId).toBe("call_1");
  appendFileSync(file, native("permission.replied", { sessionID: "ses_a", requestID: "req_1", reply: "once" }, 6));
  ingestOnce(store, spool, enrich);
  expect(store.getSession("ses_a")?.status).toBe("needs_approval");
  appendFileSync(file, native("tool.execute.after", { sessionID: "ses_a", messageID: "msg_assistant", turn_id: "msg_1", tool: "bash", id: "call_1", result: { content: "ok" } }, 7));
  ingestOnce(store, spool, enrich);
  expect(store.getSession("ses_a")?.pendingPermission).toBeUndefined();
  expect(store.getSession("ses_a")?.status).toBe("working");
  const events = store.eventsFor("ses_a", 100);
  expect(events.some((event) => event.event === "PermissionDenied")).toBe(false);
  const turns = buildTurns(events as EventItem[], true);
  expect(turns).toHaveLength(1);
  expect(turns[0]!.steps[0]?.status).toBe("ok");
});


test("a persisted binding without a current in-memory show cannot type", () => {
  const dir = tmp(), spool = join(dir, "spool"); mkdirSync(spool);
  const db = openDb(join(dir, "db")); migrate(db); const store = createStore(db), file = join(spool, "events.jsonl");
  const line = (payload: unknown, second: number, extra: object = {}) => JSON.stringify({ v: 1, ts: at(second), harness: "opencode", payload, ...extra }) + "\n";
  writeFileSync(file, line({ type: "session.created", data: { sessionID: "ses_a", cwd: "/tmp" } }, 1) + line({ event: "show", session_id: "ses_a", tui_id: "tui", generation: 1 }, 2, { kind: "binding", pid: 42, tmux: { socket: "/tmp/tmux", pane: "%1" } }));
  ingestOnce(store, spool, { gitBranch: () => undefined });
  const restarted = createStore(db);
  let calls = 0;
  const problem = typingProblem({ store: restarted, terminal: { run: () => { calls++; return { code: 0, stdout: "", stderr: "" }; } } }, "ses_a", { sock: "/tmp/tmux", pane: "%1", label: "ses_a" });
  expect(problem).toMatchObject({ status: 409 });
  expect(calls).toBe(0);
});

test("typing checks the injected process probe for a current binding", () => {
  const dir = tmp(), spool = join(dir, "spool"); mkdirSync(spool);
  const db = openDb(join(dir, "db")); migrate(db); const store = createStore(db);
  const line = (payload: unknown, second: number, extra: object = {}) => JSON.stringify({ v: 1, ts: at(second), harness: "opencode", payload, ...extra }) + "\n";
  writeFileSync(join(spool, "events.jsonl"), line({ type: "session.created", data: { sessionID: "ses_a", cwd: "/tmp" } }, 1) + line({ event: "show", session_id: "ses_a", tui_id: "tui", generation: 1 }, 2, { kind: "binding", pid: 42, tmux: { socket: "/tmp/tmux", pane: "%1" } }));
  ingestOnce(store, spool, { gitBranch: () => undefined });
  const target = { sock: "/tmp/tmux", pane: "%1", label: "ses_a" };
  let calls = 0;
  const terminal = { run: () => { calls++; return { code: 0, stdout: "0", stderr: "" }; } };
  expect(typingProblem({ store, terminal }, "ses_a", target)).toMatchObject({ status: 409 });
  expect(typingProblem({ store, terminal, probe: { alive: () => false, startTime: () => undefined } }, "ses_a", target)).toMatchObject({ status: 409 });
  expect(calls).toBe(0);
  expect(typingProblem({ store, terminal, probe: { alive: () => true, startTime: () => "start" } }, "ses_a", target)).toBeUndefined();
  expect(calls).toBe(2);
});


test("binding updates refresh only the new and previous sessions", () => {
  const db = openDb(join(tmp(), "db")); migrate(db); const store = createStore(db);
  const visited: string[] = [];
  const getSession = store.getSession;
  store.getSession = (id) => { visited.push(id); return getSession(id); };
  const show = (session: string, tui: string, generation: number): SpoolRecord => ({
    v: 1, ts: at(1), harness: "opencode", kind: "binding", pid: 42,
    payload: { event: "show", session_id: session, tui_id: tui, generation },
  });
  applyBinding(store, show("unrelated", "other", 1), new Set());
  applyBinding(store, show("old", "tui", 1), new Set());
  visited.length = 0;
  applyBinding(store, show("new", "tui", 2), new Set());
  expect(visited).toEqual(["new", "old"]);
});

test("binding history evicts oldest inactive entries while preserving active entries", () => {
  const db = openDb(join(tmp(), "db")); migrate(db); const store = createStore(db);
  const session = { harness: "opencode" as const, sessionId: "ses_a", status: "idle" as const, statusTs: at(1), cwd: "/tmp", project: "tmp", tasks: [], startedAt: at(1), updatedAt: at(1), eventCount: 1 };
  store.putSession(session);
  const record = (event: "show" | "detach", tui: string, generation: number): SpoolRecord => ({
    v: 1, ts: at(1), harness: "opencode", kind: "binding", pid: 42,
    payload: { event, session_id: "ses_a", tui_id: tui, generation },
  });
  applyBinding(store, record("show", "active", 10), new Set());
  for (let i = 0; i < 256; i++) applyBinding(store, record("detach", `old-${i}`, 10), new Set());
  // The first tombstone was evicted, while the next tombstone still rejects stale shows.
  applyBinding(store, record("show", "old-1", 1), new Set());
  expect(store.getSession("ses_a")?.binding?.tuiId).toBe("active");
  applyBinding(store, record("show", "active", 1), new Set());
  expect(store.getSession("ses_a")?.binding?.generation).toBe(10);
  applyBinding(store, record("show", "old-0", 1), new Set());
  expect(store.getSession("ses_a")?.binding).toBeUndefined(); // Both active shows now conflict.
});

test("a pane collision revokes access to a previously current binding", () => {
  const db = openDb(join(tmp(), "db")); migrate(db); const store = createStore(db);
  const session = { harness: "opencode" as const, sessionId: "ses_a", status: "idle" as const, statusTs: at(1), cwd: "/tmp", project: "tmp", tasks: [], startedAt: at(1), updatedAt: at(1), eventCount: 1 };
  store.putSession(session);
  const show = (sessionId: string, tuiId: string): SpoolRecord => ({ v: 1, ts: at(1), harness: "opencode", kind: "binding", pid: 42, tmux: { socket: "/tmp/tmux", pane: "%1" }, payload: { event: "show", session_id: sessionId, tui_id: tuiId, generation: 1 } });
  applyBinding(store, show("ses_a", "a"), new Set());
  expect(currentBinding(store, store.getSession("ses_a")!)).toBe(true);
  applyBinding(store, show("ses_b", "b"), new Set());
  expect(currentBinding(store, store.getSession("ses_a")!)).toBe(false);
});
