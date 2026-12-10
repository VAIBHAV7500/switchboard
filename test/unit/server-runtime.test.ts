import { expect, test } from "bun:test";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { applyApprovalRecord } from "../../src/server/approvals";
import { hashSecret, IDLE_MS, newSession } from "../../src/server/auth";
import { createStore, openDb } from "../../src/server/db";
import { runServer } from "../../src/server/main";
import { routeIntegrationPress } from "../../src/server/integrations/wire";
import { readCredentials, writeCredentials } from "../../src/server/integrations/credentials";
import { BunWebSocket, tmp } from "../helpers";

async function until(condition: () => boolean, timeout = 8000): Promise<void> {
  const deadline = Date.now() + timeout;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error("timed out waiting for server");
    await Bun.sleep(25);
  }
}

test("corrupt runtime config keeps cached settings and other server work running", async () => {
  const home = tmp("sb-runtime-");
  const errors: string[] = [];
  const oldError = console.error;
  console.error = (...args: unknown[]) => { errors.push(args.map(String).join(" ")); };
  let server: Awaited<ReturnType<typeof runServer>> | undefined;
  let db: ReturnType<typeof openDb> | undefined;
  const sockets: WebSocket[] = [];
  try {
    server = await runServer({ SWITCHBOARD_HOME: home, SWITCHBOARD_PORT: "0", SWITCHBOARD_NOTIFY: "off" });
    const base = `http://127.0.0.1:${server.port}`;
    const config = JSON.parse(readFileSync(join(home, "config.json"), "utf8")) as { token: string };
    const headers = { Authorization: `Bearer ${config.token}` };
    const settings = await (await fetch(`${base}/api/settings`, { headers })).json();
    db = openDb(join(home, "switchboard.db"));
    const store = createStore(db);
    const secrets = [newSession(store, Date.now()), newSession(store, Date.now()), newSession(store, Date.now())];
    const messages: unknown[] = [];
    const closed: number[] = [];
    for (const secret of secrets) {
      const ws = new BunWebSocket(`ws://127.0.0.1:${server.port}/api/stream`, { headers: { Origin: base }, protocols: ["sb", `sb.auth.${secret}`] });
      sockets.push(ws);
      ws.onmessage = (event) => messages.push(JSON.parse(String(event.data)));
      ws.onclose = (event) => closed.push(event.code);
      await new Promise<void>((resolve, reject) => { ws.onopen = () => resolve(); ws.onerror = () => reject(new Error("socket failed")); });
    }
    writeFileSync(join(home, "config.json"), "{");
    for (let i = 0; i < 3; i++) {
      const response = await fetch(`${base}/api/settings`, { headers });
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual(settings);
    }
    const sessionId = "bbbbbbbb-0000-4000-8000-000000000001";
    writeFileSync(join(home, "spool", "runtime.jsonl"), JSON.stringify({
      v: 1, ts: new Date().toISOString(), payload: { session_id: sessionId, hook_event_name: "SessionStart", cwd: home, source: "startup" },
    }) + "\n");
    await until(() => messages.some((m) => (m as { type?: string; session?: { sessionId?: string } }).type === "session" && (m as { session?: { sessionId?: string } }).session?.sessionId === sessionId));
    const id = "0123456789abcdef";
    const now = Date.now();
    applyApprovalRecord(store, { v: 1, ts: new Date(now - 120_000).toISOString(), kind: "approval", payload: {
      event: "waiting", request_id: id, session_id: "aaaaaaaa-0000-4000-8000-000000000001", tool_name: "Bash",
      tool_input: { command: "true" }, cwd: "/tmp", wait_until: new Date(now - 60_000).toISOString(),
    } });
    await until(() => messages.some((m) => (m as { type?: string; approval?: { id?: string; decidedVia?: string } }).type === "approval" && (m as { approval?: { id?: string; decidedVia?: string } }).approval?.id === id && (m as { approval?: { decidedVia?: string } }).approval?.decidedVia === "expired"));
    expect(store.pendingApprovals()).toEqual([]);
    expect(JSON.parse(readFileSync(join(home, "approvals", `${id}.json`), "utf8"))).toEqual({ behavior: "none" });
    db.query("DELETE FROM web_sessions WHERE id = ?").run(hashSecret(secrets[1]!));
    db.query("UPDATE web_sessions SET last_seen = ? WHERE id = ?").run(new Date(now - IDLE_MS - 1000).toISOString(), hashSecret(secrets[2]!));
    await until(() => closed.length === 2);
    expect(closed).toEqual([1008, 1008]);
    expect(sockets[0]?.readyState).toBe(WebSocket.OPEN);
    expect(errors.filter((line) => line.includes("settings read failed"))).toHaveLength(1);
  } finally {
    for (const ws of sockets) ws.close();
    db?.close();
    server?.stop();
    console.error = oldError;
    rmSync(home, { recursive: true, force: true });
  }
}, 15000);

test("invalid token is logged once across repeated sweeps", async () => {
  const home = tmp("sb-token-check-");
  const errors: string[] = [];
  const oldError = console.error;
  console.error = (...args: unknown[]) => { errors.push(args.map(String).join(" ")); };
  let server: Awaited<ReturnType<typeof runServer>> | undefined;
  try {
    server = await runServer({ SWITCHBOARD_HOME: home, SWITCHBOARD_PORT: "0", SWITCHBOARD_NOTIFY: "off" });
    const path = join(home, "config.json");
    const config = JSON.parse(readFileSync(path, "utf8"));
    writeFileSync(path, JSON.stringify({ ...config, token: "invalid" }));
    await Bun.sleep(11000);
    expect(errors.filter((line) => line.includes("token check failed"))).toHaveLength(1);
  } finally {
    server?.stop();
    console.error = oldError;
    rmSync(home, { recursive: true, force: true });
  }
}, 15000);

test("corrupt config settings update returns a safe JSON conflict", async () => {
  const home = tmp("sb-settings-invalid-");
  const server = await runServer({ SWITCHBOARD_HOME: home, SWITCHBOARD_PORT: "0", SWITCHBOARD_NOTIFY: "off" });
  try {
    const path = join(home, "config.json");
    const { token } = JSON.parse(readFileSync(path, "utf8"));
    writeFileSync(path, "{");
    const response = await fetch(`http://127.0.0.1:${server.port}/api/settings`, { method: "POST", headers: { Authorization: `Bearer ${token}`, Origin: `http://127.0.0.1:${server.port}`, "Content-Type": "application/json" }, body: JSON.stringify({ webApprovals: true }) });
    expect(response.status).toBe(409);
    expect(response.headers.get("content-type")).toContain("application/json");
    expect(await response.json()).toEqual({ error: "config.json is invalid: fix it and try again" });
  } finally { server.stop(); rmSync(home, { recursive: true, force: true }); }
});

test("disconnect preserves a connected app on corrupt config and disables AFK after config is fixed", async () => {
  const home = tmp("sb-disconnect-invalid-");
  const credentialsPath = join(home, "integrations.json");
  const credentials = { telegram: { botToken: "123:token", botUsername: "bot", chatId: 1, userId: 1 } };
  writeCredentials(credentialsPath, credentials);
  const api = Bun.serve({ port: 0, fetch: () => Response.json({ ok: true, result: [] }) });
  const server = await runServer({ SWITCHBOARD_HOME: home, SWITCHBOARD_PORT: "0", SWITCHBOARD_NOTIFY: "off", SWITCHBOARD_TELEGRAM_API: `http://127.0.0.1:${api.port}` });
  try {
    const path = join(home, "config.json");
    const config = JSON.parse(readFileSync(path, "utf8"));
    const valid = JSON.stringify({ ...config, webApprovals: true, afk: true, afkChannel: "telegram" });
    const base = `http://127.0.0.1:${server.port}`;
    const headers = { Authorization: `Bearer ${config.token}`, Origin: base };
    const disconnect = () => fetch(`${base}/api/integrations/telegram/disconnect`, { method: "POST", headers });
    writeFileSync(path, "{");
    const conflict = await disconnect();
    expect(conflict.status).toBe(409);
    expect(await conflict.json()).toEqual({ error: "config.json is invalid: fix it and try again" });
    expect(readCredentials(credentialsPath)).toEqual(credentials);
    const status = await (await fetch(`${base}/api/integrations`, { headers })).json();
    expect(status.integrations).toContainEqual({ kind: "telegram", state: "connected", account: "@bot" });
    expect(readFileSync(path, "utf8")).toBe("{");
    writeFileSync(path, valid);
    expect((await disconnect()).status).toBe(200);
    expect(readCredentials(credentialsPath)).toEqual({});
    expect(JSON.parse(readFileSync(path, "utf8")).afk).toBe(false);
  } finally { server.stop(); api.stop(true); rmSync(home, { recursive: true, force: true }); }
});

test("command presses route separately from approval presses", () => {
  const calls: string[] = [];
  const commands = { handlePress: async () => { calls.push("commands"); } };
  const relay = { handlePress: async () => { calls.push("relay"); } };
  const press = { data: "sb:l", ref: { chat: "dm", id: "1" }, done: () => {} };
  routeIntegrationPress("slack", press, commands, relay);
  routeIntegrationPress("slack", { ...press, data: "sb:0123456789abcdef:a" }, commands, relay);
  expect(calls).toEqual(["commands", "relay"]);
});
