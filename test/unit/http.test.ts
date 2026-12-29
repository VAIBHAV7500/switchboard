import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { createStore, migrate, openDb, type Store } from "../../src/server/db";
import { PickerBusyError, type FolderPicker, type PickResult } from "../../src/server/folder-picker";
import { clampLimit, createServer, publishSessions, safeEqual, type AppServer } from "../../src/server/http";
import { BunWebSocket, session, tmp } from "../helpers";

const TOKEN = "a".repeat(64);
let server: AppServer;
let store: Store;

const base = () => `http://127.0.0.1:${server.port}`;
const auth = { Authorization: `Bearer ${TOKEN}` };
const wsUrl = () => `ws://127.0.0.1:${server.port}/api/stream`;
const sameOrigin = () => `http://127.0.0.1:${server.port}`;

beforeEach(() => {
  const db = openDb(join(tmp(), "switchboard.db"));
  migrate(db);
  store = createStore(db);
  store.putSession(session({ sessionId: "live-1" }));
  store.putSession(session({ sessionId: "ended-old", status: "ended", endedAt: "2020-01-01T00:00:00.000Z" }));
  store.insertEvent("live-1", "2026-11-27T10:00:01.000Z", "SessionStart", {});
  store.insertEvent("live-1", "2026-11-27T10:00:02.000Z", "Stop", {});
  server = createServer({ store, token: TOKEN, port: 0, version: "test" });
});

afterEach(() => {
  server.stop(true);
});

function openWs(url: string, origin: string, token = TOKEN): Promise<{ opened: boolean; messages: string[]; ws: WebSocket }> {
  return new Promise((resolve) => {
    const messages: string[] = [];
    const ws = new BunWebSocket(url, { headers: { Origin: origin, Authorization: `Bearer ${token}` } });
    const timer = setTimeout(() => resolve({ opened: false, messages, ws }), 2000);
    ws.onopen = () => {
      clearTimeout(timer);
      resolve({ opened: true, messages, ws });
    };
    ws.onmessage = (e) => messages.push(String(e.data));
    ws.onerror = () => {
      clearTimeout(timer);
      resolve({ opened: false, messages, ws });
    };
  });
}

describe("auth and request checks", () => {
  test("health needs no token", async () => {
    const res = await fetch(`${base()}/api/health`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, version: "test" });
  });

  test("missing or wrong token → 401; bearer → 200; the old token cookie no longer works; API data is no-store and nosniff", async () => {
    expect((await fetch(`${base()}/api/sessions`)).status).toBe(401);
    expect((await fetch(`${base()}/api/sessions`, { headers: { Authorization: "Bearer nope" } })).status).toBe(401);
    const ok = await fetch(`${base()}/api/sessions`, { headers: auth });
    expect(ok.status).toBe(200);
    expect(ok.headers.get("cache-control")).toBe("no-store");
    expect(ok.headers.get("x-content-type-options")).toBe("nosniff");
    expect((await fetch(`${base()}/api/sessions`, { headers: { Cookie: `theme=x; token=${TOKEN}` } })).status).toBe(401);
  });

  test("a foreign Host header is rejected (DNS rebinding)", async () => {
    expect((await fetch(`${base()}/api/sessions`, { headers: { ...auth, Host: "evil.example" } })).status).toBe(403);
  });

  test("non-GET requests need a matching Origin; methods other than GET/POST are not allowed", async () => {
    expect((await fetch(`${base()}/api/sessions`, { method: "POST", headers: { ...auth, Origin: "http://evil.example" } })).status).toBe(403);
    expect((await fetch(`${base()}/api/sessions`, { method: "POST", headers: auth })).status).toBe(403);
    expect((await fetch(`${base()}/api/sessions`, { method: "PUT", headers: { ...auth, Origin: sameOrigin() } })).status).toBe(405);
  });
});

describe("routes", () => {
  test("document route requires authentication and a document from this session", async () => {
    const dir = tmp();
    const path = join(dir, "notes.md");
    const transcript = join(dir, "session.jsonl");
    writeFileSync(path, "# Notes");
    writeFileSync(transcript, JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", name: "Write", input: { file_path: path } }] } }) + "\n");
    store.putSession(session({ sessionId: "with-doc", transcriptPath: transcript }));
    const url = `${base()}/api/sessions/with-doc/document?path=${encodeURIComponent(path)}`;
    expect((await fetch(url)).status).toBe(401);
    const res = await fetch(url, { headers: auth });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ path, name: "notes.md", format: "markdown", text: "# Notes" });
    expect((await fetch(`${base()}/api/sessions/live-1/document?path=${encodeURIComponent(path)}`, { headers: auth })).status).toBe(404);
    expect((await fetch(`${base()}/api/sessions/with-doc/document`, { headers: auth })).status).toBe(400);
    expect((await fetch(`${base()}/api/sessions/nope/document?path=${encodeURIComponent(path)}`, { headers: auth })).status).toBe(404);
  });
  test("sessions list shows live sessions and hides long-ended ones unless all=1", async () => {
    const recent = (await (await fetch(`${base()}/api/sessions`, { headers: auth })).json()) as { sessions: { sessionId: string }[] };
    expect(recent.sessions.map((s) => s.sessionId)).toEqual(["live-1"]);
    const all = (await (await fetch(`${base()}/api/sessions?all=1`, { headers: auth })).json()) as { sessions: unknown[] };
    expect(all.sessions).toHaveLength(2);
  });

  test("sessions list respects the selected ended-session window and defaults invalid values to one day", async () => {
    const day = 24 * 60 * 60 * 1000;
    store.putSession(session({ sessionId: "ended-two", status: "ended", endedAt: new Date(Date.now() - 2 * day).toISOString() }));
    store.putSession(session({ sessionId: "ended-five", status: "ended", endedAt: new Date(Date.now() - 5 * day).toISOString() }));
    const ids = async (query: string) => {
      const body = await (await fetch(`${base()}/api/sessions${query}`, { headers: auth })).json() as { sessions: { sessionId: string }[] };
      return body.sessions.map((s) => s.sessionId).sort();
    };
    expect(await ids("?days=1")).toEqual(["live-1"]);
    expect(await ids("?days=3")).toEqual(["ended-two", "live-1"]);
    expect(await ids("?days=7")).toEqual(["ended-five", "ended-two", "live-1"]);
    expect(await ids("?days=2")).toEqual(["live-1"]);
    expect(await ids("?days=abc")).toEqual(["live-1"]);
    expect(await ids("?days=1&all=1")).toEqual(["ended-five", "ended-old", "ended-two", "live-1"]);
  });

  test("session by id, unknown id, and events with a limit", async () => {
    expect((await fetch(`${base()}/api/sessions/live-1`, { headers: auth })).status).toBe(200);
    expect((await fetch(`${base()}/api/sessions/nope`, { headers: auth })).status).toBe(404);
    expect((await fetch(`${base()}/api/nothing`, { headers: auth })).status).toBe(404);
    const events = (await (await fetch(`${base()}/api/sessions/live-1/events?limit=1`, { headers: auth })).json()) as { events: { event: string }[] };
    expect(events.events.map((e) => e.event)).toEqual(["Stop"]);
  });

  test("replies: per-turn details from the session's transcript; empty without one; unknown session is 404", async () => {
    const res = await fetch(`${base()}/api/sessions/live-1/replies`, { headers: auth });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ replies: {}, said: {}, errors: {}, agents: {} });
    expect((await fetch(`${base()}/api/sessions/nope/replies`, { headers: auth })).status).toBe(404);
    const path = join(tmp(), "t.jsonl");
    const lines = [
      { type: "user", promptId: "p", message: { content: "go" } },
      { type: "assistant", message: { content: [{ type: "text", text: "Reading." }, { type: "tool_use", id: "t1", name: "Read" }] } },
      { type: "user", promptId: "p", toolDenialKind: "permission-rule", message: { content: [{ type: "tool_result", tool_use_id: "t1", is_error: true, content: "hook said no" }] } },
      { type: "assistant", message: { content: [{ type: "text", text: "Done." }] } },
    ];
    writeFileSync(path, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
    store.putSession(session({ sessionId: "with-r", transcriptPath: path }));
    expect(await (await fetch(`${base()}/api/sessions/with-r/replies`, { headers: auth })).json()).toEqual({
      replies: { p: "Done." },
      said: { p: [{ text: "Reading.", before: "t1" }, { text: "Done." }] },
      errors: { t1: { text: "hook said no", blocked: true } },
      agents: {},
    });
  });

  test("artifacts: links and documents detected in the transcript; none without one, none for a non-.jsonl path; unknown session is 404; needs auth", async () => {
    const empty = await fetch(`${base()}/api/sessions/live-1/artifacts`, { headers: auth });
    expect(((await empty.json()) as { artifacts: unknown }).artifacts).toEqual([]);
    const path = join(tmp(), "t.jsonl");
    writeFileSync(path, JSON.stringify({ type: "user", message: { content: "see https://github.com/a/b/pull/1" } }) + "\n");
    store.putSession(session({ sessionId: "with-t", transcriptPath: path }));
    const res = (await (await fetch(`${base()}/api/sessions/with-t/artifacts`, { headers: auth })).json()) as { artifacts: { kind: string; value: string }[] };
    expect(res.artifacts.map((a) => [a.kind, a.value])).toEqual([["pr", "https://github.com/a/b/pull/1"]]);
    const other = join(tmp(), "t.txt");
    writeFileSync(other, "https://github.com/a/b/pull/2");
    store.putSession(session({ sessionId: "bad-t", transcriptPath: other }));
    expect(((await (await fetch(`${base()}/api/sessions/bad-t/artifacts`, { headers: auth })).json()) as { artifacts: unknown }).artifacts).toEqual([]);
    expect((await fetch(`${base()}/api/sessions/nope/artifacts`, { headers: auth })).status).toBe(404);
    expect((await fetch(`${base()}/api/sessions/live-1/artifacts`)).status).toBe(401);
  });

  test("the /sb:share routes are gone: /api/artifacts and its preview/send answer 404", async () => {
    expect((await fetch(`${base()}/api/artifacts`, { headers: auth })).status).toBe(404);
    expect((await fetch(`${base()}/api/artifacts/0a1b2c3d/content`, { headers: auth })).status).toBe(404);
    expect((await fetch(`${base()}/api/artifacts/0a1b2c3d/send`, { method: "POST", headers: auth })).status).not.toBe(200);
  });
});

describe("websocket stream", () => {
  test("rejects a cross-origin client", async () => {
    const r = await openWs(wsUrl(), "http://evil.example");
    expect(r.opened).toBe(false);
  });

  test("rejects a client without the token, and a token in the URL", async () => {
    expect((await openWs(wsUrl(), sameOrigin(), "wrong")).opened).toBe(false);
    const viaQuery = await new Promise<boolean>((resolve) => {
      const ws = new BunWebSocket(`${wsUrl()}?token=${TOKEN}`, { headers: { Origin: sameOrigin() } });
      ws.onopen = () => (ws.close(), resolve(true));
      ws.onerror = () => resolve(false);
    });
    expect(viaQuery).toBe(false);
  });

  test("delivers published session updates to an authorised same-origin client", async () => {
    const r = await openWs(wsUrl(), sameOrigin());
    expect(r.opened).toBe(true);
    await Bun.sleep(50);
    publishSessions(server, [session({ sessionId: "live-1", status: "working" })]);
    await Bun.sleep(200);
    r.ws.close();
    expect(r.messages).toHaveLength(1);
    expect(JSON.parse(r.messages[0] ?? "{}")).toMatchObject({ type: "session", session: { sessionId: "live-1", status: "working" } });
  });
});

describe("helpers", () => {
  test("clampLimit bounds the limit to 1..500 with a default of 100", () => {
    expect(clampLimit(null)).toBe(100);
    expect(clampLimit("9999")).toBe(500);
    expect(clampLimit("0")).toBe(1);
    expect(clampLimit("abc")).toBe(100);
  });

  test("safeEqual compares tokens of any length without throwing", () => {
    expect(safeEqual("abc", "abc")).toBe(true);
    expect(safeEqual("abc", "abd")).toBe(false);
    expect(safeEqual("abc", "abcd")).toBe(false);
  });

});

describe("folder picker", () => {
  /** Restarts the server with a fake picker that records each start folder and answers with `answer`. */
  function withPicker(answer: (start?: string) => Promise<PickResult>) {
    const starts: Array<string | undefined> = [];
    const pickFolder: FolderPicker = { pick: (start) => (starts.push(start), answer(start)) };
    server.stop(true);
    server = createServer({ store, token: TOKEN, port: 0, version: "test", pickFolder });
    return starts;
  }
  const pick = (body: string, headers: Record<string, string> = { ...auth, Origin: sameOrigin() }) =>
    fetch(`${base()}/api/pick-folder`, { method: "POST", headers: { ...headers, "Content-Type": "application/json" }, body });

  test("answers with the chosen folder, passing the typed folder on as the start", async () => {
    const starts = withPicker(async () => ({ dir: "~/code/repo" }));
    const res = await pick(JSON.stringify({ start: "~/code" }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ dir: "~/code/repo" });
    expect(starts).toEqual(["~/code"]);
  });

  test("Cancel answers cancelled; without a start the picker gets none", async () => {
    const starts = withPicker(async () => ({ cancelled: true }));
    const res = await pick("{}");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ cancelled: true });
    expect(starts).toEqual([undefined]);
  });

  test("a second dialog while one is open is 409 with the reason; a failing picker is 500 with its message", async () => {
    withPicker(async () => {
      throw new PickerBusyError();
    });
    const busy = await pick("{}");
    expect(busy.status).toBe(409);
    expect(((await busy.json()) as { error: string }).error).toBe("A folder picker is already open. Choose a folder there, or cancel it.");
    withPicker(async () => {
      throw new Error("Not authorized (-1743)");
    });
    const failed = await pick("{}");
    expect(failed.status).toBe(500);
    expect(((await failed.json()) as { error: string }).error).toBe("The folder picker failed: Not authorized (-1743)");
  });

  test("bad bodies are 400 and never open a dialog", async () => {
    const starts = withPicker(async () => ({ cancelled: true }));
    expect((await pick(JSON.stringify({ start: 42 }))).status).toBe(400);
    expect((await pick("{not json")).status).toBe(400);
    expect(starts).toEqual([]);
  });

  test("needs a credential and the dashboard's Origin, like every other POST, and only takes POST", async () => {
    const starts = withPicker(async () => ({ dir: "/x" }));
    expect((await pick("{}", { Origin: sameOrigin() })).status).toBe(401);
    expect((await pick("{}", { ...auth, Origin: "http://evil.example" })).status).toBe(403);
    expect((await pick("{}", auth)).status).toBe(403);
    expect((await fetch(`${base()}/api/pick-folder`, { headers: auth })).status).toBe(405);
    expect(starts).toEqual([]);
  });

  test("without a picker (not macOS) it is 501 and says to type the path", async () => {
    const res = await pick("{}");
    expect(res.status).toBe(501);
    expect(((await res.json()) as { error: string }).error).toBe("The folder picker is only available on macOS. Type the path instead.");
  });
});

test("timeline merges only window permission and subagent hooks, and falls back without a transcript", async () => {
  const fallback = await (await fetch(`${base()}/api/sessions/live-1/timeline`, { headers: auth })).json() as { source: string; events: unknown[] };
  expect(fallback.source).toBe("hooks");
  expect(fallback.events).toHaveLength(2);
  const path = join(tmp(), "session.jsonl");
  const row = (id: string, timestamp: string) => JSON.stringify({ type: "user", promptId: id, timestamp, message: { content: id } }) + "\n";
  writeFileSync(path, row("a", "2026-01-01T00:00:00Z") + row("b", "2026-01-01T00:00:10Z"));
  store.putSession(session({ sessionId: "live-1", transcriptPath: path }));
  store.insertEvent("live-1", "2026-01-01T00:00:11Z", "PermissionRequest", { prompt_id: "b" });
  store.insertEvent("live-1", "2026-01-01T00:00:12Z", "PreToolUse", { prompt_id: "b" });
  store.insertEvent("live-1", "2026-01-01T00:00:13Z", "PreToolUse", { prompt_id: "b", agent_id: "sub" });
  store.insertEvent("live-1", "2026-01-01T00:00:14Z", "Notification", { prompt_id: "a" });
  const get = async (turns: string) => await (await fetch(`${base()}/api/sessions/live-1/timeline?turns=${turns}`, { headers: auth })).json() as { source: string; hasOlder: boolean; events: Array<{ id: number; event: string; sessionId: string }> };
  const result = await get("0");
  expect(result.source).toBe("transcript");
  expect(result.hasOlder).toBe(true);
  expect(result.events.map((e) => [e.id, e.event, e.sessionId])).toEqual([[1, "UserPromptSubmit", "live-1"], [2, "PermissionRequest", "live-1"], [3, "PreToolUse", "live-1"]]);
  expect((await get("2000")).hasOlder).toBe(false);
});

describe("recent folders", () => {
  test("requires authentication, returns an empty no-store list without a provider, and rejects other methods", async () => {
    expect((await fetch(`${base()}/api/recent-folders`)).status).toBe(401);
    const response = await fetch(`${base()}/api/recent-folders`, { headers: auth });
    expect(await response.json()).toEqual({ folders: [] });
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect((await fetch(`${base()}/api/recent-folders`, { method: "POST", headers: { ...auth, Origin: sameOrigin() } })).status).toBe(405);
  });
  test("returns the provider's folders", async () => {
    server.stop(true);
    const folders = [{ dir: "~/work", name: "work", lastUsed: "2026-01-01T00:00:00.000Z" }];
    server = createServer({ store, token: TOKEN, port: 0, version: "test", recentFolders: async () => folders });
    expect(await (await fetch(`${base()}/api/recent-folders`, { headers: auth })).json()).toEqual({ folders });
  });
});
