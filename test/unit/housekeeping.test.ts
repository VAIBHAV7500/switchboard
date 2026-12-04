import { describe, expect, test } from "bun:test";
import { appendFileSync, existsSync, mkdirSync, readFileSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { appPaths } from "../../src/core/paths";
import { ingestAndPublish, RETENTION_MS, runHousekeeping } from "../../src/server/main";
import { join } from "node:path";
import { createStore, migrate, openDb, type Store } from "../../src/server/db";
import { pruneSpool, rotateLog, SPOOL_KEEP_MS } from "../../src/server/housekeeping";
import { ingestOnce } from "../../src/server/ingest";
import { tmp } from "../helpers";

const NOW = Date.parse("2026-12-20T12:00:00.000Z");

function freshStore(): Store {
  const db = openDb(join(tmp(), "switchboard.db"));
  migrate(db);
  return createStore(db);
}

function spool(files: Record<string, string>): string {
  const dir = join(tmp("sbhk-"), "spool");
  mkdirSync(dir, { recursive: true });
  for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
  return dir;
}

const line = (ts: string) => `${JSON.stringify({ v: 1, ts, payload: { session_id: "s1", hook_event_name: "Stop", cwd: "/w" } })}\n`;

describe("pruneSpool", () => {
  test("removes only files more than a week past their day AND fully ingested; their offsets go too", () => {
    const dir = spool({
      "2026-12-01.jsonl": line("2026-12-01T10:00:00.000Z"), // old, will be ingested
      "2026-12-02.jsonl": line("2026-12-02T10:00:00.000Z"), // old, partly ingested below
      "2026-12-19.jsonl": line("2026-12-19T10:00:00.000Z"), // recent
      "notes.txt": "x",
    });
    const store = freshStore();
    ingestOnce(store, dir, { gitBranch: () => undefined });
    writeFileSync(join(dir, "2026-12-02.jsonl"), line("2026-12-02T11:00:00.000Z"), { flag: "a" }); // not read yet
    expect(pruneSpool(dir, store, NOW)).toEqual(["2026-12-01.jsonl"]);
    expect(existsSync(join(dir, "2026-12-01.jsonl"))).toBe(false);
    expect(store.getOffset("2026-12-01.jsonl")).toBe(0);
    expect([existsSync(join(dir, "2026-12-02.jsonl")), existsSync(join(dir, "2026-12-19.jsonl")), existsSync(join(dir, "notes.txt"))]).toEqual([true, true, true]);
  });

  test("removes abandoned partial tails but preserves recent tails and unread complete lines", () => {
    const dir = spool({
      "2026-12-01.jsonl": line("2026-12-01T10:00:00.000Z"),
      "2026-12-02.jsonl": line("2026-12-02T10:00:00.000Z"),
      "2026-12-03.jsonl": line("2026-12-03T10:00:00.000Z"),
    });
    const store = freshStore();
    ingestOnce(store, dir, { gitBranch: () => undefined });
    appendFileSync(join(dir, "2026-12-01.jsonl"), '{"partial":');
    appendFileSync(join(dir, "2026-12-02.jsonl"), '{"partial":');
    appendFileSync(join(dir, "2026-12-03.jsonl"), line("2026-12-03T11:00:00.000Z"));
    const old = new Date(NOW - SPOOL_KEEP_MS - 1);
    for (const name of ["2026-12-01.jsonl", "2026-12-03.jsonl"]) utimesSync(join(dir, name), old, old);
    const recent = new Date(NOW);
    utimesSync(join(dir, "2026-12-02.jsonl"), recent, recent);
    expect(pruneSpool(dir, store, NOW)).toEqual(["2026-12-01.jsonl"]);
    expect(existsSync(join(dir, "2026-12-02.jsonl"))).toBe(true);
    expect(existsSync(join(dir, "2026-12-03.jsonl"))).toBe(true);
  });

  test("continues pruning when an individual file cannot be inspected", () => {
    const dir = spool({ "2026-12-02.jsonl": line("2026-12-02T10:00:00.000Z") });
    const store = freshStore();
    ingestOnce(store, dir, { gitBranch: () => undefined });
    symlinkSync(join(dir, "missing"), join(dir, "2026-12-01.jsonl"));
    expect(pruneSpool(dir, store, NOW)).toEqual(["2026-12-02.jsonl"]);
  });

  test("a file is kept until its day ended more than the keep period ago, and never if never read", () => {
    const dir = spool({ "2026-12-12.jsonl": line("2026-12-12T10:00:00.000Z"), "2026-12-01.jsonl": line("2026-12-01T10:00:00.000Z") });
    const store = freshStore();
    expect(pruneSpool(dir, store, NOW)).toEqual([]); // nothing ingested yet: the server may have been down
    ingestOnce(store, dir, { gitBranch: () => undefined });
    const dayEnd = Date.parse("2026-12-13T00:00:00.000Z");
    expect(pruneSpool(dir, store, dayEnd + SPOOL_KEEP_MS)).toEqual(["2026-12-01.jsonl"]);
    expect(pruneSpool(dir, store, dayEnd + SPOOL_KEEP_MS + 1)).toEqual(["2026-12-12.jsonl"]);
    expect(pruneSpool(join(dir, "missing"), store, NOW)).toEqual([]);
  });
});

describe("rotateLog", () => {
  test("rotates only past the limit, replacing an older .1; a missing log is fine", () => {
    const dir = tmp("sbhk-log-");
    const log = join(dir, "server.log");
    expect(rotateLog(log, 10)).toBe(false);
    writeFileSync(log, "small");
    expect(rotateLog(log, 10)).toBe(false);
    writeFileSync(`${log}.1`, "older");
    writeFileSync(log, "x".repeat(11));
    expect(rotateLog(log, 10)).toBe(true);
    expect(readFileSync(log, "utf8")).toBe("");
    expect(readFileSync(`${log}.1`, "utf8")).toBe("x".repeat(11));
  });
});


describe("periodic housekeeping", () => {
  test("each run prunes expired events and stale decision files", () => {
    const paths = appPaths({ SWITCHBOARD_HOME: tmp("sb-periodic-") });
    mkdirSync(paths.approvalsDir, { recursive: true });
    const store = freshStore();
    const guard = (_label: string, fn: () => void) => fn();
    runHousekeeping(store, paths, NOW, guard, () => {});
    store.insertEvent("s", new Date(NOW - RETENTION_MS - 1).toISOString(), "old", {});
    store.insertEvent("s", new Date(NOW - RETENTION_MS + 1000).toISOString(), "recent", {});
    const decision = join(paths.approvalsDir, "0123456789abcdef.json");
    writeFileSync(decision, "{}");
    const old = new Date(NOW - 2 * 60 * 60 * 1000);
    utimesSync(decision, old, old);
    runHousekeeping(store, paths, NOW, guard, () => {});
    expect(store.eventsFor("s", 10).map((e) => e.event)).toEqual(["recent"]);
    expect(existsSync(decision)).toBe(false);
  });

  test("a statusline-only tick stays silent while a hook tick logs", () => {
    const dir = spool({});
    const file = join(dir, "events.jsonl");
    const store = freshStore();
    const logs: string[] = [];
    const published: string[][] = [];
    const run = () => ingestAndPublish(store, dir, { gitBranch: () => undefined }, (ids) => published.push(ids), (message) => logs.push(message));
    writeFileSync(file, JSON.stringify({ v: 1, ts: "2026-12-20T12:00:00.000Z", pid: 7, payload: { session_id: "s", hook_event_name: "SessionStart" } }) + "\n");
    run();
    expect(logs).toHaveLength(1);
    logs.length = 0;
    appendFileSync(file, JSON.stringify({ v: 1, ts: "2026-12-20T12:00:01.000Z", pid: 7, kind: "status", payload: { session_id: "s", cost: { total_cost_usd: 1 } } }) + "\n");
    run();
    expect(logs).toEqual([]);
    expect(published).toHaveLength(2);
    appendFileSync(file, JSON.stringify({ v: 1, ts: "2026-12-20T12:00:02.000Z", pid: 7, payload: { session_id: "s", hook_event_name: "Stop" } }) + "\n");
    run();
    expect(logs).toHaveLength(1);
    expect(logs[0]).toContain("sb: ingested");
  });
});
