import { afterEach, expect, test } from "bun:test";
import { join } from "node:path";
import { createStore, migrate, openDb } from "../../src/server/db";
import { createServer, type AppServer, type HttpDeps } from "../../src/server/http";
import { tmp } from "../helpers";

const token = "b".repeat(64);
let server: AppServer;
afterEach(() => server?.stop(true));
function start(update?: HttpDeps["update"]) {
  const db = openDb(join(tmp(), "db"));
  migrate(db);
  server = createServer({ store: createStore(db), token, port: 0, version: "test", update });
  const base = `http://127.0.0.1:${server.port}`;
  const request = (path: string, init: RequestInit = {}) => fetch(base + path, { ...init, headers: { Authorization: `Bearer ${token}`, Origin: base, ...init.headers } });
  return { base, request };
}

test("update requires authentication and returns 501 without a provider", async () => {
  const { base, request } = start();
  expect((await fetch(base + "/api/update")).status).toBe(401);
  expect((await request("/api/update")).status).toBe(501);
  expect((await request("/api/update", { method: "POST" })).status).toBe(501);
});

test("update refresh is throttled, and start reports conflicts", async () => {
  let now = 0, checks = 0;
  const { request, base } = start({
    info: () => ({ status: "unknown" }),
    check: async () => ({ status: "current", checks: ++checks }),
    start: () => ({ ok: false, error: "busy" }),
    now: () => now,
  });
  expect(await (await request("/api/update")).json()).toEqual({ status: "unknown" });
  expect((await (await request("/api/update?refresh=1")).json()).checks).toBe(1);
  await request("/api/update?refresh=1");
  expect(checks).toBe(1);
  now = 30_000;
  await request("/api/update?refresh=1");
  expect(checks).toBe(2);
  expect((await request("/api/update", { method: "POST" })).status).toBe(409);
  expect((await fetch(base + "/api/update", { method: "POST", headers: { Authorization: `Bearer ${token}`, Origin: "http://evil.example" } })).status).toBe(403);
});

test("update start returns the run", async () => {
  const run = { state: "running", from: "abc", startedAt: 1 };
  const { request } = start({ info: () => ({}), check: async () => ({}), start: () => ({ ok: true, run }) });
  const response = await request("/api/update", { method: "POST" });
  expect(response.status).toBe(202);
  expect(await response.json()).toEqual({ run });
});

test("server update adapter launches fixed detached command and reserves the run", async () => {
  const { createUpdateHttp } = await import("../../src/server/main");
  const { EventEmitter } = await import("node:events");
  const child = Object.assign(new EventEmitter(), { unref: () => { unrefed = true; } });
  let unrefed = false;
  let args: unknown[] = [];
  let current: import("../../src/core/update").UpdateInfo = { enabled: true, current: { version: "1", commit: "abc" }, status: "available", checkedAt: 1, behind: 1, ahead: 0, changes: [] };
  let checks = 0;
  const update = createUpdateHttp({ info: () => current, check: async () => { checks++; return current; } }, () => false, "/data/home", { SWITCHBOARD_HOME: "/data/home" }, {
    now: () => 100,
    spawn: ((...input: unknown[]) => { args = input; return child; }) as typeof import("node:child_process").spawn,
  });
  const { request } = start(update);
  expect(await (await request("/api/update")).json()).toMatchObject({ enabled: false, status: "unknown" });
  expect(checks).toBe(0);
  expect(await (await request("/api/update?refresh=1")).json()).toMatchObject({ enabled: false, status: "available" });
  expect(checks).toBe(1);
  expect((await request("/api/update", { method: "POST" })).status).toBe(202);
  expect(args[0]).toBe(process.execPath);
  expect(args[1]).toEqual(["--no-env-file", "--config=/dev/null", join(import.meta.dir, "../../src/cli/sb.ts"), "update"]);
  expect(args[2]).toMatchObject({ cwd: "/data/home", detached: true, stdio: "ignore", env: { SWITCHBOARD_HOME: "/data/home" } });
  expect(unrefed).toBe(true);
  expect((await request("/api/update", { method: "POST" })).status).toBe(409);
  current = { ...current, run: { state: "done", from: "abc", startedAt: 101, finishedAt: 102 } };
  expect(await (await request("/api/update")).json()).toMatchObject({ run: { state: "done" } });
  child.emit("exit", 0);
  current = { ...current, blocker: "dirty" };
  expect((await request("/api/update", { method: "POST" })).status).toBe(409);
  current = { ...current, blocker: undefined, run: { state: "running", from: "abc", startedAt: 103 } };
  expect((await request("/api/update", { method: "POST" })).status).toBe(409);
});

test("foreground server reports a blocker and does not start an update", async () => {
  const { createUpdateHttp } = await import("../../src/server/main");
  const info: import("../../src/core/update").UpdateInfo = { enabled: true, current: { version: "1", commit: "abc" }, status: "available", checkedAt: 1, behind: 1, ahead: 0, changes: [] };
  let spawned = false;
  const update = createUpdateHttp({ info: () => info, check: async () => info }, () => true, "/tmp", {}, {
    managed: () => false,
    spawn: (() => { spawned = true; throw new Error("unexpected"); }) as typeof import("node:child_process").spawn,
  });
  const { request } = start(update);
  expect(await (await request("/api/update")).json()).toMatchObject({ blocker: expect.stringContaining("foreground") });
  const response = await request("/api/update", { method: "POST" });
  expect(response.status).toBe(409);
  expect(await response.json()).toMatchObject({ error: expect.stringContaining("foreground") });
  expect(spawned).toBe(false);
});
