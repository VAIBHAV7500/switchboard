import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { GROUP_NAME_MAX, GROUPS_MAX, groupIndex, groupNameError, groupOf, overrideFor, parseRepos, parseSessionIds, repoKeyOf } from "../../src/core/groups";
import type { Group } from "../../src/core/types";
import { createStore, migrate, openDb, schemaVersion, type Store } from "../../src/server/db";
import { createServer, type AppServer } from "../../src/server/http";
import { ingestOnce } from "../../src/server/ingest";
import { at, BunWebSocket, session, tmp } from "../helpers";

const group = (id: string, repos: string[], name = `Group ${id}`): Group => ({ id, name, repos, createdAt: at(0) });
const G1 = "aaaaaaaaaaaaaaaa";
const G2 = "bbbbbbbbbbbbbbbb";

function fresh() {
  const db = openDb(join(tmp(), "switchboard.db"));
  migrate(db);
  return { db, store: createStore(db) };
}

describe("groupOf: which group's lane a session is in (R2, R4)", () => {
  const index = groupIndex([group(G1, ["/w/api", "/w/sdk"]), group(G2, ["/w/docs"])]);

  test("a session in a claimed repository is in that group, with nothing stored for it", () => {
    expect(groupOf(session({ cwd: "/w/api" }), index)).toBe(G1);
    expect(groupOf(session({ cwd: "/w/docs" }), index)).toBe(G2);
  });

  test("a worktree session follows its main repository (repoRoot), not its folder", () => {
    const s = session({ cwd: "/w/api-wt/feature", repoRoot: "/w/api" });
    expect(repoKeyOf(s)).toBe("/w/api");
    expect(groupOf(s, index)).toBe(G1);
  });

  test("a move wins over the repository: into another group, or out of every group (null)", () => {
    expect(groupOf(session({ cwd: "/w/api", assignedGroup: G2 }), index)).toBe(G2);
    expect(groupOf(session({ cwd: "/w/api", assignedGroup: null }), index)).toBeUndefined();
    expect(groupOf(session({ cwd: "/w/other", assignedGroup: G1 }), index)).toBe(G1);
  });

  test("an unclaimed repository with no move is in no group", () => {
    expect(groupOf(session({ cwd: "/w/other" }), index)).toBeUndefined();
  });

  test("a move into a group that no longer exists is ignored: the repository decides", () => {
    expect(groupOf(session({ cwd: "/w/api", assignedGroup: "cccccccccccccccc" }), index)).toBe(G1);
    expect(groupOf(session({ cwd: "/w/other", assignedGroup: "cccccccccccccccc" }), index)).toBeUndefined();
  });

  test("with no groups at all, nothing is grouped", () => {
    expect(groupOf(session({ cwd: "/w/api" }), groupIndex([]))).toBeUndefined();
  });
});

describe("overrideFor: only real exceptions are stored (R2)", () => {
  const index = groupIndex([group(G1, ["/w/api"])]);
  test("choosing what the repository already gives stores nothing", () => {
    expect(overrideFor(session({ cwd: "/w/api" }), G1, index)).toBeUndefined();
    expect(overrideFor(session({ cwd: "/w/other" }), null, index)).toBeUndefined();
  });
  test("choosing anything else stores the choice, including null to leave a claimed repository's group", () => {
    expect(overrideFor(session({ cwd: "/w/api" }), null, index)).toBeNull();
    expect(overrideFor(session({ cwd: "/w/other" }), G1, index)).toBe(G1);
  });
});

describe("validation (R1)", () => {
  test("names: required, at most 60 characters, no control characters, unique ignoring case (except itself)", () => {
    const groups = [group(G1, [], "Agent identity")];
    expect(groupNameError("")).toBeDefined();
    expect(groupNameError("x".repeat(GROUP_NAME_MAX))).toBeUndefined();
    expect(groupNameError("x".repeat(GROUP_NAME_MAX + 1))).toBeDefined();
    expect(groupNameError("bad\u0007name")).toBeDefined();
    expect(groupNameError("agent IDENTITY", groups)).toContain("already exists");
    expect(groupNameError("Agent identity", groups, G1)).toBeUndefined();
  });

  test("repositories: a list of absolute paths, deduplicated, at most 50", () => {
    expect(parseRepos("nope")).toEqual({ error: expect.any(String) });
    expect(parseRepos(["relative/path"])).toEqual({ error: expect.any(String) });
    expect(parseRepos(["/a\nb"])).toEqual({ error: expect.any(String) });
    expect(parseRepos(["/w/a", "/w/a", "/w/b"])).toEqual(["/w/a", "/w/b"]);
    expect(parseRepos([])).toEqual([]);
    expect(parseRepos(Array.from({ length: 51 }, (_, i) => `/w/${i}`))).toEqual({ error: expect.any(String) });
  });

  test("session ids: non-empty strings, deduplicated, at most 100", () => {
    expect(parseSessionIds([1])).toEqual({ error: expect.any(String) });
    expect(parseSessionIds([""])).toEqual({ error: expect.any(String) });
    expect(parseSessionIds(["a", "a"])).toEqual(["a"]);
    expect(parseSessionIds(Array.from({ length: 101 }, (_, i) => `s${i}`))).toEqual({ error: expect.any(String) });
  });
});

describe("store (R1, R5, R6)", () => {
  test("migration 9 adds the group tables; older data upgrades in place", () => {
    const { db, store } = fresh();
    expect(schemaVersion(db)).toBe(11);
    store.putSession(session({ sessionId: "s1" }));
    db.exec("DROP TABLE session_groups");
    db.exec("DROP TABLE group_repos");
    db.exec("DROP TABLE board_groups");
    db.exec("ALTER TABLE approvals DROP COLUMN decision_detail");
    db.exec("ALTER TABLE approvals DROP COLUMN caps");
    db.exec("ALTER TABLE approvals DROP COLUMN suggestions");
    db.exec("PRAGMA user_version = 8");
    expect(migrate(db)).toBe(11);
    expect(store.getSession("s1")?.sessionId).toBe("s1");
    expect(store.listGroups()).toEqual([]);
  });

  test("create, list and get groups with the repositories they claim", () => {
    const { store } = fresh();
    store.createGroup(group(G1, ["/w/sdk", "/w/api"], "Agent identity"));
    expect(store.listGroups()).toEqual([{ id: G1, name: "Agent identity", repos: ["/w/api", "/w/sdk"], createdAt: at(0) }]);
    expect(store.getGroup(G1)?.name).toBe("Agent identity");
    expect(store.getGroup(G2)).toBeUndefined();
  });

  test("a repository belongs to one group: claiming it again moves it", () => {
    const { store } = fresh();
    store.createGroup(group(G1, ["/w/api", "/w/sdk"]));
    store.createGroup(group(G2, ["/w/api"]));
    const byId = Object.fromEntries(store.listGroups().map((g) => [g.id, g.repos]));
    expect(byId).toEqual({ [G1]: ["/w/sdk"], [G2]: ["/w/api"] });
  });

  test("update renames and replaces repositories; an unknown group reports false", () => {
    const { store } = fresh();
    store.createGroup(group(G1, ["/w/api"]));
    expect(store.updateGroup(G1, { name: "Renamed" })).toBe(true);
    expect(store.getGroup(G1)).toMatchObject({ name: "Renamed", repos: ["/w/api"] });
    expect(store.updateGroup(G1, { repos: ["/w/docs"] })).toBe(true);
    expect(store.getGroup(G1)?.repos).toEqual(["/w/docs"]);
    expect(store.updateGroup(G2, { name: "x" })).toBe(false);
  });

  test("a session's move is merged on read, never written into the state blob, and survives putSession", () => {
    const { db, store } = fresh();
    store.createGroup(group(G1, []));
    store.putSession(session({ sessionId: "s1" }));
    expect(store.getSession("s1")?.assignedGroup).toBeUndefined();
    store.setSessionGroup("s1", G1);
    expect(store.getSession("s1")?.assignedGroup).toBe(G1);
    expect(store.liveSessions()[0]?.assignedGroup).toBe(G1);
    expect(store.listSessions({ all: true })[0]?.assignedGroup).toBe(G1);
    // Ingest writes back what it read (with the merged field): the blob must not keep it.
    const read = store.getSession("s1");
    if (!read) throw new Error("missing session");
    store.putSession({ ...read, status: "working" });
    const raw = (db.query("SELECT data FROM sessions WHERE session_id = 's1'").get() as { data: string }).data;
    expect(raw).not.toContain("assignedGroup");
    expect(store.getSession("s1")?.assignedGroup).toBe(G1);
    store.setSessionGroup("s1", null);
    expect(store.getSession("s1")?.assignedGroup).toBeNull();
    store.setSessionGroup("s1", undefined);
    expect(store.getSession("s1")).not.toHaveProperty("assignedGroup");
  });

  test("delete removes the group, its claims and the moves into it, returning those sessions; nothing else changes", () => {
    const { store } = fresh();
    store.createGroup(group(G1, ["/w/api"]));
    store.createGroup(group(G2, ["/w/docs"]));
    store.putSession(session({ sessionId: "in" }));
    store.putSession(session({ sessionId: "out" }));
    store.putSession(session({ sessionId: "other" }));
    store.insertEvent("in", at(1), "Stop", {});
    store.setSessionGroup("in", G1);
    store.setSessionGroup("out", null);
    store.setSessionGroup("other", G2);
    expect(store.deleteGroup(G1)).toEqual(["in"]);
    expect(store.getGroup(G1)).toBeUndefined();
    expect(store.listGroups().map((g) => g.id)).toEqual([G2]);
    expect(store.getSession("in")).not.toHaveProperty("assignedGroup");
    expect(store.getSession("out")?.assignedGroup).toBeNull();
    expect(store.getSession("other")?.assignedGroup).toBe(G2);
    expect(store.eventsFor("in", 10)).toHaveLength(1);
    expect(store.deleteGroup(G1)).toBeUndefined();
  });

  test("inheritGroup copies a move to a successor that has none, and never overwrites one", () => {
    const { store } = fresh();
    store.setSessionGroup("a", G1);
    store.inheritGroup("a", "b");
    store.putSession(session({ sessionId: "b" }));
    expect(store.getSession("b")?.assignedGroup).toBe(G1);
    store.setSessionGroup("c", null);
    store.inheritGroup("a", "c");
    store.putSession(session({ sessionId: "c" }));
    expect(store.getSession("c")?.assignedGroup).toBeNull();
    store.inheritGroup("nobody", "d");
    store.putSession(session({ sessionId: "d" }));
    expect(store.getSession("d")).not.toHaveProperty("assignedGroup");
  });
});

describe("ingest: a /clear successor stays where its predecessor was moved (R5)", () => {
  const line = (payload: unknown, seconds: number, extra: Record<string, unknown> = {}) => JSON.stringify({ v: 1, ts: at(seconds), payload, ...extra }) + "\n";
  const start = (id: string, extra: Record<string, unknown> = {}) => ({ session_id: id, hook_event_name: "SessionStart", cwd: "/w/api", ...extra });
  function spool() {
    const home = tmp();
    const dir = join(home, "spool");
    mkdirSync(dir);
    const db = openDb(join(home, "switchboard.db"));
    migrate(db);
    return { dir, store: createStore(db), file: join(dir, "2026-11-27.jsonl") };
  }

  test("moved session A, then /clear in the same process: B is in A's group", () => {
    const { dir, store, file } = spool();
    writeFileSync(file, line(start("A"), 1, { pid: 7 }));
    ingestOnce(store, dir, { gitBranch: () => "main" });
    store.setSessionGroup("A", G1);
    writeFileSync(file, line(start("A"), 1, { pid: 7 }) + line(start("B", { source: "clear" }), 2, { pid: 7 }));
    ingestOnce(store, dir, { gitBranch: () => "main" });
    expect(store.getSession("B")).toMatchObject({ previousSessionId: "A", assignedGroup: G1 });
  });

  test("an unmoved predecessor gives its successor nothing: it follows its repository", () => {
    const { dir, store, file } = spool();
    writeFileSync(file, line(start("A"), 1, { pid: 7 }) + line(start("B", { source: "clear" }), 2, { pid: 7 }));
    ingestOnce(store, dir, { gitBranch: () => "main" });
    expect(store.getSession("B")).not.toHaveProperty("assignedGroup");
  });
});

describe("HTTP: /api/groups and /api/sessions/:id/group (R1, R2, R6)", () => {
  const TOKEN = "b".repeat(64);
  let server: AppServer;
  let store: Store;
  const base = () => `http://127.0.0.1:${server.port}`;
  const headers = () => ({ Authorization: `Bearer ${TOKEN}`, Origin: base(), "Content-Type": "application/json" });
  const post = (path: string, body?: unknown) => fetch(`${base()}${path}`, { method: "POST", headers: headers(), ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const create = async (body: unknown) => (await (await post("/api/groups", body)).json()) as { group: Group; groups: Group[] };

  beforeEach(() => {
    const db = openDb(join(tmp(), "switchboard.db"));
    migrate(db);
    store = createStore(db);
    store.putSession(session({ sessionId: "api-1", cwd: "/w/api" }));
    store.putSession(session({ sessionId: "sdk-1", cwd: "/w/sdk" }));
    store.putSession(session({ sessionId: "docs-1", cwd: "/w/docs" }));
    server = createServer({ store, token: TOKEN, port: 0, version: "test" });
  });
  afterEach(() => server.stop(true));

  test("GET /api/sessions carries the groups beside the sessions", async () => {
    store.createGroup(group(G1, ["/w/api"]));
    const res = (await (await fetch(`${base()}/api/sessions`, { headers: headers() })).json()) as { sessions: unknown[]; groups: Group[] };
    expect(res.sessions).toHaveLength(3);
    expect(res.groups.map((g) => g.id)).toEqual([G1]);
  });

  test("create: 201 with a 16-hex id; claimed repositories and extra sessions; moves only where the repository doesn't already decide", async () => {
    const res = await post("/api/groups", { name: "  Agent identity ", repos: ["/w/api", "/w/sdk"], sessionIds: ["api-1", "docs-1", "gone"] });
    expect(res.status).toBe(201);
    const { group: g, groups } = (await res.json()) as { group: Group; groups: Group[] };
    expect(g).toMatchObject({ name: "Agent identity", repos: ["/w/api", "/w/sdk"] });
    expect(g.id).toMatch(/^[0-9a-f]{16}$/);
    expect(groups).toHaveLength(1);
    // api-1 is in a claimed repository: no stored move. docs-1 is an explicit exception.
    expect(store.getSession("api-1")).not.toHaveProperty("assignedGroup");
    expect(store.getSession("docs-1")?.assignedGroup).toBe(g.id);
  });

  test("create rejects a missing or duplicate name, bad repositories and bad session ids (400)", async () => {
    await create({ name: "Agent identity" });
    for (const body of [{}, { name: "   " }, { name: "AGENT identity" }, { name: "x", repos: ["rel"] }, { name: "y", sessionIds: "s" }, "text"]) {
      expect((await post("/api/groups", body)).status).toBe(400);
    }
  });

  test(`at most ${GROUPS_MAX} groups (409)`, async () => {
    for (let i = 0; i < GROUPS_MAX; i++) store.createGroup(group(i.toString(16).padStart(16, "0"), [], `g${i}`));
    expect((await post("/api/groups", { name: "one more" })).status).toBe(409);
  });

  test("requests need a sign-in and, for changes, a same-origin Origin", async () => {
    expect((await fetch(`${base()}/api/groups`)).status).toBe(401);
    expect((await fetch(`${base()}/api/groups`, { method: "POST", headers: { Authorization: `Bearer ${TOKEN}` }, body: "{}" })).status).toBe(403);
  });

  test("a body over 64 KB is refused (413)", async () => {
    expect((await post("/api/groups", { name: "big", repos: ["/" + "x".repeat(70_000)] })).status).toBe(413);
  });

  test("update renames, replaces repositories and adds sessions; unknown or malformed ids are 404", async () => {
    const { group: g } = await create({ name: "A", repos: ["/w/api"] });
    const res = await post(`/api/groups/${g.id}`, { name: "B", repos: ["/w/sdk"], sessionIds: ["docs-1"] });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { group: Group }).group).toMatchObject({ name: "B", repos: ["/w/sdk"] });
    expect(store.getSession("docs-1")?.assignedGroup).toBe(g.id);
    expect((await post(`/api/groups/${g.id}`, { name: "" })).status).toBe(400);
    expect((await post(`/api/groups/${G2}`, { name: "C" })).status).toBe(404);
    expect((await post("/api/groups/not-an-id", { name: "C" })).status).toBe(404);
    expect((await fetch(`${base()}/api/groups/${g.id}`, { method: "PUT", headers: headers(), body: "{}" })).status).toBe(405);
  });

  test("delete: its sessions go back to their repository lanes; the group is gone", async () => {
    const { group: g } = await create({ name: "A", repos: ["/w/api"], sessionIds: ["docs-1"] });
    const res = await post(`/api/groups/${g.id}/delete`);
    expect(res.status).toBe(200);
    expect(((await res.json()) as { groups: Group[] }).groups).toEqual([]);
    expect(store.getSession("docs-1")).not.toHaveProperty("assignedGroup");
    expect(store.getSession("docs-1")?.sessionId).toBe("docs-1");
    expect((await post(`/api/groups/${g.id}/delete`)).status).toBe(404);
  });

  test("POST /api/sessions/:id/group moves one session in or out; choosing its repository's group clears the move", async () => {
    const { group: g } = await create({ name: "A", repos: ["/w/api"] });
    const move = async (id: string, groupId: unknown) => post(`/api/sessions/${id}/group`, { groupId });
    expect(((await (await move("sdk-1", g.id)).json()) as { session: { assignedGroup?: string } }).session.assignedGroup).toBe(g.id);
    expect(store.getSession("api-1")).not.toHaveProperty("assignedGroup");
    await move("api-1", null);
    expect(store.getSession("api-1")?.assignedGroup).toBeNull();
    await move("api-1", g.id);
    expect(store.getSession("api-1")).not.toHaveProperty("assignedGroup");
    expect((await move("nobody", g.id)).status).toBe(404);
    expect((await move("api-1", G2)).status).toBe(404);
    expect((await move("api-1", 42)).status).toBe(400);
  });

  test("every change is broadcast: the groups, and each session whose move changed", async () => {
    const messages: string[] = [];
    const ws = new BunWebSocket(`ws://127.0.0.1:${server.port}/api/stream`, { headers: { Origin: base(), Authorization: `Bearer ${TOKEN}` } });
    await new Promise<void>((resolve) => (ws.onopen = () => resolve()));
    ws.onmessage = (e) => messages.push(String(e.data));
    await create({ name: "A", sessionIds: ["docs-1"] });
    const deadline = Date.now() + 2000;
    while (messages.length < 2 && Date.now() < deadline) await Bun.sleep(20);
    ws.close();
    const parsed = messages.map((m) => JSON.parse(m) as { type: string; session?: { sessionId: string } });
    expect(parsed.find((m) => m.type === "groups")).toBeDefined();
    expect(parsed.find((m) => m.type === "session")?.session?.sessionId).toBe("docs-1");
  });
});
