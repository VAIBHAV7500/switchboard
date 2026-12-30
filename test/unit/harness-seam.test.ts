import { expect, test } from "bun:test";
import { join } from "node:path";
import { descriptorFor, isValidHarnessId, nativeId, shortId } from "../../src/core/harnesses";
import { readSettings, updateSettings } from "../../src/core/config";
import { adapterFor, HARNESSES, isRegisteredHarness, registeredHarnessIds, resolveBin } from "../../src/harness/registry";
import { parseNewArgs } from "../../src/cli/new";
import { resumeArgs, resumeName } from "../../src/server/launcher";
import { createStore, migrate, openDb } from "../../src/server/db";
import { createServer } from "../../src/server/http";
import { session, tmp } from "../helpers";

test("harness ids, tombstones and native ids", () => {
  for (const value of ["acme", "a1", "a".repeat(32)]) expect(isValidHarnessId(value)).toBe(true);
  for (const value of ["a", "Acme", "1abc", "a".repeat(33), null, 42]) expect(isValidHarnessId(value)).toBe(false);
  const descriptor = descriptorFor("acme");
  expect(descriptor).toMatchObject({ id: "acme", label: "acme (unregistered)", shortLabel: "acme", models: [], efforts: [] });
  expect(Object.values(descriptor.caps).every((cap) => !cap)).toBe(true);
  const adapter = adapterFor("acme");
  expect(adapter.descriptor).toEqual(descriptor);
  expect(adapter.normalize({ v: 1, ts: "", payload: {} } as never)).toEqual([]);
  expect(resolveBin(adapter, {})).toBeUndefined();
  expect(isRegisteredHarness("acme")).toBe(false);
  expect(registeredHarnessIds()).toContain("claude");
  const uuid = "0f8e2c4a-1b2c-4d5e";
  expect(nativeId(uuid, "claude")).toBe(uuid);
  expect(shortId(uuid, "claude")).toBe("0f8e2c4a");
  expect(nativeId("acme:123", "acme")).toBe("123");
  expect(shortId("acme:123", "acme")).toBe("123");
  expect(nativeId("other:123", "acme")).toBe("other:123");
  expect(resumeName("codex-custom:abcdef1234", "codex-custom")).toBe("resume-abcdef12");
  expect(resumeName("codex-custom:fedcba1234", "codex-custom")).toBe("resume-fedcba12");
  expect(() => resumeArgs("acme:123", "acme")).toThrow("acme (unregistered) sessions cannot be launched from Switchboard");
  expect(parseNewArgs(["--harness", "acme"])).toEqual({ error: "unknown or missing harness" });
});

test("valid unregistered defaults persist", () => {
  const path = join(tmp(), "config.json");
  expect(updateSettings(path, { defaultHarness: "acme" }, {})).toMatchObject({ defaultHarness: "acme" });
  expect(readSettings(path, {}).defaultHarness).toBe("acme");
});

test("unregistered sessions reject input and resume; launch falls back from unknown default", async () => {
  const db = openDb(join(tmp(), "test.db"));
  migrate(db);
  const store = createStore(db);
  store.putSession(session({ sessionId: "acme:123", harness: "acme", status: "ended" }));
  store.putRateLimit({ harness: "acme", window: "five_hour", usedPct: 5, sampleTs: "2026-01-01T00:00:00Z" });
  expect(store.rateLimits()[0]).toMatchObject({ harness: "acme", window: "five_hour" });
  let launched: string | undefined;
  const token = "a".repeat(64);
  const server = createServer({ store, token, port: 0, version: "test", settings: { read: () => ({ defaultHarness: "acme" }), update: () => ({}) }, launch: (req) => { launched = req.harness; return { session: "sb-test", pane: "%1", socket: "/tmp/tmux", pid: 1, dir: req.dir }; } });
  const base = `http://127.0.0.1:${server.port}`;
  const post = (path: string, body = "{}") => fetch(base + path, { method: "POST", headers: { Authorization: `Bearer ${token}`, Origin: base, "Content-Type": "application/json" }, body });
  try {
    for (const action of ["input", "attachments"]) {
      const res = await post(`/api/sessions/acme%3A123/${action}`);
      expect(res.status).toBe(409);
      expect(await res.json()).toEqual({ error: "acme (unregistered) sessions do not accept input from Switchboard" });
    }
    const resume = await post("/api/sessions/acme%3A123/resume");
    expect(resume.status).toBe(400);
    expect(await resume.json()).toEqual({ error: "acme (unregistered) sessions cannot be launched from Switchboard" });
    expect((await post("/api/sessions", JSON.stringify({ dir: "/tmp", harness: "acme" }))).status).toBe(400);
    expect((await post("/api/sessions", JSON.stringify({ dir: "/tmp" }))).status).toBe(201);
    expect(launched).toBe("claude");
  } finally { server.stop(true); db.close(); }
});


test("registered launch-less adapters reject creation and resume", async () => {
  const original = HARNESSES.opencode!;
  HARNESSES.opencode = { ...original, launch: undefined };
  const db = openDb(join(tmp(), "test.db"));
  migrate(db);
  const store = createStore(db);
  store.putSession(session({ sessionId: "ses_test", harness: "opencode", status: "ended" }));
  const token = "b".repeat(64);
  const server = createServer({ store, token, port: 0, version: "test" });
  const base = `http://127.0.0.1:${server.port}`;
  const post = (path: string, body = "{}") => fetch(base + path, { method: "POST", headers: { Authorization: `Bearer ${token}`, Origin: base, "Content-Type": "application/json" }, body });
  try {
    for (const res of [await post("/api/sessions", JSON.stringify({ dir: "/tmp", harness: "opencode" })), await post("/api/sessions/ses_test/resume")]) {
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: "OpenCode sessions cannot be launched from Switchboard" });
    }
  } finally { HARNESSES.opencode = original; server.stop(true); db.close(); }
});
