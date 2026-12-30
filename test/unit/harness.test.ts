import { describe, expect, test } from "bun:test";
import { appendFileSync, chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { EFFORT_LEVELS, MODEL_ALIASES } from "../../src/core/model";
import { descriptorFor, HARNESS_DESCRIPTORS, harnessOf, isHarnessId } from "../../src/core/harnesses";
import { claudeAdapter } from "../../src/harness/claude";
import { adapterFor, adapterForRecord, resolveBin } from "../../src/harness/registry";
import { resumeArgs } from "../../src/server/launcher";
import { createStore, migrate, openDb } from "../../src/server/db";
import { ingestOnce } from "../../src/server/ingest";
import { at, tmp } from "../helpers";

const line = (id: string, harness?: unknown) => JSON.stringify({
  v: 1, ts: at(1), ...(harness === undefined ? {} : { harness }),
  payload: { session_id: id, hook_event_name: "SessionStart", cwd: "/work/repo" },
}) + "\n";

describe("harness ingestion", () => {
  test("accepts legacy, explicit Claude, and unregistered harness records, and advances offsets", () => {
    const home = tmp();
    const spool = join(home, "spool");
    mkdirSync(spool);
    const db = openDb(join(home, "switchboard.db"));
    migrate(db);
    const store = createStore(db);
    const file = join(spool, "2026-11-27.jsonl");
    const records = line("legacy") + line("explicit", "claude") + line("unknown", "future");
    writeFileSync(file, records);
    const enrich = { gitBranch: () => undefined };
    expect(ingestOnce(store, spool, enrich)).toMatchObject({ lines: 3, applied: 3, skipped: 0 });
    expect(store.getSession("legacy")).toBeDefined();
    expect(Object.hasOwn(store.getSession("legacy")!, "harness")).toBe(false);
    expect(store.getSession("explicit")?.harness).toBe("claude");
    expect(store.getSession("future:unknown")).toBeDefined();
    expect(store.getOffset("2026-11-27.jsonl")).toBe(Buffer.byteLength(records));
    expect(ingestOnce(store, spool, enrich).lines).toBe(0);
    appendFileSync(file, line("later", "claude"));
    expect(ingestOnce(store, spool, enrich)).toMatchObject({ lines: 1, applied: 1 });
    expect(store.getSession("later")).toBeDefined();
  });
});


describe("Claude harness facade", () => {
  test("defaults legacy sessions and validates harness ids", () => {
    expect(harnessOf(undefined)).toBe("claude");
    expect(harnessOf({})).toBe("claude");
    expect(harnessOf({ harness: "claude" })).toBe("claude");
    expect(isHarnessId("claude")).toBe(true);
    expect(isHarnessId("codex")).toBe(true);
    expect(isHarnessId("opencode")).toBe(true);
    for (const value of ["unknown", "", null, 1, {}, undefined]) expect(isHarnessId(value)).toBe(false);
    expect(descriptorFor({ harness: "claude" })).toEqual(HARNESS_DESCRIPTORS.claude);
    expect(claudeAdapter.descriptor).toEqual(descriptorFor({ harness: "claude" }));
    expect(claudeAdapter.descriptor.models).toEqual(MODEL_ALIASES);
    expect(claudeAdapter.descriptor.efforts).toEqual(EFFORT_LEVELS);
    expect(claudeAdapter.descriptor.label).toBe("Claude Code");
    expect(Object.values(claudeAdapter.descriptor.caps).every(Boolean)).toBe(true);
    expect(adapterFor("claude")).toBe(claudeAdapter);
  });

  test("routes Claude records and preserves their contents during normalization", () => {
    const record = { v: 1 as const, ts: at(1), payload: { session_id: "s1", hook_event_name: "SessionStart" } };
    expect(adapterForRecord(record)).toBe(claudeAdapter);
    expect(adapterForRecord({ ...record, harness: "claude" })).toBe(claudeAdapter);
    expect(claudeAdapter.normalize(record)).toEqual([record]);
    expect(claudeAdapter.normalize(record)[0]).toBe(record);
    expect(adapterForRecord({ ...record, harness: "bogus" })).toBeDefined();
    for (const value of ["", null, 42]) {
      expect(adapterForRecord({ ...record, harness: value } as never)).toBeUndefined();
    }
  });

  test("resolves the override before PATH and returns undefined when missing", () => {
    const dir = tmp();
    const binary = join(dir, "claude");
    writeFileSync(binary, "#!/bin/sh\nexit 0\n");
    chmodSync(binary, 0o755);
    expect(resolveBin(claudeAdapter, { SWITCHBOARD_CLAUDE_BIN: "/custom/claude", PATH: dir })).toBe("/custom/claude");
    expect(resolveBin(claudeAdapter, { PATH: dir })).toBe(binary);
    expect(resolveBin(claudeAdapter, { PATH: "" })).toBeUndefined();
  });

  test("retains Claude resume validation", () => {
    const id = "0f8e2c4a-1b2c-4d5e-8f90-123456789abc";
    expect(resumeArgs(id, "claude")).toEqual(["--resume", id]);
    try {
      resumeArgs("--help", "claude");
      throw new Error("expected invalid session rejection");
    } catch (error) {
      expect(error).toMatchObject({ code: "invalid-session", message: "Not a Claude Code session id" });
    }
  });
});
