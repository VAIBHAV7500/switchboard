import { afterEach, describe, expect, test } from "bun:test";
import { waitingLine } from "../../plugin-marketplace/sb/scripts/sb-approve";
import { existsSync, mkdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { SpoolRecord } from "../../src/core/types";
import { applyApprovalRecord, cleanupDecisions, decideApproval, EXPIRY_GRACE_MS, reconcileApprovals, removeHeartbeat, touchHeartbeat, writeDecision } from "../../src/server/approvals";
import { createStore, migrate, openDb, type Store } from "../../src/server/db";
import { createServer, MAX_BODY_BYTES, type AppServer } from "../../src/server/http";
import { ingestOnce } from "../../src/server/ingest";
import { at, BunWebSocket, fixture, session, tmp } from "../helpers";

const S = "aaaaaaaa-0000-4000-8000-000000000001";
const ID = "0123456789abcdef";
const LATER = "2026-11-27T10:10:00.000Z"; // wait_until, ten minutes after at(0)
const NOW_MS = Date.parse(at(30));

function freshStore(): Store {
  const db = openDb(join(tmp(), "switchboard.db"));
  migrate(db);
  return createStore(db);
}

function waiting(id = ID, ts = at(10), over: Record<string, unknown> = {}): SpoolRecord {
  return { v: 1, ts, kind: "approval", payload: { event: "waiting", request_id: id, session_id: S, tool_name: "Bash", tool_input: { command: "rm -rf build" }, cwd: "/work", wait_until: LATER, ...over } };
}
const ended = (outcome: string, id = ID, ts = at(20)): SpoolRecord => ({ v: 1, ts, kind: "approval", payload: { event: "ended", request_id: id, session_id: S, outcome } });
const decisionIn = (dir: string, id = ID) => JSON.parse(readFileSync(join(dir, `${id}.json`), "utf8")) as unknown;

describe("applyApprovalRecord", () => {
  test("a waiting record becomes a pending approval with a one-line summary; the same record twice is stored once", () => {
    const store = freshStore();
    expect(applyApprovalRecord(store, waiting())).toEqual({ id: ID, sessionId: S, toolName: "Bash", summary: "Bash: rm -rf build", input: { command: "rm -rf build" }, createdAt: at(10), waitUntil: LATER });
    expect(applyApprovalRecord(store, waiting())).toBeUndefined();
    expect(store.pendingApprovals()).toHaveLength(1);
  });

  test("the hook's own ending settles it: cancelled → terminal, timeout or no server → expired; allow/deny/resolved change nothing", () => {
    for (const [outcome, via] of [["cancelled", "terminal"], ["timeout", "expired"], ["no-server", "expired"]] as const) {
      const store = freshStore();
      applyApprovalRecord(store, waiting());
      expect(applyApprovalRecord(store, ended(outcome))).toMatchObject({ decidedVia: via, decidedAt: at(20) });
    }
    for (const outcome of ["allow", "deny", "resolved", "bogus"]) {
      const store = freshStore();
      applyApprovalRecord(store, waiting());
      expect(applyApprovalRecord(store, ended(outcome))).toBeUndefined();
      expect(store.pendingApprovals()).toHaveLength(1);
    }
  });

  test("malformed records are skipped", () => {
    const store = freshStore();
    for (const over of [{ request_id: "short" }, { request_id: "../../etc/passwd0" }, { session_id: "../x" }, { tool_name: "" }, { tool_name: 5 }, { tool_name: "ExitPlanMode" }, { wait_until: "soon" }, { event: "other" }]) {
      expect(applyApprovalRecord(store, waiting(ID, at(10), over))).toBeUndefined();
    }
    expect(store.pendingApprovals()).toEqual([]);
  });

  test("an ending from another session cannot settle a request", () => {
    for (const harness of [undefined, "claude", "codex", "opencode"] as const) {
      const store = freshStore();
      applyApprovalRecord(store, waiting());
      const record = ended("cancelled");
      record.harness = harness;
      record.payload = { ...(record.payload as object), session_id: "another-session" };
      expect(applyApprovalRecord(store, record)).toBeUndefined();
      expect(store.pendingApprovals()).toHaveLength(1);
    }
  });
});

describe("reconcileApprovals", () => {
  function pendingWith(status: Parameters<typeof session>[0], codex = false) {
    const store = freshStore();
    const dir = tmp("sbappr-");
    const harness = codex ? { harness: "codex" as const } : {};
    store.putSession(session({ sessionId: S, ...harness, status: "idle", statusTs: at(1) }));
    store.putSession(session({ sessionId: S, ...harness, status: "needs_approval", statusTs: at(9) }));
    applyApprovalRecord(store, waiting());
    if (status) store.putSession(session({ sessionId: S, ...harness, ...status }));
    return { store, dir };
  }

  test("subagent tool completion does not settle an ingested web approval", () => {
    const store = freshStore();
    const dir = tmp("sbapproval-");
    const spool = join(dir, "spool");
    const decisions = join(dir, "decisions");
    mkdirSync(spool);
    mkdirSync(decisions);
    const hook = (event: string, ts: string, extra: Record<string, unknown>) => ({ v: 1, ts, payload: { session_id: S, hook_event_name: event, ...extra } });
    const records = [hook("PermissionRequest", at(10), { tool_name: "Bash", tool_input: { command: "rm -rf build" } }), waiting(ID, at(10)), hook("PostToolUse", at(11), { tool_name: "Read", agent_id: "background-agent" })];
    writeFileSync(join(spool, "events.jsonl"), records.map((r) => JSON.stringify(r)).join("\n") + "\n");
    ingestOnce(store, spool, { gitBranch: () => undefined });
    expect(store.getSession(S)?.status).toBe("needs_approval");
    expect(reconcileApprovals({ store, dir: decisions, nowMs: NOW_MS })).toEqual([]);
    expect(store.pendingApprovals()).toHaveLength(1);
    expect(existsSync(join(decisions, `${ID}.json`))).toBe(false);
  });

  test("still waiting: nothing changes", () => {
    const { store, dir } = pendingWith(undefined);
    expect(reconcileApprovals({ store, dir, nowMs: NOW_MS })).toEqual([]);
    expect(existsSync(join(dir, `${ID}.json`))).toBe(false);
  });

  test("Claude transitions settle terminal answers and release the hook", () => {
    const { store, dir } = pendingWith({ status: "working", statusTs: at(15) });
    expect(reconcileApprovals({ store, dir, nowMs: NOW_MS }).map((a) => a.decidedVia)).toEqual(["terminal"]);
    expect(decisionIn(dir)).toEqual({ behavior: "none" });
    expect(reconcileApprovals({ store, dir, nowMs: NOW_MS })).toEqual([]);
  });

  test("an uncorrelated Codex session transition does not settle a request", () => {
    const { store, dir } = pendingWith({ status: "working", statusTs: at(15) }, true);
    expect(reconcileApprovals({ store, dir, nowMs: NOW_MS })).toEqual([]);
    expect(existsSync(join(dir, `${ID}.json`))).toBe(false);
  });

  test("a transition from a previous same-tool request cannot settle the next request", () => {
    const { store, dir } = pendingWith(undefined, true);
    const next = "fedcba9876543210";
    applyApprovalRecord(store, waiting(next, at(12)));
    store.putSession(session({ sessionId: S, harness: "codex", status: "working", statusTs: at(15) }));
    applyApprovalRecord(store, ended("cancelled", ID, at(16)));
    expect(reconcileApprovals({ store, dir, nowMs: NOW_MS })).toEqual([]);
    expect(store.pendingApprovals().map((a) => a.id)).toEqual([next]);
    expect(existsSync(join(dir, `${next}.json`))).toBe(false);
  });

  test("a transition cannot select between simultaneous pending requests", () => {
    const { store, dir } = pendingWith(undefined, true);
    const next = "fedcba9876543210";
    applyApprovalRecord(store, waiting(next, at(10)));
    store.putSession(session({ sessionId: S, harness: "codex", status: "working", statusTs: at(15) }));
    expect(reconcileApprovals({ store, dir, nowMs: NOW_MS })).toEqual([]);
    expect(store.pendingApprovals()).toHaveLength(2);
    expect(existsSync(join(dir, `${ID}.json`))).toBe(false);
    expect(existsSync(join(dir, `${next}.json`))).toBe(false);
  });

  test("leaving needs_approval before the request (an earlier prompt) doesn't settle it", () => {
    const store = freshStore();
    store.putSession(session({ sessionId: S, status: "needs_approval", statusTs: at(1) }));
    store.putSession(session({ sessionId: S, status: "working", statusTs: at(5) }));
    applyApprovalRecord(store, waiting());
    expect(reconcileApprovals({ store, dir: tmp(), nowMs: NOW_MS })).toEqual([]);
  });

  test("a hook record ingested before the PermissionRequest event is not mistaken for an answer", () => {
    const store = freshStore();
    store.putSession(session({ sessionId: S, status: "working", statusTs: at(5) }));
    applyApprovalRecord(store, waiting(ID, at(10)));
    store.putSession(session({ sessionId: S, status: "needs_approval", statusTs: at(9) }));
    expect(reconcileApprovals({ store, dir: tmp(), nowMs: NOW_MS })).toEqual([]);
  });

  test("the session ended → ended; the wait ran out (plus grace) → expired", () => {
    const gone = pendingWith({ status: "ended", statusTs: at(12), endedAt: at(12) });
    expect(reconcileApprovals({ store: gone.store, dir: gone.dir, nowMs: NOW_MS }).map((a) => a.decidedVia)).toEqual(["ended"]);
    const late = pendingWith(undefined);
    expect(reconcileApprovals({ store: late.store, dir: late.dir, nowMs: Date.parse(LATER) + EXPIRY_GRACE_MS - 1 })).toEqual([]);
    expect(reconcileApprovals({ store: late.store, dir: late.dir, nowMs: Date.parse(LATER) + EXPIRY_GRACE_MS + 1 }).map((a) => a.decidedVia)).toEqual(["expired"]);
  });
});

describe("decideApproval", () => {
  function pending() {
    const store = freshStore();
    applyApprovalRecord(store, waiting());
    return { store, dir: tmp("sbappr-") };
  }

  test("allow and deny are delivered to the hook's file, then recorded as web decisions", () => {
    for (const decision of ["allow", "deny"] as const) {
      const { store, dir } = pending();
      const r = decideApproval({ store, dir, nowMs: NOW_MS }, ID, decision);
      expect(r).toMatchObject({ ok: true, approval: { outcome: decision, decidedVia: "web", decidedAt: at(30) } });
      expect(decisionIn(dir)).toEqual({ behavior: decision });
    }
  });

  test("refused: bad decision, unknown, already settled, too close to the hook's deadline", () => {
    const { store, dir } = pending();
    expect(decideApproval({ store, dir, nowMs: NOW_MS }, ID, "none")).toMatchObject({ ok: false, status: 400 });
    expect(decideApproval({ store, dir, nowMs: NOW_MS }, "ffffffffffffffff", "allow")).toMatchObject({ ok: false, status: 404 });
    expect(decideApproval({ store, dir, nowMs: Date.parse(LATER) - 1000 }, ID, "allow")).toMatchObject({ ok: false, status: 409, error: expect.stringContaining("no longer waiting") });
    expect(existsSync(join(dir, `${ID}.json`))).toBe(false);
    decideApproval({ store, dir, nowMs: NOW_MS }, ID, "allow");
    expect(decideApproval({ store, dir, nowMs: NOW_MS }, ID, "deny")).toMatchObject({ ok: false, status: 409, error: expect.stringContaining("already answered (web)") });
    expect(decisionIn(dir)).toEqual({ behavior: "allow" });
  });

  test("an undeliverable decision is an error and the request stays pending", () => {
    const { store } = pending();
    const notADir = join(tmp(), "file");
    writeFileSync(notADir, "");
    expect(decideApproval({ store, dir: notADir, nowMs: NOW_MS }, ID, "allow")).toMatchObject({ ok: false, status: 500 });
    expect(store.pendingApprovals()).toHaveLength(1);
  });
});

describe("decision files and heartbeat", () => {
  test("ids are checked, the heartbeat comes and goes, stale files are cleaned up", () => {
    const dir = tmp("sbappr-");
    expect(() => writeDecision(dir, "../../x", "allow")).toThrow("invalid approval id");
    touchHeartbeat(dir);
    expect(existsSync(join(dir, ".alive"))).toBe(true);
    writeDecision(dir, ID, "none");
    writeDecision(dir, "ffffffffffffffff", "none");
    const old = new Date(Date.now() - 2 * 60 * 60 * 1000);
    utimesSync(join(dir, `${ID}.json`), old, old);
    utimesSync(join(dir, ".alive"), old, old);
    expect(cleanupDecisions(dir, Date.now())).toBe(1);
    expect([existsSync(join(dir, `${ID}.json`)), existsSync(join(dir, "ffffffffffffffff.json")), existsSync(join(dir, ".alive"))]).toEqual([false, true, true]);
    removeHeartbeat(dir);
    expect(existsSync(join(dir, ".alive"))).toBe(false);
    expect(cleanupDecisions(join(dir, "missing"), Date.now())).toBe(0);
  });
});

describe("ingest", () => {
  test("approval lines become approvals: no events row, no session created", () => {
    const home = tmp("sbappr-home-");
    const spool = join(home, "spool");
    mkdirSync(spool);
    const start = { v: 1, ts: at(1), pid: 7, payload: fixture("SessionStart") };
    writeFileSync(join(spool, "2026-11-27.jsonl"), [JSON.stringify(start), JSON.stringify(waiting(ID, at(10), { session_id: "other-session-1" }))].join("\n") + "\n");
    const store = freshStore();
    const r = ingestOnce(store, spool, { gitBranch: () => undefined });
    expect(r.approvals.map((a) => a.sessionId)).toEqual(["other-session-1"]);
    expect(store.getSession("other-session-1")).toBeUndefined();
    expect(store.eventsFor("other-session-1", 10)).toEqual([]);
  });
});

describe("approval routes", () => {
  const TOKEN = "f".repeat(64);
  const auth = { Authorization: `Bearer ${TOKEN}` };
  let server: AppServer | undefined;
  afterEach(() => server?.stop(true));

  function start(withDir = true) {
    const store = freshStore();
    const dir = tmp("sbappr-");
    applyApprovalRecord(store, waiting(ID, new Date().toISOString(), { wait_until: new Date(Date.now() + 600_000).toISOString() }));
    server = createServer({ store, token: TOKEN, port: 0, version: "x", ...(withDir ? { approvalsDir: dir } : {}) });
    const base = `http://127.0.0.1:${server.port}`;
    const post = (id: string, body: unknown, headers: Record<string, string> = {}) =>
      fetch(`${base}/api/approvals/${id}`, { method: "POST", headers: { ...auth, Origin: base, "Content-Type": "application/json", ...headers }, body: typeof body === "string" ? body : JSON.stringify(body) });
    return { store, dir, base, post };
  }

  test("list pending; decide; every dashboard hears about it; a second answer is refused", async () => {
    const t = start();
    expect((await fetch(`${t.base}/api/approvals`)).status).toBe(401);
    expect(((await (await fetch(`${t.base}/api/approvals`, { headers: auth })).json()) as { approvals: unknown[] }).approvals).toHaveLength(1);
    const messages: string[] = [];
    const ws = new BunWebSocket(`ws://127.0.0.1:${server?.port}/api/stream`, { headers: { Origin: t.base, Authorization: `Bearer ${TOKEN}` } });
    ws.onmessage = (e) => messages.push(String(e.data));
    await new Promise((resolve) => (ws.onopen = resolve));
    const res = await t.post(ID, { decision: "allow" });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { approval: { decidedVia: string } }).approval.decidedVia).toBe("web");
    expect(decisionIn(t.dir)).toEqual({ behavior: "allow" });
    for (let i = 0; i < 20 && messages.length === 0; i++) await Bun.sleep(25);
    expect(JSON.parse(messages[0] ?? "{}")).toMatchObject({ type: "approval", approval: { id: ID, outcome: "allow", decidedVia: "web" } });
    ws.close();
    expect((await t.post(ID, { decision: "deny" })).status).toBe(409);
    expect(((await (await fetch(`${t.base}/api/approvals`, { headers: auth })).json()) as { approvals: unknown[] }).approvals).toEqual([]);
  });

  test("request checks: same-origin POST, a valid decision, a small body, a known id, right method; 501 without the folder", async () => {
    const t = start();
    expect((await t.post(ID, { decision: "allow" }, { Origin: "http://evil.example" })).status).toBe(403);
    expect((await t.post(ID, { decision: "yes" })).status).toBe(400);
    expect((await t.post(ID, { decision: "deny", message: 1 })).status).toBe(400);
    expect((await t.post(ID, { decision: "allow", suggestion: 0.5 })).status).toBe(400);
    expect((await t.post(ID, { decision: "allow", mode: "unsafe" })).status).toBe(400);
    expect((await t.post(ID, "not json")).status).toBe(400);
    expect((await t.post(ID, { decision: "allow", pad: "x".repeat(MAX_BODY_BYTES) })).status).toBe(413);
    expect((await t.post("ffffffffffffffff", { decision: "allow" })).status).toBe(404);
    expect((await t.post("not-an-id", { decision: "allow" })).status).toBe(404);
    expect((await fetch(`${t.base}/api/approvals/${ID}`, { headers: auth })).status).toBe(405);
    expect((await fetch(`${t.base}/api/approvals`, { method: "POST", headers: { ...auth, Origin: t.base } })).status).toBe(405);
    expect(t.store.pendingApprovals()).toHaveLength(1);
    server?.stop(true);
    const u = start(false);
    expect((await fetch(`${u.base}/api/approvals`, { headers: auth })).status).toBe(501);
  });
});

describe("requests too large to show", () => {
  test("recorded as dropped; the dashboard can't approve them (answer in the terminal)", () => {
    const store = freshStore();
    const dir = tmp("sbappr-");
    applyApprovalRecord(store, waiting(ID, at(10), { tool_name: "MultiEdit", tool_input: {}, input_dropped: true }));
    expect(store.getApproval(ID)).toMatchObject({ toolName: "MultiEdit", inputDropped: true });
    expect(decideApproval({ store, dir, nowMs: NOW_MS }, ID, "allow")).toMatchObject({ ok: false, status: 409, error: expect.stringContaining("too large") });
    expect(existsSync(join(dir, `${ID}.json`))).toBe(false);
  });
});

describe("questions (AskUserQuestion)", () => {
  const QUESTIONS = [
    { question: "Which database?", header: "DB", multiSelect: false, options: [{ label: "Postgres", description: "SQL" }, { label: "Mongo", description: "Docs" }] },
    { question: "Features?", multiSelect: true, options: [{ label: "Auth" }, { label: "Search" }] },
  ];
  function asking(input: unknown = { questions: QUESTIONS }) {
    const store = freshStore();
    applyApprovalRecord(store, waiting(ID, at(10), { tool_name: "AskUserQuestion", tool_input: input }));
    return { store, dir: tmp("sbappr-") };
  }

  test("recorded as a pending approval", () => {
    expect(asking().store.pendingApprovals()).toMatchObject([{ toolName: "AskUserQuestion" }]);
  });

  test("answers go to the hook by position, recorded as answered", () => {
    const { store, dir } = asking();
    const r = decideApproval({ store, dir, nowMs: NOW_MS }, ID, "answer", ["Postgres", "Auth, my own"]);
    expect(r).toMatchObject({ ok: true, approval: { outcome: "answered", decidedVia: "web" } });
    expect(decisionIn(dir)).toEqual({ behavior: "allow", answers: ["Postgres", "Auth, my own"] });
  });

  test("deny (decline) still works", () => {
    const { store, dir } = asking();
    expect(decideApproval({ store, dir, nowMs: NOW_MS }, ID, "deny")).toMatchObject({ ok: true, approval: { outcome: "deny" } });
    expect(decisionIn(dir)).toEqual({ behavior: "deny" });
  });

  test("refused, nothing delivered: a plain allow, missing/blank/too long/wrong count/non-string answers", () => {
    const { store, dir } = asking();
    for (const [decision, answers] of [
      ["allow", undefined],
      ["answer", undefined],
      ["answer", ["Postgres"]],
      ["answer", ["Postgres", "Auth", "extra"]],
      ["answer", ["Postgres", "   "]],
      ["answer", ["Postgres", "x".repeat(1001)]],
      ["answer", ["Postgres", 3]],
      ["answer", "Postgres"],
    ] as const) {
      expect(decideApproval({ store, dir, nowMs: NOW_MS }, ID, decision, answers)).toMatchObject({ ok: false, status: 400 });
    }
    expect(existsSync(join(dir, `${ID}.json`))).toBe(false);
    expect(store.pendingApprovals()).toHaveLength(1);
  });

  test("answers are only for questions; unreadable questions and duplicate question text go to the terminal", () => {
    const bash = freshStore();
    applyApprovalRecord(bash, waiting());
    expect(decideApproval({ store: bash, dir: tmp(), nowMs: NOW_MS }, ID, "answer", ["a"])).toMatchObject({ ok: false, status: 400 });
    const unreadable = asking({ questions: "nope" });
    expect(decideApproval({ ...unreadable, nowMs: NOW_MS }, ID, "answer", ["a"])).toMatchObject({ ok: false, status: 409 });
    const dup = asking({ questions: [QUESTIONS[0], QUESTIONS[0]] });
    expect(decideApproval({ ...dup, nowMs: NOW_MS }, ID, "answer", ["a", "b"])).toMatchObject({ ok: false, status: 400, error: expect.stringContaining("same text") });
  });

  test("route: POST {decision: answer, answers} answers it", async () => {
    const store = freshStore();
    const dir = tmp("sbappr-");
    applyApprovalRecord(store, waiting(ID, new Date().toISOString(), { tool_name: "AskUserQuestion", tool_input: { questions: QUESTIONS }, wait_until: new Date(Date.now() + 600_000).toISOString() }));
    const token = "f".repeat(64);
    const server = createServer({ store, token, port: 0, version: "x", approvalsDir: dir });
    try {
      const base = `http://127.0.0.1:${server.port}`;
      const post = (body: unknown) => fetch(`${base}/api/approvals/${ID}`, { method: "POST", headers: { Authorization: `Bearer ${token}`, Origin: base, "Content-Type": "application/json" }, body: JSON.stringify(body) });
      expect((await post({ decision: "allow" })).status).toBe(400);
      const res = await post({ decision: "answer", answers: ["Mongo", "Search"] });
      expect(res.status).toBe(200);
      expect(((await res.json()) as { approval: { outcome: string } }).approval.outcome).toBe("answered");
      expect(decisionIn(dir)).toEqual({ behavior: "allow", answers: ["Mongo", "Search"] });
    } finally {
      server.stop(true);
    }
  });
});

test("shortened nested input is terminal-only", () => {
  const store = freshStore();
  expect(applyApprovalRecord(store, waiting(ID, at(10), { tool_input: { nested: ["safe…[+42 chars]"] } }))).toMatchObject({ inputDropped: true });
  expect(decideApproval({ store, dir: tmp(), nowMs: NOW_MS }, ID, "allow")).toMatchObject({ ok: false, status: 409, error: expect.stringContaining("terminal") });
});

describe("approval capabilities", () => {
  const suggestion = { type: "addRules", behavior: "allow", destination: "userSettings", rules: [{ toolName: "Bash", ruleContent: "npm test" }] };
  test("persists validated capabilities and suggestions and restricts permissions to the session", () => {
    const store = freshStore();
    const dir = tmp();
    applyApprovalRecord(store, waiting(ID, at(10), { hook_caps: ["permissions", "unknown"], permission_suggestions: [{ ...suggestion, rules: [] }, suggestion] }));
    expect(store.getApproval(ID)).toMatchObject({ caps: ["permissions"], suggestions: [suggestion] });
    expect(decideApproval({ store, dir, nowMs: NOW_MS }, ID, "allow", undefined, "web", { suggestion: 0 })).toMatchObject({ ok: true });
    expect(decisionIn(dir)).toEqual({ behavior: "allow", permissions: [{ ...suggestion, destination: "session" }] });
    expect(store.getApproval(ID)?.decisionDetail).toMatchObject({ suggestion: { ...suggestion, destination: "session" } });
  });
  test("invalid suggestions are discarded and old hooks cannot receive denial messages", () => {
    const store = freshStore();
    applyApprovalRecord(store, waiting(ID, at(10), { hook_caps: ["permissions"], permission_suggestions: [{ ...suggestion, rules: Array(9).fill({ toolName: "Bash" }) }] }));
    expect(store.getApproval(ID)?.suggestions).toBeUndefined();
    expect(decideApproval({ store, dir: tmp(), nowMs: NOW_MS }, ID, "allow", undefined, "web", { suggestion: 0 })).toMatchObject({ ok: false, status: 400 });
    expect(decideApproval({ store, dir: tmp(), nowMs: NOW_MS }, ID, "deny", undefined, "web", { message: "No" })).toMatchObject({ ok: false, status: 409 });
  });
  test("denial messages are cleaned and bounded", () => {
    const store = freshStore();
    const dir = tmp();
    applyApprovalRecord(store, waiting(ID, at(10), { hook_caps: ["deny_message"] }));
    expect(decideApproval({ store, dir, nowMs: NOW_MS }, ID, "deny", undefined, "web", { message: "x".repeat(2001) })).toMatchObject({ status: 413 });
    expect(decideApproval({ store, dir, nowMs: NOW_MS }, ID, "deny", undefined, "web", { message: "  no\u0000\nthanks  " })).toMatchObject({ ok: true });
    expect(decisionIn(dir)).toEqual({ behavior: "deny", message: "no\nthanks" });
  });
  test("plan support requires capability and delivers a session mode or a denial", () => {
    for (const choice of ["allow", "deny"] as const) {
      const store = freshStore();
      const dir = tmp();
      expect(applyApprovalRecord(store, waiting(ID, at(10), { tool_name: "ExitPlanMode" }))).toBeUndefined();
      expect(applyApprovalRecord(store, waiting(ID, at(10), { tool_name: "ExitPlanMode", tool_input: { plan: "Do the work" }, hook_caps: ["plan", "deny_message"] }))).toMatchObject({ summary: "Plan review" });
      if (choice === "allow") expect(decideApproval({ store, dir, nowMs: NOW_MS }, ID, "allow")).toMatchObject({ status: 400 });
      expect(decideApproval({ store, dir, nowMs: NOW_MS }, ID, choice, undefined, "web", choice === "allow" ? { mode: "acceptEdits" } : {})).toMatchObject({ ok: true });
      expect(store.getApproval(ID)?.decisionDetail).toEqual(choice === "allow" ? { mode: "acceptEdits" } : { message: "Keep planning: the user wants changes to the plan before you start." });
      expect(decisionIn(dir)).toEqual(choice === "allow" ? { behavior: "allow", permissions: [{ type: "setMode", mode: "acceptEdits", destination: "session" }] } : { behavior: "deny", message: "Keep planning: the user wants changes to the plan before you start." });
    }
  });
  test("heartbeat advertises plan support", () => {
    const dir = tmp();
    touchHeartbeat(dir);
    expect(JSON.parse(readFileSync(join(dir, ".alive"), "utf8"))).toEqual({ v: 2, caps: ["plan"] });
  });
});


test("chat plan approval respects readable length and denial remains available", () => {
  for (const [size, decision, expected] of [[2400, "allow", true], [2401, "allow", false], [40000, "deny", true]] as const) {
    const store = freshStore();
    const dir = tmp();
    applyApprovalRecord(store, waiting(ID, at(10), { tool_name: "ExitPlanMode", tool_input: { plan: "x".repeat(size) }, hook_caps: ["plan", "deny_message"] }));
    const result = decideApproval({ store, dir, nowMs: NOW_MS }, ID, decision, undefined, "telegram", decision === "allow" ? { mode: "default" } : {});
    expect(result.ok).toBe(expected);
  }
});

test("decision detail survives a database read", () => {
  const store = freshStore();
  const dir = tmp();
  applyApprovalRecord(store, waiting(ID, at(10), { hook_caps: ["deny_message"] }));
  decideApproval({ store, dir, nowMs: NOW_MS }, ID, "deny", undefined, "web", { message: "Please revise" });
  expect(store.getApproval(ID)?.decisionDetail).toEqual({ message: "Please revise" });
});


test("plan ingestion keeps 10k input and marks shortened 40k input", () => {
  for (const [length, dropped] of [[10_000, false], [40_000, true]] as const) {
    const store = freshStore();
    const line = waitingLine({ id: ID, sessionId: S, toolName: "ExitPlanMode", toolInput: { plan: "p".repeat(length) }, cwd: "/work", waitUntil: LATER }, at(10), {});
    const approval = applyApprovalRecord(store, JSON.parse(line) as SpoolRecord);
    expect(approval?.inputDropped === true).toBe(dropped);
  }
});


test("plan approval rejects missing or unreadable plans through the dashboard and chat", () => {
  for (const input of [null, {}, { plan: "" }, { plan: "   " }, { plan: "---" }]) {
    for (const via of ["web", "telegram"] as const) {
      const store = freshStore();
      const dir = tmp();
      applyApprovalRecord(store, waiting(ID, at(10), { tool_name: "ExitPlanMode", tool_input: input, hook_caps: ["plan"] }));
      expect(decideApproval({ store, dir, nowMs: NOW_MS }, ID, "allow", undefined, via, { mode: "default" })).toMatchObject({ status: 409 });
      expect(existsSync(join(dir, `${ID}.json`))).toBe(false);
    }
  }
});

test("hidden plan characters are refused in chat but remain reviewable on the dashboard", () => {
  for (const via of ["web", "telegram"] as const) {
    const store = freshStore();
    const dir = tmp();
    applyApprovalRecord(store, waiting(ID, at(10), { tool_name: "ExitPlanMode", tool_input: { plan: "a\u200bb" }, hook_caps: ["plan"] }));
    expect(decideApproval({ store, dir, nowMs: NOW_MS }, ID, "allow", undefined, via, { mode: "default" }).ok).toBe(via === "web");
  }
});

test("Codex approvals use canonical tool names and inputs while Claude stays native", () => {
  const native = waiting(ID, at(10), { tool_name: "exec_command", tool_input: { cmd: "npm test" } });
  expect(applyApprovalRecord(freshStore(), { ...native, harness: "codex" })).toMatchObject({ toolName: "Bash", summary: "Bash: npm test", input: { cmd: "npm test", command: "npm test" } });
  expect(applyApprovalRecord(freshStore(), native)).toMatchObject({ toolName: "exec_command", summary: "exec_command", input: { cmd: "npm test" } });
});
