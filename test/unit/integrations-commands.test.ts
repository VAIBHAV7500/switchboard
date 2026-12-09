import { describe, expect, test } from "bun:test";
import type { SessionState } from "../../src/core/types";
import { createCommands, decodeCommandAction, encodeCommandAction, liveSessions, parseCommand, renderDetail, renderList, renderScreen, renderHelp, resolveSession } from "../../src/server/integrations/commands";
import { createStore, migrate, openDb, type Store } from "../../src/server/db";

const base: SessionState = { sessionId: "abcd1234", status: "working", statusTs: "2026-01-01T00:00:00.000Z", cwd: "/home/me/repo", project: "repo", tasks: [], startedAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z", eventCount: 0 };
const now = Date.parse("2026-01-01T00:01:00.000Z");
describe("chat commands", () => {
  test("parses aliases, bot suffixes and arguments", () => {
    expect(parseCommand(" /StAtUs@MyBot  repo name ")).toEqual({ name: "status", arg: "repo name" });
    expect(parseCommand("ls").name).toBe("list");
    expect(parseCommand("/start").name).toBe("help");
    expect(parseCommand("").name).toBe("help");
    for (const name of ["constructor", "toString", "__proto__"]) expect(parseCommand(name).name).toBe("unknown");
  });
  test("selects sorted live parent sessions by number, id and name", () => {
    const waiting = { ...base, sessionId: "fedc1234", status: "waiting_for_input" as const, project: "other" };
    const live = liveSessions({ listSessions: () => [base, waiting, { ...base, sessionId: "ended", status: "ended" }, { ...base, sessionId: "child", parentSessionId: base.sessionId }] } as unknown as Store, now);
    expect(live.map((s) => s.sessionId)).toEqual(["fedc1234", "abcd1234"]);
    expect(resolveSession("1", live)).toEqual({ session: waiting });
    expect(resolveSession("ABCD", live)).toEqual({ session: base });
    expect(resolveSession("OTHER", live)).toEqual({ session: waiting });
    expect(resolveSession("", live)).toEqual({ matches: live });
  });
  test("encodes only valid button IDs", () => {
    const data = encodeCommandAction({ kind: "refreshScreen", id: base.sessionId });
    expect(decodeCommandAction(data)).toEqual({ kind: "refreshScreen", id: base.sessionId });
    expect(decodeCommandAction("sb:0123456789abcdef:a")).toBeUndefined();
    expect(() => encodeCommandAction({ kind: "detail", id: "bad:id" })).toThrow();
  });
  test("renders list, detail and safe bounded screen", () => {
    expect(renderList([base], now).text).toContain("📋 Sessions · 1 live");
    expect(renderDetail({ ...base, tasks: [{ id: "1", subject: "Ship", done: true }] }, now, "/home/me").text).toContain("✓ Ship");
    const result = renderScreen(base, `${"a\n".repeat(4000)}hello\u001bworld\n\n`);
    expect(result.text.length).toBeLessThanOrEqual(2900);
    expect(result.text).toContain("helloworld");
    expect(result.marks?.some((mark) => mark.kind === "code")).toBe(true);
  });
  test("posts commands and acknowledges every press, including ended sessions", async () => {
    const posts: string[] = [], edits: string[] = [], answers: Array<string | undefined> = [];
    const commands = createCommands({ textGate: () => "off", store: { listSessions: () => [base] } as unknown as Store, channel: () => ({ kind: "telegram", post: async (m) => { posts.push(m.text); return { chat: "1", id: "1" }; }, edit: async (_ref, m) => { edits.push(m.text); } }), screen: () => ({ ok: true, text: "screen" }), afk: () => ({ on: false, channel: null }), setAfk: () => undefined, log: () => {}, now: () => now });
    await commands.handleText("telegram", "/list");
    await commands.handlePress("telegram", { data: encodeCommandAction({ kind: "detail", id: base.sessionId }), ref: { chat: "1", id: "1" }, done: (note) => answers.push(note) });
    await commands.handlePress("telegram", { data: encodeCommandAction({ kind: "refresh", id: "missing" }), ref: { chat: "1", id: "1" }, done: (note) => answers.push(note) });
    expect(posts).toHaveLength(2);
    expect(edits[0]).toContain("session has ended");
    expect(answers).toEqual([undefined, "That session has ended."]);
  });
  test("resolves ambiguous names and prefixes, empty input, and absent matches", () => {
    const other = { ...base, sessionId: "abcd9999", project: "repo-two" };
    const sessions = [base, other];
    expect(resolveSession("abcd", sessions)).toEqual({ matches: sessions });
    expect(resolveSession("REPO", sessions)).toEqual({ matches: sessions });
    expect(resolveSession("abcd1234", sessions)).toEqual({ session: base });
    expect(resolveSession("abc", sessions)).toEqual({ none: true });
    expect(resolveSession("0", sessions)).toEqual({ none: true });
    expect(resolveSession("3", sessions)).toEqual({ none: true });
    expect(resolveSession("", [])).toEqual({ matches: [] });
    expect(resolveSession("", [base])).toEqual({ session: base });
  });
  test("rejects malformed and oversized button data and round trips all actions", () => {
    for (const kind of ["detail", "refresh", "screen", "refreshScreen"] as const) {
      const action = { kind, id: "a".repeat(48) };
      const encoded = encodeCommandAction(action);
      expect(Buffer.byteLength(encoded)).toBeLessThanOrEqual(64);
      expect(decodeCommandAction(encoded)).toEqual(action);
    }
    for (const id of ["", "x".repeat(49), "bad space", "é", "foo:bar"]) {
      expect(() => encodeCommandAction({ kind: "detail", id })).toThrow();
      expect(decodeCommandAction(`sb:s:${id}:d`)).toBeUndefined();
    }
    expect(decodeCommandAction("sb:s:valid:z")).toBeUndefined();
  });
  test("limits the list and renders detail variants, tasks and usage", () => {
    const many = Array.from({ length: 17 }, (_, i) => ({ ...base, sessionId: `id${i}` }));
    const list = renderList(many, now);
    expect(list.text).toContain("…and 2 more: use status <name>");
    expect(list.rows).toHaveLength(16);
    expect(renderList([], now).text).toContain("No live sessions");
    const waiting = renderDetail({ ...base, status: "waiting_for_input", lastMessage: "Done!", currentPrompt: "Fix it", customTitle: "Named", gitBranch: "main", tasks: Array.from({ length: 10 }, (_, i) => ({ id: String(i), subject: `Task ${i}`, done: i === 0 })), backgroundTasks: [{ id: "1", tool: "Bash", label: "build", startedAt: base.startedAt }, { id: "2", tool: "Bash", label: "test", startedAt: base.startedAt }], usage: { costUsd: 1.23, contextPct: 42.4, sampleTs: base.updatedAt } }, now, "/home/me");
    for (const text of ["Done!", "You asked: Fix it", "Tasks 1/10", "✓ Task 0", "○ Task 7", "…and 2 more", "Background: build (+1 more)", "In ~/repo · main", "context 42%", "started 1m ago", "updated 1m ago"]) expect(waiting.text).toContain(text);
    expect(waiting.text).not.toContain("Task 8");
    expect(renderDetail({ ...base, status: "waiting_for_input" }, now).text).toContain("Claude finished its turn.");
    expect(renderDetail({ ...base, status: "error", lastMessage: "failure" }, now).text).toContain("failure");
    expect(renderDetail({ ...base, status: "needs_approval", pendingPermission: { toolName: "Bash", summary: "run tests", since: base.startedAt } }, now).text).toContain("Answer it from its request message while AFK mode is on");
  });
  test("screen retains the newest complete lines, strips controls and identifies empty screens", () => {
    const screen = renderScreen(base, `${"old line\n".repeat(600)}latest\tline\u001b!\n\n`);
    expect(screen.text.length).toBeLessThanOrEqual(2900);
    expect(screen.text).toContain("…\n");
    expect(screen.text).toEndWith("latest line!");
    expect(screen.text).not.toContain("\u001b");
    expect(renderScreen(base, "\n\n").text).toContain("The screen is empty.");
  });
  test("help varies by channel and handles unknown commands", () => {
    expect(renderHelp("telegram").text).toContain("/list");
    expect(renderHelp("slack", true).text).toContain("/sb list");
    expect(renderHelp("slack", true).text).toStartWith("I didn’t understand that.");
  });
  test("command failures are logged and every press is acknowledged once", async () => {
    const logs: string[] = [], replies: Array<string | undefined> = [], messages: string[] = [];
    const channel = { kind: "slack" as const, post: async (m: { text: string }) => { messages.push(m.text); throw new Error("offline"); }, edit: async () => { throw new Error("offline"); } };
    const commands = createCommands({ textGate: () => "off", store: { listSessions: () => [base, { ...base, sessionId: "abcd9999" }] } as unknown as Store, channel: () => channel, screen: () => ({ ok: false, error: "No terminal" }), afk: () => ({ on: false, channel: null }), setAfk: () => "AFK unavailable", log: (line) => logs.push(line), now: () => now });
    await commands.handleText("slack", "status abcd");
    await commands.handleText("slack", "screen 1");
    await commands.handleText("slack", "afk on");
    expect(messages[0]).toContain("Which one?");
    expect(messages[1]).toContain("No terminal");
    expect(messages[2]).toContain("dashboard");
    for (const data of ["bad", "sb:l", "sb:s:abcd1234:d", "sb:s:missing:r"]) {
      let calls = 0;
      await commands.handlePress("slack", { data, ref: { chat: "1", id: "2" }, done: (note) => { calls++; replies.push(note); } });
      expect(calls).toBe(1);
    }
    expect(replies[0]).toContain("unavailable");
    expect(replies.slice(1).every((note) => note?.includes("Couldn’t"))).toBe(true);
    expect(logs).toContain("sb: Slack command: screen");
    expect(logs.some((line) => line.includes("screen 1"))).toBe(false);
    expect(logs.length).toBeGreaterThanOrEqual(6);
  });

  test("AFK commands avoid duplicate summaries and report errors and state", async () => {
    const posts: string[] = [];
    const calls: Array<[boolean, string]> = [];
    let state: { on: boolean; channel: "telegram" | "slack" | null } = { on: false, channel: null };
    let error: string | undefined;
    const commands = createCommands({
      textGate: () => "off", store: { listSessions: () => [] } as unknown as Store,
      channel: () => ({ kind: "telegram", post: async (m) => { posts.push(m.text); return { chat: "1", id: "1" }; }, edit: async () => {} }),
      screen: () => ({ ok: true, text: "" }), afk: () => state,
      setAfk: (on, kind) => { calls.push([on, kind]); return error; }, log: () => {}, now: () => now,
    });
    for (const current of [{ on: false, channel: null }, { on: true, channel: "telegram" }, { on: true, channel: "slack" }] as const) {
      state = current;
      await commands.handleText("telegram", "afk on");
      expect(posts.pop()).toContain("dashboard");
    }
    expect(calls).toEqual([]);
    state = { on: false, channel: null };
    error = undefined;
    await commands.handleText("telegram", "afk off");
    expect(calls.at(-1)).toEqual([false, "telegram"]);
    expect(posts.pop()).toBe("AFK mode is off.");
    await commands.handleText("telegram", "afk");
    expect(posts.pop()).toBe("AFK mode is off.");
    state = { on: true, channel: "telegram" };
    await commands.handleText("telegram", "afk");
    expect(posts.pop()).toBe("🟢 AFK mode is on.");
    await commands.handleText("telegram", "afk maybe");
    expect(posts.pop()).toStartWith("I didn’t understand that.");
  });

  test("ended detail and screen presses preserve the list; refresh presses edit it", async () => {
    const edits: string[] = [];
    const commands = createCommands({
      textGate: () => "off", store: { listSessions: () => [] } as unknown as Store,
      channel: () => ({ kind: "telegram", post: async () => { throw new Error("unexpected post"); },
        edit: async (_ref, m) => { edits.push(m.text); } }),
      screen: () => ({ ok: true, text: "" }), afk: () => ({ on: false, channel: null }),
      setAfk: () => undefined, log: () => {}, now: () => now,
    });
    for (const kind of ["detail", "screen", "refresh", "refreshScreen"] as const) {
      const before = edits.length;
      const notes: Array<string | undefined> = [];
      await commands.handlePress("telegram", { data: encodeCommandAction({ kind, id: "gone" }),
        ref: { chat: "1", id: "2" }, done: (note) => notes.push(note) });
      expect(notes).toEqual(["That session has ended."]);
      expect(edits.length - before).toBe(kind === "refresh" || kind === "refreshScreen" ? 1 : 0);
    }
    expect(edits).toEqual(["⏹ That session has ended.", "⏹ That session has ended."]);
  });

  test("empty status and screen show the empty list", async () => {
    const posts: string[] = [];
    const commands = createCommands({ textGate: () => "off", store: { listSessions: () => [] } as unknown as Store,
      channel: () => ({ kind: "telegram", post: async (m) => { posts.push(m.text); return { chat: "1", id: "1" }; }, edit: async () => {} }),
      screen: () => ({ ok: true, text: "" }), afk: () => ({ on: false, channel: null }), setAfk: () => undefined, log: () => {}, now: () => now });
    await commands.handleText("telegram", "status");
    await commands.handleText("telegram", "screen");
    expect(posts).toHaveLength(2);
    expect(posts.every((text) => text.startsWith("📋 No live sessions"))).toBe(true);
  });

  test("detail shows the prompt only with a title and explains how to answer approval", () => {
    const session = { ...base, currentPrompt: "Fix it" };
    expect(renderDetail(session, now).text).not.toContain("You asked:");
    for (const title of [{ customTitle: "Custom" }, { aiTitle: "AI" }, { title: "Title" }]) {
      expect(renderDetail({ ...session, ...title }, now).text).toContain("You asked: Fix it");
    }
    expect(renderDetail({ ...session, status: "needs_approval" }, now).text)
      .toContain("Answer it from its request message while AFK mode is on, on the dashboard, or in the terminal.");
  });

  test("live sessions query the real store with an endedSinceIso cutoff and exclude children", () => {
    const db = openDb(":memory:");
    try {
      migrate(db);
      const store = createStore(db);
      store.putSession(base);
      store.putSession({ ...base, sessionId: "child", parentSessionId: base.sessionId });
      store.putSession({ ...base, sessionId: "ended", status: "ended", updatedAt: new Date(now).toISOString() });
      let query: unknown;
      const wrapped = { ...store, listSessions: (opts: Parameters<Store["listSessions"]>[0]) => {
        query = opts;
        return store.listSessions(opts);
      } };
      expect(liveSessions(wrapped, now).map((s) => s.sessionId)).toEqual([base.sessionId]);
      expect(query).toEqual({ endedSinceIso: new Date(now).toISOString() });
    } finally { db.close(); }
  });

  test("reply command and buttons require unambiguous targets and current state", async () => {
    const current = { ...base, status: "waiting_for_input" as const };
    const posts: string[] = [], sent: string[] = [], notes: Array<string | undefined> = [];
    let target = { type: "session" as const, sessionId: current.sessionId, statusTs: current.statusTs };
    let on = true;
    let metadata = "";
    const commands = createCommands({
      textGate: () => on ? undefined : "off", store: { listSessions: () => [current] } as unknown as Store,
      channel: () => ({ kind: "telegram", post: async (m) => { posts.push(m.text); return { chat: "1", id: "2" }; }, edit: async () => {}, ask: async (p) => { metadata = p.metadata; return { chat: "1", id: "3" }; } }),
      screen: () => ({ ok: true, text: "" }), afk: () => ({ on, channel: "telegram" }), afkReplies: () => true,
      setAfk: () => undefined, log: () => {}, now: () => now,
      lookup: () => target, remember: () => {}, sendReply: async (_kind, t, text) => { sent.push(`${t.sessionId}:${text}`); },
    });
    await commands.handleText("telegram", "reply repo hello");
    expect(sent).toEqual([]);
    await commands.handleText("telegram", "reply abcd hello world");
    expect(sent).toEqual(["abcd1234:hello world"]);
    expect(renderDetail(current, now, "/home/me", true).rows.flat().some((b) => b.label === "💬 Reply")).toBe(true);
    expect(renderDetail(base, now, "/home/me", true).rows.flat().some((b) => b.label === "💬 Reply")).toBe(false);
    const press = () => commands.handlePress("telegram", { data: encodeCommandAction({ kind: "reply", id: current.sessionId }), ref: { chat: "1", id: "2" }, done: (note) => notes.push(note) });
    await press();
    expect(JSON.parse(metadata)).toEqual(target);
    target = { ...target, statusTs: "old" };
    await press();
    on = false;
    await press();
    expect(notes).toEqual([undefined, "That message is out of date: repo has moved on. Use status to see it now.", "Replying from chat is off or unavailable."]);
  });

  test("numbered replies use the latest channel list snapshot and reject expired or changed sessions", async () => {
    let time = now;
    let items = [{ ...base, status: "waiting_for_input" as const }, { ...base, sessionId: "other1234", status: "idle" as const }];
    const sent: string[] = [], posts: string[] = [];
    const commands = createCommands({
      textGate: () => "off", store: { listSessions: () => items } as unknown as Store,
      channel: () => ({ kind: "telegram", post: async (m) => { posts.push(m.text); return { chat: "1", id: "1" }; }, edit: async () => {} }),
      screen: () => ({ ok: true, text: "" }), afk: () => ({ on: true, channel: "telegram" }),
      setAfk: () => undefined, log: () => {}, now: () => time,
      sendReply: async (_kind, target) => { sent.push(`${target.sessionId}:${target.statusTs}`); },
    });
    await commands.handleText("telegram", "reply 1 hello");
    expect(sent).toEqual([]);
    await commands.handleText("telegram", "status");
    await commands.handleText("telegram", "reply 1 hello");
    expect(sent).toHaveLength(1);
    sent.length = 0;
    await commands.handleText("telegram", "list");
    const first = liveSessions({ listSessions: () => items } as unknown as Store, time)[0]!;
    items = items.map((s) => s.sessionId === first.sessionId ? s : { ...s, status: "waiting_for_input" as const });
    await commands.handleText("telegram", "reply 1 hello");
    expect(sent).toEqual([`${first.sessionId}:${first.statusTs}`]);
    await commands.handleText("slack", "reply 1 hello");
    expect(sent).toHaveLength(1);
    items = items.map((s) => s.sessionId === first.sessionId ? { ...s, statusTs: "new" } : s);
    await commands.handleText("telegram", "reply 1 hello");
    expect(sent).toHaveLength(2);
    expect(sent[1]).toBe(`${first.sessionId}:${first.statusTs}`);
    await commands.handleText("telegram", "list");
    time += 15 * 60_000 + 1;
    await commands.handleText("telegram", "reply 1 hello");
    expect(sent).toHaveLength(2);
    expect(posts.at(-1)).toBe("Send list first, then reply <n> <text> — or use the Reply button.");
  });

  test("status and screen numbers follow the latest fresh list for each channel", async () => {
    let time = now;
    let items: SessionState[] = [{ ...base, status: "waiting_for_input" }, { ...base, sessionId: "other", project: "other", status: "idle" }];
    const screens: string[] = [], posts: string[] = [];
    const commands = createCommands({
      store: { listSessions: () => items } as unknown as Store,
      channel: () => ({ kind: "telegram", post: async (m) => { posts.push(m.text); return { chat: "1", id: "1" }; }, edit: async () => {} }),
      screen: (s) => { screens.push(s.sessionId); return { ok: true, text: "screen" }; },
      afk: () => ({ on: false, channel: null }), textGate: () => "off", setAfk: () => undefined, log: () => {}, now: () => time,
    });
    await commands.handleText("telegram", "list");
    items = items.map((s) => s.sessionId === "other" ? { ...s, status: "needs_approval" } : s);
    await commands.handleText("telegram", "screen 1");
    expect(screens.pop()).toBe(base.sessionId);
    await commands.handleText("telegram", "status 1");
    expect(posts.at(-1)).toContain("repo");
    await commands.handleText("slack", "screen 1");
    expect(screens.pop()).toBe("other");
    items = items.filter((s) => s.sessionId !== base.sessionId);
    await commands.handleText("telegram", "screen 1");
    expect(posts.at(-1)).toContain("No live session matches");
    time += 15 * 60_000 + 1;
    await commands.handleText("telegram", "screen 1");
    expect(screens.pop()).toBe("other");
  });

});
