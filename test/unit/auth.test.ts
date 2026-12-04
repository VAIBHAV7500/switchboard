import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { issueLoginTicket } from "../../src/cli/open";
import { logoutCommand } from "../../src/cli/logout";
import { InvalidConfigError, loadOrCreateConfig } from "../../src/core/config";
import { authenticate, hashSecret, IDLE_MS, issueTicket, MAX_AGE_MS, newSession, redeemTicket, stillValid, TICKET_MS, TOUCH_MS } from "../../src/server/auth";
import { createStore, migrate, openDb, type Store } from "../../src/server/db";
import { createServer, revalidateSockets, setServerToken, type AppServer } from "../../src/server/http";
import { BunWebSocket, tmp } from "../helpers";

const TOKEN = "a".repeat(64);
const T0 = Date.parse("2026-11-28T10:00:00.000Z");
const DAY = 24 * 60 * 60 * 1000;

function freshStore(home = tmp("sbauth-")): Store {
  const db = openDb(join(home, "switchboard.db"));
  migrate(db);
  return createStore(db);
}

const req = (headers: Record<string, string> = {}, url = "http://127.0.0.1/api/sessions") => new Request(url, { headers });
const bearer = (value: string) => req({ Authorization: `Bearer ${value}` });

describe("sign-ins", () => {
  test("stored only as a hash; a Bearer sign-in authenticates and is told apart from the token", () => {
    const store = freshStore();
    const secret = newSession(store, T0);
    expect(secret).toMatch(/^[0-9a-f]{64}$/);
    expect(store.webSession(secret)).toBeUndefined();
    expect(authenticate(bearer(secret), { token: TOKEN, store, nowMs: T0 })).toEqual({ kind: "sign-in", id: hashSecret(secret) });
    expect(authenticate(bearer(TOKEN), { token: TOKEN, store, nowMs: T0 })).toEqual({ kind: "token", token: TOKEN });
  });

  test("expires after 7 idle days, and 30 days after sign-in even when used", () => {
    const store = freshStore();
    const deps = (nowMs: number) => ({ token: TOKEN, store, nowMs });
    expect(authenticate(bearer(newSession(store, T0)), deps(T0 + IDLE_MS))).toBeDefined();
    expect(authenticate(bearer(newSession(store, T0)), deps(T0 + IDLE_MS + 1000))).toBeUndefined();
    const busy = newSession(store, T0);
    for (let day = 1; day <= 29; day += 3) expect(authenticate(bearer(busy), deps(T0 + day * DAY))).toBeDefined();
    expect(authenticate(bearer(busy), deps(T0 + MAX_AGE_MS + 1000))).toBeUndefined();
  });

  test("use refreshes last_seen at most every 5 minutes", () => {
    const store = freshStore();
    const secret = newSession(store, T0);
    const seen = () => store.webSession(hashSecret(secret))?.lastSeen;
    authenticate(bearer(secret), { token: TOKEN, store, nowMs: T0 + 60_000 });
    expect(seen()).toBe(new Date(T0).toISOString());
    authenticate(bearer(secret), { token: TOKEN, store, nowMs: T0 + TOUCH_MS + 1 });
    expect(seen()).toBe(new Date(T0 + TOUCH_MS + 1).toISOString());
  });

  test("nothing ambient counts: cookies (old token or sign-in) and URL tokens are refused", () => {
    const store = freshStore();
    const secret = newSession(store, T0);
    for (const r of [req({ Cookie: `token=${TOKEN}` }), req({ Cookie: `session=${secret}` }), req({}, `http://127.0.0.1/api/stream?token=${TOKEN}`), bearer("nope"), bearer("b".repeat(64))]) {
      expect(authenticate(r, { token: TOKEN, store, nowMs: T0 })).toBeUndefined();
    }
  });

  test("browsers authenticate WebSockets with the sb.auth subprotocol (sign-ins only, not the token)", () => {
    const store = freshStore();
    const secret = newSession(store, T0);
    const ws = (protocols: string) => req({ "Sec-WebSocket-Protocol": protocols }, "http://127.0.0.1/api/stream");
    expect(authenticate(ws(`sb, sb.auth.${secret}`), { token: TOKEN, store, nowMs: T0 })).toEqual({ kind: "sign-in", id: hashSecret(secret) });
    expect(authenticate(ws(`sb, sb.auth.${TOKEN}`), { token: TOKEN, store, nowMs: T0 })).toBeUndefined();
    expect(authenticate(ws("sb"), { token: TOKEN, store, nowMs: T0 })).toBeUndefined();
  });

  test("still valid until revoked, expired, or (for the token) rotated", () => {
    const store = freshStore();
    const secret = newSession(store, T0);
    const c = authenticate(bearer(secret), { token: TOKEN, store, nowMs: T0 })!;
    const t = authenticate(bearer(TOKEN), { token: TOKEN, store, nowMs: T0 })!;
    expect([stillValid(c, { token: TOKEN, store, nowMs: T0 }), stillValid(t, { token: TOKEN, store, nowMs: T0 })]).toEqual([true, true]);
    expect(stillValid(t, { token: "c".repeat(64), store, nowMs: T0 })).toBe(false);
    expect(stillValid(c, { token: TOKEN, store, nowMs: T0 + IDLE_MS + 1 })).toBe(false);
    store.deleteWebSessions();
    expect(stillValid(c, { token: TOKEN, store, nowMs: T0 })).toBe(false);
  });

  test("pruning removes idle and too-old sign-ins only", () => {
    const store = freshStore();
    const fresh = newSession(store, T0);
    newSession(store, T0 - 10 * DAY);
    expect(store.pruneWebSessions(new Date(T0 - IDLE_MS).toISOString(), new Date(T0 - MAX_AGE_MS).toISOString())).toBe(1);
    expect(store.webSession(hashSecret(fresh))).toBeDefined();
  });
});

describe("one-time sign-in tickets", () => {
  test("usable once, within 60 s; malformed ones are refused", () => {
    const store = freshStore();
    const ticket = issueTicket(store, T0);
    expect(redeemTicket(store, ticket, T0 + 1000)).toBe(true);
    expect(redeemTicket(store, ticket, T0 + 1000)).toBe(false);
    const late = issueTicket(store, T0);
    expect(redeemTicket(store, late, T0 + TICKET_MS + 1)).toBe(false);
    for (const bad of [undefined, 5, "short", TOKEN.toUpperCase()]) expect(redeemTicket(store, bad, T0)).toBe(false);
    issueTicket(store, T0);
    expect(store.pruneLoginTickets(new Date(T0 + TICKET_MS + 1).toISOString())).toBe(1);
  });
});

describe("the live server", () => {
  let server: AppServer | undefined;
  afterEach(() => server?.stop(true));

  function start() {
    const home = tmp("sbauth-home-");
    const store = freshStore(home);
    writeFileSync(join(home, "config.json"), JSON.stringify({ port: 7430, token: TOKEN }));
    server = createServer({ store, token: TOKEN, port: 0, version: "x" });
    const base = `http://127.0.0.1:${server.port}`;
    const login = (body: unknown, origin = base) => fetch(`${base}/api/login`, { method: "POST", headers: { Origin: origin, "Content-Type": "application/json" }, body: JSON.stringify(body) });
    return { home, store, base, login };
  }

  test("sb open's ticket signs a browser in once; the sign-in works for the API", async () => {
    const t = start();
    const ticket = issueLoginTicket({ SWITCHBOARD_HOME: t.home })!;
    const res = await t.login({ ticket });
    expect(res.status).toBe(200);
    expect(res.headers.getSetCookie()).toEqual([]);
    const { token } = (await res.json()) as { token: string };
    expect(token).toMatch(/^[0-9a-f]{64}$/);
    expect(token).not.toBe(TOKEN);
    expect((await fetch(`${t.base}/api/sessions`, { headers: { Authorization: `Bearer ${token}` } })).status).toBe(200);
    expect((await t.login({ ticket })).status).toBe(401);
    expect((await t.login({ ticket: TOKEN })).status).toBe(401);
    expect((await t.login({ ticket: issueLoginTicket({ SWITCHBOARD_HOME: t.home }) }, "http://evil.example")).status).toBe(403);
  });

  test("a browser WebSocket signs in with the subprotocol and gets `sb` back", async () => {
    const t = start();
    const secret = newSession(t.store, Date.now());
    const protocol = await new Promise<string>((resolve) => {
      const ws = new BunWebSocket(`ws://127.0.0.1:${server?.port}/api/stream`, { headers: { Origin: t.base }, protocols: ["sb", `sb.auth.${secret}`] });
      ws.onopen = () => (resolve(ws.protocol), ws.close());
      ws.onerror = () => resolve("failed");
    });
    expect(protocol).toBe("sb");
  });

  test("sb logout closes open feeds, revokes sign-ins and rotates the token; the server adopts the new one", async () => {
    const t = start();
    const secret = newSession(t.store, Date.now());
    const closed = new Promise<number>((resolve) => {
      const ws = new BunWebSocket(`ws://127.0.0.1:${server?.port}/api/stream`, { headers: { Origin: t.base }, protocols: ["sb", `sb.auth.${secret}`] });
      ws.onclose = (e) => resolve(e.code);
    });
    await Bun.sleep(100);
    expect(logoutCommand({ SWITCHBOARD_HOME: t.home }).text).toBe("Signed out 1 dashboard sign-in and replaced the access token. Run `sb open` to sign in again.");
    const rotated = loadOrCreateConfig(join(t.home, "config.json"), {}).token;
    expect(rotated).not.toBe(TOKEN);
    setServerToken(server!, rotated);
    expect(revalidateSockets(server!, Date.now())).toBe(1);
    expect(await closed).toBe(1008);
    expect((await fetch(`${t.base}/api/sessions`, { headers: { Authorization: `Bearer ${secret}` } })).status).toBe(401);
    expect((await fetch(`${t.base}/api/sessions`, { headers: { Authorization: `Bearer ${TOKEN}` } })).status).toBe(401);
    expect((await fetch(`${t.base}/api/sessions`, { headers: { Authorization: `Bearer ${rotated}` } })).status).toBe(200);
  });

  test("logout without a database or config is harmless", () => {
    expect(logoutCommand({ SWITCHBOARD_HOME: tmp("sbauth-empty-") })).toEqual({ text: "Nothing to sign out.", code: 0 });
  });
});

test("logout reports corrupt config and leaves it intact", () => {
  const home = tmp("sbauth-corrupt-");
  const path = join(home, "config.json");
  for (const content of ["{broken", "[]"]) {
    writeFileSync(path, content);
    const result = logoutCommand({ SWITCHBOARD_HOME: home });
    expect(result.code).toBe(1);
    expect(result.text).toContain(path);
    expect(result.text).toContain("fix");
    expect(result.text.split("\n")).toHaveLength(1);
    expect(readFileSync(path, "utf8")).toBe(content);
  }
});

test("logout revokes sign-ins and tickets even when config is corrupt", () => {
  const home = tmp("sbauth-corrupt-revoke-");
  const store = freshStore(home);
  const signIn = newSession(store, Date.now());
  const ticket = issueTicket(store, Date.now());
  writeFileSync(join(home, "config.json"), "{");
  const result = logoutCommand({ SWITCHBOARD_HOME: home });
  expect(result.code).toBe(1);
  expect(result.text).toContain("revoked");
  expect(result.text).toContain("not replaced");
  expect(store.webSession(hashSecret(signIn))).toBeUndefined();
  expect(redeemTicket(store, ticket, Date.now())).toBe(false);
});

test("uncaught route errors return safe JSON with security headers", async () => {
  const store = freshStore();
  const server = createServer({ store, token: TOKEN, port: 0, version: "test", settings: { read: () => { throw new Error("secret /private/source.ts stack"); }, update: () => ({}) } });
  try {
    const response = await fetch(`http://127.0.0.1:${server.port}/api/settings`, { headers: { Authorization: `Bearer ${TOKEN}` } });
    expect(response.status).toBe(500);
    expect(response.headers.get("content-type")).toContain("application/json");
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(await response.json()).toEqual({ error: "internal error" });
  } finally { server.stop(true); }
});

test("integration disconnect reports invalid config as a safe JSON conflict", async () => {
  const store = freshStore();
  const server = createServer({ store, token: TOKEN, port: 0, version: "test", integrations: {
    status: () => ({}), connect: async () => ({ ok: true }), check: async () => ({ ok: true, detail: "ok" }),
    disconnect: () => { throw new InvalidConfigError("invalid /private/config.json"); }, test: async () => ({ ok: true }),
  } });
  try {
    const response = await fetch(`http://127.0.0.1:${server.port}/api/integrations/slack/disconnect`, { method: "POST", headers: { Authorization: `Bearer ${TOKEN}`, Origin: `http://127.0.0.1:${server.port}` } });
    expect(response.status).toBe(409);
    expect(response.headers.get("content-type")).toContain("application/json");
    expect(await response.json()).toEqual({ error: "config.json is invalid: fix it and try again" });
  } finally { server.stop(true); }
});
