import { decodeCommandAction } from "../../src/server/integrations/commands";
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import type { SessionState, SessionStatus } from "../../src/core/types";
import { createStore, migrate, openDb } from "../../src/server/db";
import type { Channel, MessageRef, OutMessage } from "../../src/server/integrations/channel";
import { APPROVAL_GRACE_MS, closedLine, createStatusNotifier, LAST_MESSAGE_MAX, MIN_GAP_MS, renderStatus, renderSummary, RETRY_MS, type AfkState } from "../../src/server/integrations/notify";
import { session, tmp } from "../helpers";

const T0 = Date.parse("2026-11-29T10:00:00.000Z");
const iso = (ms: number) => new Date(ms).toISOString();

function setup(afkOver: Partial<AfkState> = {}) {
  const db = openDb(join(tmp(), "sb.db"));
  migrate(db);
  const store = createStore(db);
  const clock = { now: T0 };
  const posts: OutMessage[] = [];
  const edits: { ref: MessageRef; message: OutMessage }[] = [];
  const channels: string[] = [];
  const logs: string[] = [];
  const state = { failPosts: false, replies: false };
  const remembered: unknown[] = [];
  const channel: Channel = {
    kind: "telegram",
    async post(message) {
      if (state.failPosts) throw new Error("network down");
      posts.push(message);
      return { chat: "7", id: String(posts.length) };
    },
    async edit(ref, message) {
      edits.push({ ref, message });
    },
  };
  const afk: AfkState = { on: true, channel: "telegram", notifyOn: ["needs_approval", "waiting_for_input", "error"], ...afkOver };
  const notifier = createStatusNotifier({ store, afk: () => afk, textGate: () => afk.on && state.replies ? undefined : "off", remember: (kind, ref, id, statusTs) => remembered.push({ kind, ref, id, statusTs }), channel: (kind) => ({ ...channel, kind, post: async (message) => { channels.push(kind); return channel.post(message); } }), log: (m) => logs.push(m), now: () => clock.now, later: () => ({ cancel() {} }) });
  /** Puts the session in `status` now (or at `at`) and tells the notifier, as the server does on every update. */
  const set = (status: SessionStatus, over: Partial<SessionState> = {}, at = clock.now) => {
    const s = session({ sessionId: "s1", project: "repo-a", status, statusTs: iso(at), ...over });
    store.putSession(s);
    notifier.observe(s);
    return s;
  };
  const tick = async (ms = 0) => {
    clock.now += ms;
    await notifier.sync();
  };
  return { store, clock, posts, edits, logs, state, afk, notifier, set, tick, channels, remembered };
}

describe("rendering", () => {
  test("reply buttons appear only for eligible statuses and valid session IDs", () => {
    for (const status of ["waiting_for_input", "error", "idle"] as const) expect(renderStatus(session({ sessionId: "s1", status }), true).rows).toEqual([[{ label: "💬 Reply", data: "sb:s:s1:p" }]]);
    expect(decodeCommandAction(renderStatus(session({ sessionId: "s1", status: "idle" }), true).rows[0]![0]!.data)).toEqual({ kind: "reply", id: "s1" });
    for (const status of ["working", "needs_approval", "ended"] as const) expect(renderStatus(session({ sessionId: "s1", status }), true).rows).toEqual([]);
    expect(renderStatus(session({ sessionId: "bad id", status: "idle" }), true).rows).toEqual([]);
    expect(renderStatus(session({ sessionId: "s1", status: "idle" })).rows).toEqual([]);
  });
  test("status instructions reflect whether the reply button is shown", () => {
    const turn = session({ sessionId: "s1", status: "waiting_for_input" });
    const error = session({ sessionId: "s1", status: "error" });
    expect(renderStatus(turn, true).text).toContain("Reply here (button or reply to this message), in its terminal or on the dashboard.");
    expect(renderStatus(turn, false).text).toContain("Reply in its terminal or on the dashboard.");
    expect(renderStatus(error, true).text).toContain("It has stopped: reply here, or carry on in its terminal or on the dashboard.");
    expect(renderStatus(error, false).text).toContain("It has stopped: carry on in its terminal or on the dashboard.");
    expect(renderStatus({ ...turn, sessionId: "bad id" }, true).text).toContain("Reply in its terminal or on the dashboard.");
    expect(renderStatus(session({ sessionId: "s1", status: "idle" }), true).text).toContain("waiting for its first prompt");
  });
  test("Your turn keeps numbered list markers", () => {
    const m = renderStatus(session({ status: "waiting_for_input", lastMessage: "1. Add a guard\n2. [x] Run tests\n- Review" }));
    expect(m.text).toContain("1. Add a guard\n2. Run tests\n• Review");
  });

  test("Your turn: the session, what you asked, and Claude's last message (invisible characters shown, long ones shortened)", () => {
    const m = renderStatus(session({ project: "repo-a", customTitle: "Fix login", status: "waiting_for_input", currentPrompt: "fix the login\nbug please", lastMessage: "Done.‮ Tests pass." }));
    expect(m.text).toStartWith("💬 Your turn · repo-a: Fix login");
    expect(m.text).toContain("You asked: fix the login");
    expect(m.text).toContain("Done.⟨U+202E⟩ Tests pass.");
    expect(m.rows).toEqual([]);
    const long = renderStatus(session({ status: "waiting_for_input", lastMessage: "y".repeat(5000) }));
    expect(long.text.match(/y+/)?.[0].length).toBeLessThan(LAST_MESSAGE_MAX);
    expect(renderStatus(session({ status: "waiting_for_input" })).text).toContain("Claude finished its turn.");
    // Untitled: the heading already shows the prompt, so it isn't repeated.
    const untitled = renderStatus(session({ project: "repo-a", status: "waiting_for_input", currentPrompt: "run the tests" }));
    expect(untitled.text).toStartWith("💬 Your turn · repo-a: run the tests");
    expect(untitled.text).not.toContain("You asked");
  });

  test("readable multiline responses show task and usage totals and keep status behavior", () => {
    const m = renderStatus(session({ status: "waiting_for_input", customTitle: "Title", currentPrompt: "Fix it", lastMessage: "## Done\n- **Fixed** `a.ts`\n- See [docs](https://example.com)", tasks: [{ id: "1", subject: "Fix", done: true }, { id: "2", subject: "Test", done: false }], usage: { costUsd: 1.25, contextPct: 42.6, sampleTs: iso(T0) } }));
    expect(m.text).toContain("Done\n• Fixed a.ts\n• See docs\n\nYou asked: Fix it\nTasks 1/2 · $1.25 · context 43%");
    expect(m.marks?.[0]?.kind).toBe("bold");
    expect(m.silent).toBeUndefined();
    expect(renderStatus(session({ status: "ended" })).silent).toBe(true);
    expect(renderStatus(session({ status: "idle" })).silent).toBe(true);
    expect(renderSummary([], ["error"]).silent).toBe(true);
  });

  test("Error, Ended, Idle and a request only the terminal can answer each say what happened", () => {
    expect(renderStatus(session({ status: "error", lastMessage: "API Error: 529 Overloaded" })).text).toContain("⚠️ Error · repo-a\nAPI Error: 529 Overloaded");
    expect(renderStatus(session({ status: "ended", endReason: "prompt_input_exit" })).text).toStartWith("⏹ Ended · repo-a");
    expect(renderStatus(session({ status: "idle" })).text).toContain("waiting for its first prompt");
    const plan = renderStatus(session({ status: "needs_approval", pendingPermission: { toolName: "ExitPlanMode", summary: "ExitPlanMode", since: iso(T0) } }));
    expect(plan.text).toContain("🔐 Waiting in the terminal");
    expect(plan.text).toContain("Claude has a plan for you to review.");
    expect(renderStatus(session({ status: "needs_approval", pendingPermission: { toolName: "Bash", summary: "Bash: rm -rf dist", since: iso(T0) } })).text).toContain("Bash: rm -rf dist");
  });

  test("close-out lines follow where the session went", () => {
    expect(closedLine(session({ status: "working" }))).toBe("✓ Back to work.");
    expect(closedLine(session({ status: "ended" }))).toBe("⏹ The session ended.");
    expect(closedLine(session({ status: "error" }))).toBe("→ Now: Error.");
    expect(closedLine(undefined)).toBe("No longer waiting.");
  });

  test("the summary names what you'll hear about and what already waits", () => {
    expect(renderSummary([], ["needs_approval", "waiting_for_input", "error"]).text).toBe("🟢 AFK mode is on. You’ll hear here when a session is Needs approval, Your turn or Error.\n\nNothing is waiting for you right now.");
    const waiting = renderSummary([session({ project: "repo-a", status: "waiting_for_input" }), session({ sessionId: "s2", project: "repo-b", status: "needs_approval" })], ["waiting_for_input"]);
    expect(waiting.text).toContain("when a session is Your turn.");
    expect(waiting.text).toContain("• repo-a — Your turn\n• repo-b — Needs approval");
  });
});

describe("sending", () => {
  test("uses the current reply setting at send time and records the posted status", async () => {
    const t = setup();
    const s = t.set("waiting_for_input");
    t.state.replies = true;
    await t.tick();
    expect(t.posts[0]?.rows).toEqual([[{ label: "💬 Reply", data: "sb:s:s1:p" }]]);
    expect(t.remembered).toEqual([{ kind: "telegram", ref: { chat: "7", id: "1" }, id: "s1", statusTs: s.statusTs }]);
    t.set("working", {}, T0 + 1);
    await t.tick(1);
    expect(t.edits[0]?.message.rows).toEqual([]);
  });
  test("nothing while AFK mode is off, for a status you didn't choose, or for an old change (a restart's backfill)", async () => {
    const off = setup({ on: false });
    off.set("waiting_for_input");
    await off.tick();
    expect(off.posts).toEqual([]);
    const unchosen = setup({ notifyOn: ["error"] });
    unchosen.set("waiting_for_input");
    await unchosen.tick();
    expect(unchosen.posts).toEqual([]);
    const stale = setup();
    stale.set("waiting_for_input", {}, T0 - 120_000);
    await stale.tick();
    expect(stale.posts).toEqual([]);
  });

  test("entering a chosen status sends one message, however often the same state is seen", async () => {
    const t = setup();
    const s = t.set("waiting_for_input", { lastMessage: "All done." });
    t.notifier.observe(s);
    await t.tick();
    t.notifier.observe(s);
    await t.tick(1000);
    expect(t.posts.map((p) => p.text.split("\n")[0])).toEqual(["💬 Your turn · repo-a"]);
    expect(t.logs.at(-1)).toContain("told Telegram s1 is Your turn");
  });

  test("when the session moves on, the message is edited to say so and loses nothing else", async () => {
    const t = setup();
    t.set("waiting_for_input");
    await t.tick();
    t.set("working", {}, T0 + 5000);
    await t.tick(5000);
    expect(t.edits).toHaveLength(1);
    expect(t.edits[0]?.ref).toEqual({ chat: "7", id: "1" });
    expect(t.edits[0]?.message.text).toStartWith(t.posts[0]!.text);
    expect(t.edits[0]?.message.text).toEndWith("✓ Back to work.");
    expect(t.edits[0]?.message.marks).toEqual(t.posts[0]?.marks);
    t.set("waiting_for_input", {}, T0 + 6000);
    await t.tick(1000);
    expect(t.edits).toHaveLength(1);
  });

  test("Needs approval with a request the relay sends: no second message", async () => {
    const t = setup();
    t.store.putApproval({ id: "0123456789abcdef", sessionId: "s1", toolName: "Bash", summary: "Bash: ls", input: { command: "ls" }, createdAt: iso(T0), waitUntil: iso(T0 + 600_000) });
    t.set("needs_approval");
    await t.tick(APPROVAL_GRACE_MS);
    expect(t.posts).toEqual([]);
  });

  test("a pending plan review suppresses the terminal-only status message", async () => {
    const t = setup();
    t.store.putApproval({ id: "0123456789abcdef", sessionId: "s1", toolName: "ExitPlanMode", summary: "Plan review", input: { plan: "Plan" }, createdAt: iso(T0), waitUntil: iso(T0 + 600_000) });
    t.set("needs_approval", { pendingPermission: { toolName: "ExitPlanMode", summary: "Plan review", since: iso(T0) } });
    await t.tick(APPROVAL_GRACE_MS);
    expect(t.posts).toEqual([]);
  });

  test("Needs approval with nothing to answer remotely: 'waiting in the terminal', after the grace", async () => {
    const t = setup();
    t.set("needs_approval", { pendingPermission: { toolName: "ExitPlanMode", summary: "ExitPlanMode", since: iso(T0) } });
    await t.tick(APPROVAL_GRACE_MS - 1);
    expect(t.posts).toEqual([]);
    await t.tick(1);
    expect(t.posts[0]?.text).toContain("Claude has a plan for you to review.");
  });

  test("a request answered within the grace sends nothing", async () => {
    const t = setup();
    t.set("needs_approval");
    t.set("working", {}, T0 + 1000);
    await t.tick(APPROVAL_GRACE_MS);
    expect(t.posts).toEqual([]);
  });

  test("a session flapping between statuses gets at most one message per MIN_GAP_MS; a state that passed meanwhile is dropped", async () => {
    const t = setup();
    t.set("waiting_for_input");
    await t.tick();
    t.set("working", {}, T0 + 5000);
    t.set("waiting_for_input", {}, T0 + 10_000);
    await t.tick(10_000);
    expect(t.posts).toHaveLength(1);
    t.clock.now = T0 + MIN_GAP_MS;
    await t.tick();
    expect(t.posts).toHaveLength(2);
    t.set("working", {}, T0 + MIN_GAP_MS + 1000);
    t.set("error", { lastMessage: "API Error" }, T0 + MIN_GAP_MS + 2000);
    t.set("working", {}, T0 + MIN_GAP_MS + 3000);
    t.clock.now = T0 + 2 * MIN_GAP_MS + 1;
    await t.tick();
    expect(t.posts).toHaveLength(2);
  });

  test("Ended, when chosen, closes out the open message and sends its own, which never needs closing", async () => {
    const t = setup({ notifyOn: ["waiting_for_input", "ended"] });
    t.set("waiting_for_input");
    await t.tick();
    t.clock.now = T0 + MIN_GAP_MS;
    t.set("ended", { endReason: "prompt_input_exit" });
    await t.tick();
    expect(t.edits[0]?.message.text).toEndWith("⏹ The session ended.");
    expect(t.posts.at(-1)?.text).toStartWith("⏹ Ended · repo-a");
    const edits = t.edits.length;
    t.set("idle", {}, t.clock.now + 1000);
    await t.tick(1000);
    expect(t.edits).toHaveLength(edits);
  });

  test("a message that couldn't be sent is retried after RETRY_MS while the status lasts, logged once", async () => {
    const t = setup();
    t.state.failPosts = true;
    t.set("error", { lastMessage: "boom" });
    await t.tick();
    await t.tick(RETRY_MS - 1);
    t.state.failPosts = false;
    await t.tick();
    expect(t.posts).toEqual([]);
    await t.tick(1);
    expect(t.posts).toHaveLength(1);
    expect(t.logs.filter((l) => l.includes("couldn’t tell"))).toHaveLength(1);
  });

  test("turning AFK mode off drops what wasn't sent yet, but sent messages still close out; turning it back on sends only the summary", async () => {
    const t = setup();
    t.set("waiting_for_input");
    await t.tick();
    t.set("error", { lastMessage: "API Error" }, T0 + 5000);
    t.afk.on = false;
    await t.tick(5000);
    expect(t.edits.at(-1)?.message.text).toEndWith("→ Now: Error.");
    t.afk.on = true;
    t.clock.now = T0 + 2 * MIN_GAP_MS;
    await t.tick();
    expect(t.posts).toHaveLength(2);
    expect(t.posts[1]?.text).toStartWith("🟢 AFK mode is on.");
    expect(t.posts[1]?.text).toContain("• repo-a — Error");
  });
});

describe("the AFK summary", () => {
  test("switching the active app sends one summary to the new app", async () => {
    const t = setup();
    await t.tick();
    t.afk.channel = "slack";
    await t.tick();
    await t.tick();
    expect(t.channels).toEqual(["slack"]);
    expect(t.posts).toHaveLength(1);
    expect(t.posts[0]?.text).toStartWith("🟢 AFK mode is on");
  });

  test("turning AFK mode on sends one summary of what already waits; a start with it already on doesn't", async () => {
    const t = setup({ on: false });
    t.store.putSession(session({ sessionId: "a", project: "repo-a", status: "waiting_for_input", statusTs: iso(T0) }));
    t.store.putSession(session({ sessionId: "b", project: "repo-b", status: "working", statusTs: iso(T0) }));
    t.store.putSession(session({ sessionId: "c", project: "repo-c", status: "ended", statusTs: iso(T0), endedAt: iso(T0) }));
    await t.tick();
    expect(t.posts).toEqual([]);
    t.afk.on = true;
    await t.tick();
    await t.tick();
    expect(t.posts).toHaveLength(1);
    expect(t.posts[0]?.text).toContain("Waiting for you now:\n• repo-a — Your turn");
    expect(t.posts[0]?.text).not.toContain("repo-b");
    expect(t.posts[0]?.text).not.toContain("repo-c");
    const already = setup();
    await already.tick();
    expect(already.posts).toEqual([]);
  });
});
