import { describe, expect, spyOn, test } from "bun:test";
import { join } from "node:path";
import { createStore, migrate, openDb } from "../../src/server/db";
import { checkSession, pruneCounters, realProbe, sweep, type ProcessProbe } from "../../src/server/liveness";
import { at, session, tmp } from "../helpers";

const probe = (alive: boolean, startTime?: string): ProcessProbe => ({ alive: () => alive, startTime: () => startTime });
const NOW = at(59);

describe("checkSession", () => {
  test("a dead pid ends the session as process_exited", () => {
    expect(checkSession(session({ pid: 5 }), probe(false), NOW)).toMatchObject({ status: "ended", endReason: "process_exited", endedAt: NOW });
  });

  test("a changed process start time ends the session as pid_reused", () => {
    expect(checkSession(session({ pid: 5, pidStartedAt: "1000" }), probe(true, "2000"), NOW)).toMatchObject({ status: "ended", endReason: "pid_reused" });
  });

  test("a session that ends without SessionEnd stops its running subagents", () => {
    const running = session({ pid: 5, subagents: [{ id: "a", status: "running", startedAt: at(1) }, { id: "b", status: "done", startedAt: at(1), endedAt: at(2) }] });
    expect(checkSession(running, probe(false), NOW)?.subagents?.map((a) => a.status)).toEqual(["stopped", "done"]);
  });

  test("ending a session clears its background tasks", () => {
    const running = session({ pid: 5, backgroundTasks: [{ id: "job", tool: "Bash", label: "job", startedAt: at(1) }] });
    expect(checkSession(running, probe(false), NOW)?.backgroundTasks).toBeUndefined();
  });

  test("first sighting records the start time and stays live", () => {
    expect(checkSession(session({ pid: 5 }), probe(true, "1000"), NOW)).toMatchObject({ status: "idle", pidStartedAt: "1000" });
  });

  test("an unchanged live process yields no change", () => {
    expect(checkSession(session({ pid: 5, pidStartedAt: "1000" }), probe(true, "1000"), NOW)).toBeUndefined();
  });

  test("sessions without a pid end as stale only after 24 h of silence", () => {
    expect(checkSession(session({ updatedAt: at(0) }), probe(true), NOW)).toBeUndefined();
    const dayLater = new Date(Date.parse(at(0)) + 25 * 3600 * 1000).toISOString();
    expect(checkSession(session({ updatedAt: at(0) }), probe(true), dayLater)).toMatchObject({ status: "ended", endReason: "stale" });
  });
});

describe("sweep", () => {
  test("persists changes and returns only the changed session ids", () => {
    const db = openDb(join(tmp(), "switchboard.db"));
    migrate(db);
    const store = createStore(db);
    store.putSession(session({ sessionId: "dead", pid: 1 }));
    store.putSession(session({ sessionId: "alive", pid: 2, pidStartedAt: "1000" }));
    const p: ProcessProbe = { alive: (pid) => pid === 2, startTime: () => "1000" };
    expect(sweep(store, p, NOW)).toEqual(["dead"]);
    expect(store.getSession("dead")?.status).toBe("ended");
    expect(store.getSession("alive")?.status).toBe("idle");
  });
});

describe("pruneCounters", () => {
  test("a dead pid's counter is kept until ingest has applied a sample written after it was seen dead", () => {
    const db = openDb(join(tmp(), "switchboard.db"));
    migrate(db);
    const store = createStore(db);
    const deadSince = new Map<number, string>();
    const p: ProcessProbe = { alive: (pid) => pid === 5, startTime: () => undefined };
    store.putCounter(6, { sessionId: "dead", lastCost: 1, lastTs: at(0) });
    store.putCounter(5, { sessionId: "live", lastCost: 2, lastTs: at(1) });
    pruneCounters(store, p, deadSince, NOW);
    expect(store.getCounter(6)).toBeDefined();
    expect(deadSince.get(6)).toBe(NOW);
    store.putCounter(5, { sessionId: "live", lastCost: 3, lastTs: at(70) });
    pruneCounters(store, p, deadSince, at(75));
    expect(store.getCounter(6)).toBeUndefined();
    expect(store.getCounter(5)).toBeDefined();
    expect(deadSince.has(6)).toBe(false);
  });

  test("a stalled ingest never drops a counter", () => {
    const db = openDb(join(tmp(), "switchboard.db"));
    migrate(db);
    const store = createStore(db);
    const deadSince = new Map<number, string>();
    store.putCounter(6, { sessionId: "dead", lastCost: 1, lastTs: at(0) });
    pruneCounters(store, probe(false), deadSince, NOW);
    const later = new Date(Date.parse(NOW) + 60 * 60 * 1000).toISOString();
    pruneCounters(store, probe(false), deadSince, later);
    pruneCounters(store, probe(false), deadSince, later);
    expect(store.getCounter(6)).toBeDefined();
  });

  test("a pid that is alive again forgets its dead sighting", () => {
    const db = openDb(join(tmp(), "switchboard.db"));
    migrate(db);
    const store = createStore(db);
    const deadSince = new Map<number, string>();
    store.putCounter(6, { sessionId: "dead", lastCost: 1, lastTs: at(0) });
    pruneCounters(store, probe(false), deadSince, NOW);
    expect(deadSince.get(6)).toBe(NOW);
    pruneCounters(store, probe(true), deadSince, at(70));
    expect(deadSince.has(6)).toBe(false);
    expect(store.getCounter(6)).toBeDefined();
  });

  test("legacy pid-1 counters are dropped even though pid 1 looks alive", () => {
    const db = openDb(join(tmp(), "switchboard.db"));
    migrate(db);
    const store = createStore(db);
    const deadSince = new Map<number, string>([[1, NOW]]);
    store.putCounter(1, { sessionId: "legacy", lastCost: 1, lastTs: at(0) });
    pruneCounters(store, probe(true), deadSince, NOW);
    expect(store.getCounter(1)).toBeUndefined();
    expect(deadSince.has(1)).toBe(false);
  });

  test("future-dated rows never count as ingest progress", () => {
    const db = openDb(join(tmp(), "switchboard.db"));
    migrate(db);
    const store = createStore(db);
    const deadSince = new Map<number, string>();
    const p: ProcessProbe = { alive: (pid) => pid === 9, startTime: () => undefined };
    store.putCounter(6, { sessionId: "dead", lastCost: 1, lastTs: at(0) });
    store.putCounter(9, { sessionId: "future", lastCost: 2, lastTs: "2099-01-01T00:00:00.000Z" });
    pruneCounters(store, p, deadSince, NOW);
    pruneCounters(store, p, deadSince, at(80));
    expect(store.getCounter(6)).toBeDefined();
    expect(store.getCounter(9)).toBeDefined();
  });

  test("an empty counter table and deleting an unknown pid are no-ops", () => {
    const db = openDb(join(tmp(), "switchboard.db"));
    migrate(db);
    const store = createStore(db);
    expect(() => pruneCounters(store, probe(false), new Map(), NOW)).not.toThrow();
    expect(() => store.deleteCounter(999)).not.toThrow();
  });
});

describe("realProbe", () => {
  test("own pid alive, pid 1 alive (EPERM), absurd pid dead", () => {
    expect(realProbe.alive(process.pid)).toBe(true);
    expect(realProbe.alive(1)).toBe(true);
    expect(realProbe.alive(9_999_999)).toBe(false);
  });

  test("bounds the process start time lookup", () => {
    const spy = spyOn(Bun, "spawnSync");
    try {
      realProbe.startTime(process.pid);
      expect(spy.mock.calls[0]?.[1]).toMatchObject({ timeout: 2000 });
    } finally {
      spy.mockRestore();
    }
  });

  test("reports a start time for a running process", () => {
    expect(realProbe.startTime(process.pid)).toBeString();
    expect(realProbe.startTime(9_999_999)).toBeUndefined();
  });
});
