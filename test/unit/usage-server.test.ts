import { afterEach, describe, expect, test } from "bun:test";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { SpoolRecord } from "../../src/core/types";
import { createStore, migrate, openDb, type Store } from "../../src/server/db";
import { createServer, type AppServer } from "../../src/server/http";
import { ingestOnce, settleBackground } from "../../src/server/ingest";
import { pruneCounters } from "../../src/server/liveness";
import { applyStatusRecord, usageSummary } from "../../src/server/usage";
import { fixture, rec, session, tmp } from "../helpers";

const UTC = 0;
const ts = (h: number, m = 0) => `2026-11-28T${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:00.000Z`;

function freshStore(): Store {
  const db = openDb(join(tmp(), "switchboard.db"));
  migrate(db);
  return createStore(db);
}

function sample(sessionId: string, cost: number | undefined, at: string, pid = 100, extra: Record<string, unknown> = {}): SpoolRecord {
  return { v: 1, ts: at, pid, kind: "status", payload: { session_id: sessionId, ...(cost !== undefined ? { cost: { total_cost_usd: cost } } : {}), ...extra } };
}

describe("applyStatusRecord: spend per process, attributed to session and day", () => {
  test("costless samples need no pid and keep Codex quota separate from Claude", () => {
    const store = freshStore();
    store.putSession(session({ sessionId: "C", harness: "codex" }));
    applyStatusRecord(store, sample("A", 0, ts(9), 100, { rate_limits: { five_hour: { used_percentage: 20 } } }), UTC);
    const record: SpoolRecord = { v: 1, ts: ts(10), harness: "codex", kind: "status", payload: { session_id: "C", cost: { total_cost_usd: 42 }, context_window: { total_input_tokens: 123 }, rate_limits: { five_hour: { used_percentage: 70 } } } };
    expect(applyStatusRecord(store, record, UTC)).toEqual({ sessionId: "C" });
    expect(store.getUsage("C")).toEqual({ sampleTs: ts(10), inputTokens: 123 });
    expect(store.getSession("C")?.usage).toEqual({ sampleTs: ts(10), inputTokens: 123 });
    expect(store.dailyTotals("2026-11-28")).toEqual([]);
    expect(store.rateLimits()).toEqual(expect.arrayContaining([
      { window: "five_hour", usedPct: 20, sampleTs: ts(9) },
      { harness: "codex", window: "five_hour", usedPct: 70, sampleTs: ts(10) },
    ]));
    store.putRateLimit({ harness: "opencode", window: "five_hour", usedPct: 40, sampleTs: ts(10) });
    expect(store.rateLimits()).toContainEqual({ harness: "opencode", window: "five_hour", usedPct: 40, sampleTs: ts(10) });
  });
  test("cost-capable harness samples book cumulative session deltas without a pid", () => {
    const store = freshStore();
    const record = (cost: number, at: string): SpoolRecord => ({ v: 1, ts: at, harness: "opencode", kind: "status", payload: { session_id: "S", cost: { total_cost_usd: cost } } });
    applyStatusRecord(store, record(1, ts(9)), UTC);
    applyStatusRecord(store, record(1.5, ts(10)), UTC);
    expect(store.dailyTotals("2026-11-28")[0]?.costUsd).toBe(1.5);
    applyStatusRecord(store, record(0.2, ts(11)), UTC);
    expect(store.dailyTotals("2026-11-28")[0]?.costUsd).toBe(1.5);
    applyStatusRecord(store, record(0.7, ts(12)), UTC);
    expect(store.getUsage("S")?.costUsd).toBe(0.7);
    expect(store.dailyTotals("2026-11-28")[0]?.costUsd).toBeCloseTo(2);
    expect(applyStatusRecord(store, record(99, ts(8)), UTC)).toBeUndefined();
  });
  test("a session switch on one process is a baseline; later steps and resets count per session", () => {
    const store = freshStore();
    applyStatusRecord(store, sample("A", 0, ts(9)), UTC); // process starts: baseline, books nothing
    applyStatusRecord(store, sample("A", 1.0, ts(10)), UTC);
    applyStatusRecord(store, sample("B", 1.2, ts(11)), UTC); // session switch: baseline, books nothing
    applyStatusRecord(store, sample("B", 0.1, ts(12)), UTC); // counter reset: +0.10
    applyStatusRecord(store, sample("B", 0.3, ts(13)), UTC); // +0.20
    expect(store.getUsage("A")?.costUsd).toBeCloseTo(1.0, 10);
    expect(store.getUsage("B")?.costUsd).toBeCloseTo(0.3, 10);
    expect(store.dailyTotals("2026-11-28")).toEqual([{ day: "2026-11-28", costUsd: expect.closeTo(1.3, 10) }]);
  });

  test("separate processes have separate counters; a resumed session (new pid) adds to the same session", () => {
    const store = freshStore();
    applyStatusRecord(store, sample("S", 0, ts(8), 100), UTC); // process starts: baseline, books nothing
    applyStatusRecord(store, sample("T", 0, ts(8), 200), UTC); // process starts: baseline, books nothing
    applyStatusRecord(store, sample("S", 0.4, ts(9), 100), UTC);
    applyStatusRecord(store, sample("T", 0.7, ts(9, 1), 200), UTC);
    applyStatusRecord(store, sample("S", 0.4, ts(10), 300), UTC); // resumed process: restored baseline, books nothing
    applyStatusRecord(store, sample("S", 0.65, ts(11), 300), UTC);
    expect(store.getUsage("S")?.costUsd).toBeCloseTo(0.65, 10);
    expect(store.getUsage("T")?.costUsd).toBeCloseTo(0.7, 10);
  });

  test("a stale sample is ignored entirely; samples without session or pid are skipped", () => {
    const store = freshStore();
    applyStatusRecord(store, sample("A", 0, ts(8)), UTC); // process starts: baseline, books nothing
    applyStatusRecord(store, sample("A", 0.5, ts(10), 100, { context_window: { used_percentage: 40 } }), UTC);
    expect(applyStatusRecord(store, sample("A", 0.2, ts(9), 100, { context_window: { used_percentage: 10 } }), UTC)).toBeUndefined();
    expect(store.getUsage("A")).toMatchObject({ costUsd: 0.5, contextPct: 40 });
    expect(applyStatusRecord(store, { v: 1, ts: ts(11), kind: "status", payload: { session_id: "A", cost: { total_cost_usd: 9 } } }, UTC)).toBeUndefined();
    expect(applyStatusRecord(store, { v: 1, ts: ts(11), pid: 100, kind: "status", payload: { cost: { total_cost_usd: 9 } } }, UTC)).toBeUndefined();
  });

  test("context, tokens and model come from the latest sample; missing values keep the previous ones", () => {
    const store = freshStore();
    const cw = { context_window: { used_percentage: 7, total_input_tokens: 65055, total_output_tokens: 81, context_window_size: 1000000 }, model: { id: "claude-haiku-5-5", display_name: "Haiku 5.5" } };
    applyStatusRecord(store, sample("A", 0, ts(9)), UTC); // process starts: baseline, books nothing
    applyStatusRecord(store, sample("A", 0.01, ts(10), 100, cw), UTC);
    applyStatusRecord(store, sample("A", 0.02, ts(11), 100, { context_window: { used_percentage: null } }), UTC);
    expect(store.getUsage("A")).toEqual({ costUsd: 0.02, sampleTs: ts(11), contextPct: 7, inputTokens: 65055, outputTokens: 81, contextWindow: 1000000, model: "Haiku 5.5" });
  });

  test("effort persists, is merged into session reads, and survives missing samples", () => {
    const store = freshStore();
    store.putSession(session({ sessionId: "A" }));
    applyStatusRecord(store, sample("A", 0, ts(9), 100, { effort: { level: "high" } }), UTC);
    applyStatusRecord(store, sample("A", 0, ts(10)), UTC);
    expect(store.getUsage("A")?.effort).toBe("high");
    expect(store.getSession("A")?.usage?.effort).toBe("high");
    applyStatusRecord(store, sample("A", 0, ts(11), 100, { effort: { level: "max" } }), UTC);
    expect(store.listSessions({ all: true })[0]?.usage?.effort).toBe("max");
  });

  test("spend is attributed to the local day of each sample", () => {
    const store = freshStore();
    applyStatusRecord(store, sample("A", 0, "2026-11-28T22:00:00.000Z"), UTC); // process starts: baseline, books nothing
    applyStatusRecord(store, sample("A", 1.0, "2026-11-28T23:00:00.000Z"), UTC);
    applyStatusRecord(store, sample("A", 1.5, "2026-11-29T01:00:00.000Z"), UTC);
    expect(store.dailyTotals("2026-11-01")).toEqual([
      { day: "2026-11-28", costUsd: 1.0 },
      { day: "2026-11-29", costUsd: 0.5 },
    ]);
  });

  test("a resumed process's first sample is a restored lifetime total: it books nothing, later steps count", () => {
    const store = freshStore();
    applyStatusRecord(store, sample("S", 747.55, ts(10), 100), UTC); // resumed process: restored baseline, books nothing
    expect(store.getUsage("S")?.costUsd).toBe(0);
    expect(store.dailyTotals("2026-11-28")).toEqual([]);
    applyStatusRecord(store, sample("S", 747.80, ts(11), 100), UTC);
    expect(store.getUsage("S")?.costUsd).toBeCloseTo(0.25, 10);
    expect(store.dailyTotals("2026-11-28")).toEqual([{ day: "2026-11-28", costUsd: expect.closeTo(0.25, 10) }]);
  });

  test("in-process /resume (observed): the resumed session's restored total books nothing, whether or not it was seen before", () => {
    const store = freshStore();
    applyStatusRecord(store, sample("K", 0, ts(8), 200), UTC);
    applyStatusRecord(store, sample("K", 21.12, ts(9), 200), UTC);
    applyStatusRecord(store, sample("C", 0, ts(10), 100), UTC);
    applyStatusRecord(store, sample("K", 21.12, ts(10, 1), 100), UTC);
    applyStatusRecord(store, sample("K", 21.5, ts(10, 2), 100), UTC);
    applyStatusRecord(store, sample("U", 31.79, ts(10, 3), 100), UTC);
    expect(store.getUsage("K")?.costUsd).toBeCloseTo(21.5, 10);
    expect(store.getUsage("U")?.costUsd).toBe(0);
    expect(store.getUsage("C")?.costUsd).toBe(0);
    expect(store.dailyTotals("2026-11-28")).toEqual([{ day: "2026-11-28", costUsd: expect.closeTo(21.5, 10) }]);
  });

  test("a reused pid starts a fresh counter once cleanup has dropped the dead process's counter", () => {
    const store = freshStore();
    applyStatusRecord(store, sample("A", 0, ts(10), 100), UTC);
    applyStatusRecord(store, sample("A", 5.0, ts(11), 100), UTC);
    applyStatusRecord(store, sample("A", 5.0, ts(11, 30), 200), UTC);
    applyStatusRecord(store, sample("A", 9.0, ts(11, 40), 200), UTC);
    const deadSince = new Map<number, string>();
    const p = { alive: (pid: number) => pid === 200, startTime: () => undefined };
    pruneCounters(store, p, deadSince, ts(11, 45));
    expect(store.getCounter(100)).toBeDefined();
    applyStatusRecord(store, sample("A", 9.2, ts(11, 50), 200), UTC);
    pruneCounters(store, p, deadSince, ts(12));
    expect(store.getCounter(100)).toBeUndefined();
    applyStatusRecord(store, sample("A", 9.2, ts(13), 100), UTC);
    expect(store.getUsage("A")?.costUsd).toBeCloseTo(9.2, 10);
    applyStatusRecord(store, sample("A", 9.5, ts(14), 100), UTC);
    expect(store.getUsage("A")?.costUsd).toBeCloseTo(9.5, 10);
    expect(store.dailyTotals("2026-11-28")).toEqual([{ day: "2026-11-28", costUsd: expect.closeTo(9.5, 10) }]);
  });

  test("a dead process's last sample still in the spool is booked, not lost", () => {
    const store = freshStore();
    applyStatusRecord(store, sample("A", 0, ts(10), 100), UTC);
    applyStatusRecord(store, sample("A", 3.0, ts(11), 100), UTC);
    applyStatusRecord(store, sample("B", 0, ts(12), 200), UTC);
    applyStatusRecord(store, sample("B", 0.1, ts(12, 1), 200), UTC);
    pruneCounters(store, { alive: (pid) => pid === 200, startTime: () => undefined }, new Map(), ts(12, 2));
    expect(store.getCounter(100)).toBeDefined();
    applyStatusRecord(store, sample("A", 3.4, ts(11, 59), 100), UTC);
    expect(store.getUsage("A")?.costUsd).toBeCloseTo(3.4, 10);
  });

  test("a status record with a malformed ts is skipped", () => {
    const store = freshStore();
    expect(applyStatusRecord(store, sample("A", 1, "x"), UTC)).toBeUndefined();
    expect(applyStatusRecord(store, sample("A", 1, "2026-11-28 10:00"), UTC)).toBeUndefined();
    expect(store.getUsage("A")).toBeUndefined();
    expect(store.getCounter(100)).toBeUndefined();
  });

  test("a reused pid whose counter survived (server down during reuse) books nothing for a different session", () => {
    const store = freshStore();
    applyStatusRecord(store, sample("A", 0, ts(10), 100), UTC);
    applyStatusRecord(store, sample("A", 5, ts(11), 100), UTC);
    applyStatusRecord(store, sample("R", 747.55, ts(13), 100), UTC);
    expect(store.getUsage("R")?.costUsd).toBe(0);
    applyStatusRecord(store, sample("R", 748, ts(14), 100), UTC);
    expect(store.getUsage("R")?.costUsd).toBeCloseTo(0.45, 10);
    expect(store.dailyTotals("2026-11-28")).toEqual([{ day: "2026-11-28", costUsd: expect.closeTo(5.45, 10) }]);
  });

  test("a sample whose pid is 1 (claude already exited) is skipped", () => {
    const store = freshStore();
    expect(applyStatusRecord(store, sample("A", 1, ts(10), 1), UTC)).toBeUndefined();
    expect(store.getUsage("A")).toBeUndefined();
    expect(store.getCounter(1)).toBeUndefined();
  });

  test("rate limits: the newest sample wins per window", () => {
    const store = freshStore();
    applyStatusRecord(store, sample("A", 0.1, ts(10), 100, { rate_limits: { five_hour: { used_percentage: 20, resets_at: 4102444800 } } }), UTC);
    applyStatusRecord(store, sample("B", 0.1, ts(9), 200, { rate_limits: { five_hour: { used_percentage: 5, resets_at: 4102444800 } } }), UTC);
    expect(store.rateLimits()).toEqual([{ window: "five_hour", usedPct: 20, resetsAt: 4102444800, sampleTs: ts(10) }]);
  });
});

describe("store: usage merged on read, never stored in the state blob", () => {
  test("a sample may arrive before SessionStart; the session gets its usage once it exists", () => {
    const store = freshStore();
    applyStatusRecord(store, sample("early", 0, ts(9)), UTC); // process starts: baseline, books nothing
    applyStatusRecord(store, sample("early", 0.3, ts(10)), UTC);
    expect(store.getSession("early")).toBeUndefined();
    store.putSession(session({ sessionId: "early" }));
    expect(store.getSession("early")?.usage?.costUsd).toBeCloseTo(0.3, 10);
    expect(store.listSessions({ all: true })[0]?.usage?.costUsd).toBeCloseTo(0.3, 10);
    expect(store.liveSessions()[0]?.usage).toBeDefined();
  });

  test("putSession strips usage, so the session_usage table stays the only source", () => {
    const db = openDb(join(tmp(), "switchboard.db"));
    migrate(db);
    const store = createStore(db);
    store.putSession({ ...session({ sessionId: "x" }), usage: { costUsd: 99, sampleTs: ts(1) } });
    const raw = db.query<{ data: string }, []>("SELECT data FROM sessions").get();
    expect(raw?.data).not.toContain("usage");
    expect(store.getSession("x")?.usage).toBeUndefined();
  });
});

describe("ingest routing", () => {
  test("Codex quota uses rollout time across sessions", () => {
    const store = freshStore();
    const dir = tmp();
    const line = (at: string, used: number) => JSON.stringify({ timestamp: at, type: "event_msg", payload: { type: "token_count", rate_limits: { primary: { window_minutes: 300, used_percent: used } } } }) + "\n";
    const newest = join(dir, "new.jsonl"), oldest = join(dir, "old.jsonl");
    writeFileSync(newest, line(ts(11), 70));
    writeFileSync(oldest, line(ts(9), 20));
    store.putSession(session({ sessionId: "new", harness: "codex", nativeTranscriptPath: newest }));
    store.putSession(session({ sessionId: "old", harness: "codex", nativeTranscriptPath: oldest }));
    settleBackground(store, ts(12));
    expect(store.rateLimits()).toContainEqual({ harness: "codex", window: "five_hour", usedPct: 70, sampleTs: ts(11) });
    appendFileSync(oldest, JSON.stringify({ timestamp: ts(12), type: "turn_context", payload: { model: "gpt-5.5" } }) + "\n");
    settleBackground(store, ts(12));
    expect(store.rateLimits()).toContainEqual({ harness: "codex", window: "five_hour", usedPct: 70, sampleTs: ts(11) });
  });
  test("a final SessionEnd hook refreshes usage for the ended session", () => {
    const store = freshStore();
    const path = join(tmp(), "rollout.jsonl");
    writeFileSync(path, JSON.stringify({ type: "event_msg", payload: { type: "token_count", info: { total_token_usage: { input_tokens: 321 } } } }) + "\n");
    store.putSession(session({ sessionId: "C", harness: "codex", nativeTranscriptPath: path }));
    const spool = tmp("sbspool-");
    const record = { v: 1, ts: ts(10), harness: "codex", payload: { session_id: "C", hook_event_name: "SessionEnd", reason: "exit" } };
    writeFileSync(join(spool, "2026-11-28.jsonl"), JSON.stringify(record) + "\n");
    expect(ingestOnce(store, spool, { gitBranch: () => undefined }).usageChanged).toBe(true);
    expect(store.getSession("C")).toMatchObject({ status: "ended", usage: { inputTokens: 321 } });
  });
  test("refreshes quiet live Codex sessions and only reports changed samples", () => {
    const store = freshStore();
    const path = join(tmp(), "rollout.jsonl");
    const line = (input: number) => JSON.stringify({ type: "event_msg", payload: { type: "token_count", info: { total_token_usage: { input_tokens: input } }, rate_limits: { primary: { window_minutes: 300, used_percent: 30 } } } }) + "\n";
    writeFileSync(path, line(123));
    store.putSession(session({ sessionId: "C", harness: "codex", nativeTranscriptPath: path }));
    expect(settleBackground(store, ts(10))).toEqual(["C"]);
    expect(store.getSession("C")?.usage).toEqual({ sampleTs: ts(10), inputTokens: 123 });
    expect(settleBackground(store, ts(11))).toEqual([]);
    appendFileSync(path, line(456));
    expect(settleBackground(store, ts(12))).toEqual(["C"]);
    expect(store.getSession("C")?.usage?.inputTokens).toBe(456);
  });
  test("status samples feed usage only: no events rows, no state changes, usageChanged set", () => {
    const store = freshStore();
    const spool = tmp("sbspool-");
    mkdirSync(spool, { recursive: true });
    const start = rec(fixture("SessionStart"), ts(10), { pid: 100 });
    const sessionId = (start.payload as { session_id: string }).session_id;
    const baseline = sample(sessionId, 0, "2026-11-28T10:00:30.000Z"); // process starts: baseline, books nothing
    appendFileSync(join(spool, "2026-11-28.jsonl"), `${JSON.stringify(start)}\n${JSON.stringify(baseline)}\n${JSON.stringify(sample(sessionId, 0.2, ts(10, 1)))}\n`);
    const result = ingestOnce(store, spool, { gitBranch: () => undefined });
    expect(result).toMatchObject({ lines: 3, applied: 3, usageChanged: true, changed: [sessionId] });
    expect(store.eventsFor(sessionId, 10).map((e) => e.event)).toEqual(["SessionStart"]);
    expect(store.getSession(sessionId)).toMatchObject({ status: "idle", usage: { costUsd: 0.2 } });
    expect(ingestOnce(store, spool, { gitBranch: () => undefined }).usageChanged).toBe(false);
  });
});

describe("usageSummary", () => {
  test("today's total and zero-filled recent days, oldest first; expired quota windows dropped", () => {
    const store = freshStore();
    applyStatusRecord(store, sample("A", 0, "2026-11-26T09:00:00.000Z"), UTC); // process starts: baseline, books nothing
    applyStatusRecord(store, sample("A", 2.0, "2026-11-26T10:00:00.000Z"), UTC);
    applyStatusRecord(store, sample("A", 2.5, "2026-11-28T10:00:00.000Z", 100, { rate_limits: { five_hour: { used_percentage: 30, resets_at: 1 }, seven_day: { used_percentage: 10, resets_at: 4102444800 } } }), UTC);
    const summary = usageSummary(store, 3, Date.parse("2026-11-28T12:00:00.000Z"), UTC);
    expect(summary.today).toBe("2026-11-28");
    expect(summary.todayUsd).toBeCloseTo(0.5, 10);
    expect(summary.days).toEqual([
      { day: "2026-11-26", costUsd: 2.0 },
      { day: "2026-11-27", costUsd: 0 },
      { day: "2026-11-28", costUsd: expect.closeTo(0.5, 10) },
    ]);
    expect(summary.rateLimits.map((w) => w.window)).toEqual(["seven_day"]);
  });
});

describe("GET /api/usage", () => {
  let server: AppServer;
  afterEach(() => server?.stop(true));

  test("needs the token, clamps days to 1..90, and is 501 without usage support", async () => {
    const store = freshStore();
    const asked: number[] = [];
    server = createServer({ store, token: "t".repeat(64), port: 0, version: "x", usage: (days) => (asked.push(days), usageSummary(store, days, Date.now())) });
    const base = `http://127.0.0.1:${server.port}`;
    const auth = { Authorization: `Bearer ${"t".repeat(64)}` };
    expect((await fetch(`${base}/api/usage`)).status).toBe(401);
    const res = await fetch(`${base}/api/usage?days=0`, { headers: auth });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { days: unknown[] }).days).toHaveLength(1);
    await fetch(`${base}/api/usage?days=500`, { headers: auth });
    expect(asked).toEqual([1, 90]);
    server.stop(true);
    server = createServer({ store, token: "t".repeat(64), port: 0, version: "x" });
    expect((await fetch(`http://127.0.0.1:${server.port}/api/usage`, { headers: auth })).status).toBe(501);
  });
});
