import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createStore, migrate, openDb } from "../../src/server/db";
import { createServer, type AppServer, type HttpDeps } from "../../src/server/http";
import { session, tmp } from "../helpers";

const TOKEN = "b".repeat(64);
let server: AppServer;

function start(extra: Partial<HttpDeps> = {}) {
  const db = openDb(join(tmp(), "switchboard.db"));
  migrate(db);
  const store = createStore(db);
  store.putSession(session({ sessionId: "s1" }));
  const uiDir = tmp("sbui-");
  mkdirSync(uiDir, { recursive: true });
  writeFileSync(join(uiDir, "index.html"), "<!doctype html><title>sb</title>");
  server = createServer({ store, token: TOKEN, port: 0, version: "t", uiDir, metrics: (days) => ({ days }), ...extra });
  return `http://127.0.0.1:${server.port}`;
}

afterEach(() => server?.stop(true));

describe("dashboard routes", () => {
  test("/ is public, but the Host check still applies", async () => {
    const base = start();
    expect((await fetch(`${base}/`)).status).toBe(200);
    expect((await fetch(`${base}/`, { headers: { Host: "evil.example" } })).status).toBe(403);
    expect((await fetch(`${base}/missing.js`)).status).toBe(404);
  });

  test("a failed build serves a 503 explanation while the API keeps working", async () => {
    const base = start({ uiDir: undefined, uiError: "boom" });
    const res = await fetch(`${base}/`);
    expect(res.status).toBe(503);
    expect(await res.text()).toContain("boom");
    expect((await fetch(`${base}/api/health`)).status).toBe(200);
  });
});

describe("login", () => {
  test("login takes only a one-time ticket: not the token, not a cookie, not from a foreign origin", async () => {
    const base = start();
    const post = (init: RequestInit) => fetch(`${base}/api/login`, { method: "POST", ...init });
    expect((await post({ headers: { Origin: base } })).status).toBe(400);
    expect((await post({ headers: { Origin: base, Authorization: `Bearer ${TOKEN}` }, body: "{}" })).status).toBe(401);
    expect((await post({ headers: { Origin: base, Cookie: `token=${TOKEN}` }, body: JSON.stringify({ ticket: TOKEN }) })).status).toBe(401);
    expect((await post({ headers: { Origin: "http://evil.example" }, body: JSON.stringify({ ticket: TOKEN }) })).status).toBe(403);
  });
});

describe("metrics", () => {
  test("requires the token and clamps days to 1..90", async () => {
    const base = start();
    expect((await fetch(`${base}/api/metrics`)).status).toBe(401);
    const res = await fetch(`${base}/api/metrics?days=999`, { headers: { Authorization: `Bearer ${TOKEN}` } });
    expect(await res.json()).toEqual({ days: 90 });
  });
});
