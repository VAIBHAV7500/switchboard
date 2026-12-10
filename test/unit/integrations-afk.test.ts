import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Approval, ChannelKind, SessionStatus } from "../../src/core/types";
import { createStore, migrate, openDb, type Store } from "../../src/server/db";
import { createAfkRelay, POST_RETRY_MS } from "../../src/server/integrations/afk";
import type { ApprovalReplyTarget } from "../../src/server/integrations/reply";
import type { Channel, MessageRef, OutMessage, Press } from "../../src/server/integrations/channel";
import { decodeAction, encodeAction, type PressAction } from "../../src/server/integrations/message";
import { session, tmp } from "../helpers";

const T0 = Date.parse("2026-11-29T10:00:00.000Z");
const ID = "0123456789abcdef";
const ID2 = "fedcba9876543210";

const approval = (over: Partial<Approval> = {}): Approval => ({
  id: ID,
  sessionId: "sess-0001",
  toolName: "Bash",
  summary: "Bash: npm test",
  input: { command: "npm test" },
  createdAt: new Date(T0).toISOString(),
  waitUntil: new Date(T0 + 600_000).toISOString(),
  ...over,
});

const questions = [
  { question: "Which database?", multiSelect: false, options: [{ label: "Postgres" }, { label: "SQLite" }] },
  { question: "Which checks?", multiSelect: true, options: [{ label: "Lint" }, { label: "Types" }, { label: "Tests" }] },
];

/** A fake chat app: records posts and edits; `failPosts` makes posts throw; `hold` keeps the next post pending. */
function fakeChannel(kind: ChannelKind = "telegram") {
  const posts: OutMessage[] = [];
  const edits: { ref: MessageRef; message: OutMessage }[] = [];
  const prompts: Array<Parameters<NonNullable<Channel["ask"]>>[0]> = [];
  const state = { failPosts: false, hold: undefined as Promise<void> | undefined };
  const channel: Channel = {
    kind,
    async post(message) {
      if (state.failPosts) throw new Error("network down");
      if (state.hold) await state.hold;
      posts.push(message);
      return { chat: "7", id: String(posts.length) };
    },
    async ask(prompt) { prompts.push(prompt); return { chat: "7", id: `prompt-${prompts.length}` }; },
    async edit(ref, message) {
      edits.push({ ref, message });
    },
  };
  return { channel, posts, edits, state, prompts };
}

function setup(opts: { afk?: boolean; channel?: ChannelKind | null; text?: boolean } = {}) {
  const db = openDb(join(tmp(), "sb.db"));
  migrate(db);
  const store: Store = createStore(db);
  store.putSession(session({ project: "repo-a" }));
  const dir = join(tmp(), "approvals");
  const fake = fakeChannel();
  const afk = { on: opts.afk ?? true, channel: opts.channel === undefined ? ("telegram" as ChannelKind) : opts.channel, notifyOn: ["needs_approval", "waiting_for_input", "error"] as SessionStatus[] };
  const clock = { now: T0 + 1000 };
  const published: Approval[] = [];
  const textState = { enabled: opts.text ?? false };
  const targets: ApprovalReplyTarget[] = [];
  const logs: string[] = [];
  const relay = createAfkRelay({
    store,
    approvalsDir: dir,
    afk: () => afk,
    channel: (kind) => (kind === "telegram" ? fake.channel : undefined),
    publish: (a) => published.push(a),
    log: (m) => logs.push(m),
    now: () => clock.now,
    render: { timeText: () => "10:10" },
    textGate: () => textState.enabled ? undefined : "Replying from chat is off.",
    rememberText: (_kind, _ref, target) => targets.push(target),
  });
  const decision = (id = ID) => {
    const path = join(dir, `${id}.json`);
    return existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as unknown) : undefined;
  };
  return { store, dir, fake, afk, clock, published, logs, relay, decision, textState, targets };
}

/** A press on the message `ref`, recording what `done` was told. */
function press(id: string, action: PressAction, ref: MessageRef = { chat: "7", id: "1" }) {
  const notes: (string | undefined)[] = [];
  const p: Press = { data: encodeAction(id, action), ref, done: (note) => notes.push(note) };
  return { p, notes };
}

describe("sending", () => {
  test("nothing is sent while AFK mode is off, or without a channel", async () => {
    for (const opts of [{ afk: false }, { channel: null }]) {
      const t = setup(opts);
      t.store.putApproval(approval());
      await t.relay.sync();
      expect(t.fake.posts).toEqual([]);
    }
  });

  test("each waiting request is sent once, however often (and however concurrently) it syncs", async () => {
    const t = setup();
    t.store.putApproval(approval());
    t.store.putApproval(approval({ id: ID2, summary: "Write: a.ts" }));
    await Promise.all([t.relay.sync(), t.relay.sync(), t.relay.sync()]);
    await t.relay.sync();
    expect(t.fake.posts).toHaveLength(2);
    expect(t.fake.posts[0]?.text).toContain("Needs approval · repo-a");
    expect(t.fake.posts[0]?.rows[0]?.map((b) => b.label)).toEqual(["Approve", "Deny"]);
    expect(t.relay.tracked().sort()).toEqual([ID, ID2].sort());
    expect(t.logs.filter((l) => l.includes("(AFK mode)"))).toHaveLength(2);
  });

  test("with Needs approval unchosen, requests aren't sent (the one list governs them too)", async () => {
    const t = setup();
    t.afk.notifyOn = ["waiting_for_input"];
    t.store.putApproval(approval());
    await t.relay.sync();
    expect(t.fake.posts).toEqual([]);
    t.afk.notifyOn = ["needs_approval"];
    await t.relay.sync();
    expect(t.fake.posts).toHaveLength(1);
  });

  test("turning AFK mode on later sends what is already waiting", async () => {
    const t = setup({ afk: false });
    t.store.putApproval(approval());
    await t.relay.sync();
    expect(t.fake.posts).toHaveLength(0);
    t.afk.on = true;
    await t.relay.sync();
    expect(t.fake.posts).toHaveLength(1);
  });

  test("a request about to stop waiting isn't sent", async () => {
    const t = setup();
    t.store.putApproval(approval({ waitUntil: new Date(T0 + 2500).toISOString() }));
    await t.relay.sync();
    expect(t.fake.posts).toEqual([]);
  });

  test("a request too large to show is sent without buttons, so you know it waits", async () => {
    const t = setup();
    t.store.putApproval(approval({ inputDropped: true, input: null }));
    await t.relay.sync();
    expect(t.fake.posts[0]?.rows).toEqual([]);
    expect(t.fake.posts[0]?.text).toContain("answer it in the terminal");
  });

  test("a failed send is retried after POST_RETRY_MS, not before, and logged once", async () => {
    const t = setup();
    t.store.putApproval(approval());
    t.fake.state.failPosts = true;
    await t.relay.sync();
    t.clock.now += POST_RETRY_MS - 1;
    await t.relay.sync();
    t.fake.state.failPosts = false;
    await t.relay.sync();
    expect(t.fake.posts).toHaveLength(0);
    t.clock.now += 1;
    await t.relay.sync();
    expect(t.fake.posts).toHaveLength(1);
    expect(t.logs.filter((l) => l.includes("couldn’t send"))).toHaveLength(1);
  });
});

describe("closing out", () => {
  test("a request answered in the terminal gets its message edited to say so", async () => {
    const t = setup();
    t.store.putApproval(approval());
    await t.relay.sync();
    t.store.resolveApproval(ID, { decidedVia: "terminal", decidedAt: new Date(T0 + 5000).toISOString() });
    await t.relay.sync();
    expect(t.fake.edits).toHaveLength(1);
    expect(t.fake.edits[0]?.ref).toEqual({ chat: "7", id: "1" });
    expect(t.fake.edits[0]?.message).toMatchObject({ rows: [] });
    expect(t.fake.edits[0]?.message.text).toEndWith("Answered in the terminal.");
    expect(t.relay.tracked()).toEqual([]);
  });

  test("answered while its message was being sent: closed out as soon as it is sent", async () => {
    const t = setup();
    t.store.putApproval(approval());
    let release!: () => void;
    t.fake.state.hold = new Promise((r) => (release = r));
    const syncing = t.relay.sync();
    await Bun.sleep(1);
    t.store.resolveApproval(ID, { decidedVia: "web", outcome: "allow", decidedAt: new Date(T0 + 2000).toISOString() });
    release();
    await syncing;
    expect(t.fake.edits.at(-1)?.message.text).toEndWith("✅ Approved on the dashboard.");
    expect(t.relay.tracked()).toEqual([]);
  });

  test("closed-out messages stay updated after AFK mode is turned off", async () => {
    const t = setup();
    t.store.putApproval(approval());
    await t.relay.sync();
    t.afk.on = false;
    t.store.resolveApproval(ID, { decidedVia: "expired", decidedAt: new Date(T0 + 700_000).toISOString() });
    await t.relay.sync();
    expect(t.fake.edits[0]?.message.text).toEndWith("No longer waiting here: answer it in the terminal.");
  });
});

describe("button presses", () => {
  test("Approve delivers an allow to the waiting hook, records it as answered from Telegram, tells dashboards, and closes the message", async () => {
    const t = setup();
    t.store.putApproval(approval());
    await t.relay.sync();
    const { p, notes } = press(ID, { kind: "allow" });
    await t.relay.handlePress("telegram", p);
    expect(t.decision()).toEqual({ behavior: "allow" });
    expect(t.store.getApproval(ID)).toMatchObject({ decidedVia: "telegram", outcome: "allow" });
    expect(t.published.map((a) => a.id)).toEqual([ID]);
    expect(t.fake.edits.at(-1)?.message.text).toEndWith("✅ Approved from Telegram.");
    expect(notes).toEqual(["Approved"]);
    expect(t.relay.tracked()).toEqual([]);
    expect(t.logs.at(-1)).toContain('approved "Bash: npm test" for sess-0001 from Telegram');
  });

  test("Deny delivers a deny", async () => {
    const t = setup();
    t.store.putApproval(approval());
    const { p, notes } = press(ID, { kind: "deny" });
    await t.relay.handlePress("telegram", p);
    expect(t.decision()).toEqual({ behavior: "deny" });
    expect(t.store.getApproval(ID)).toMatchObject({ decidedVia: "telegram", outcome: "deny" });
    expect(notes).toEqual(["Denied"]);
  });

  test("Claude's questions: one at a time, multi-choice toggles until Done, then the answers go to the hook", async () => {
    const t = setup();
    t.store.putApproval(approval({ toolName: "AskUserQuestion", summary: "AskUserQuestion", input: { questions } }));
    await t.relay.sync();
    const first = press(ID, { kind: "pick", q: 0, o: 1 });
    await t.relay.handlePress("telegram", first.p);
    expect(t.decision()).toBeUndefined();
    expect(t.fake.edits.at(-1)?.message.text).toContain("Question 2 of 2");
    expect(t.fake.edits.at(-1)?.message.text).toContain("✓ Which database? → SQLite");
    for (const o of [2, 0]) await t.relay.handlePress("telegram", press(ID, { kind: "pick", q: 1, o }).p);
    expect(t.fake.edits.at(-1)?.message.rows.map((r) => r.map((b) => b.label))).toEqual([["✓ Lint"], ["Types"], ["✓ Tests"], ["Done", "Decline"]]);
    const done = press(ID, { kind: "done", q: 1 });
    await t.relay.handlePress("telegram", done.p);
    expect(t.decision()).toEqual({ behavior: "allow", answers: ["SQLite", "Lint, Tests"] });
    expect(t.store.getApproval(ID)).toMatchObject({ decidedVia: "telegram", outcome: "answered" });
    expect(t.fake.edits.at(-1)?.message.text).toContain("✓ Which checks? → Lint, Tests");
    expect(done.notes).toEqual(["Answers sent"]);
    expect(first.notes).toEqual([undefined]);
  });

  test("a press out of turn is refused with a reason and changes nothing", async () => {
    const t = setup();
    t.store.putApproval(approval({ toolName: "AskUserQuestion", summary: "AskUserQuestion", input: { questions } }));
    const early = press(ID, { kind: "done", q: 1 });
    await t.relay.handlePress("telegram", early.p);
    expect(early.notes).toEqual(["Answer the earlier question first."]);
    expect(t.decision()).toBeUndefined();
  });

  test("Decline on a question tells Claude no", async () => {
    const t = setup();
    t.store.putApproval(approval({ toolName: "AskUserQuestion", summary: "AskUserQuestion", input: { questions } }));
    await t.relay.handlePress("telegram", press(ID, { kind: "deny" }).p);
    expect(t.decision()).toEqual({ behavior: "deny" });
  });

  test("a press on a request already answered elsewhere says so and closes the message", async () => {
    const t = setup();
    t.store.putApproval(approval());
    t.store.resolveApproval(ID, { decidedVia: "terminal", decidedAt: new Date(T0 + 2000).toISOString() });
    const { p, notes } = press(ID, { kind: "allow" });
    await t.relay.handlePress("telegram", p);
    expect(notes).toEqual(["Already answered."]);
    expect(t.decision()).toBeUndefined();
    expect(t.fake.edits.at(-1)?.message.text).toEndWith("Answered in the terminal.");
  });

  test("a press too close to the hook's deadline is refused: the message loses its buttons and says why", async () => {
    const t = setup();
    t.store.putApproval(approval());
    await t.relay.sync();
    t.clock.now = T0 + 599_000;
    const { p, notes } = press(ID, { kind: "allow" });
    await t.relay.handlePress("telegram", p);
    expect(t.decision()).toBeUndefined();
    expect(notes[0]).toContain("no longer waiting");
    expect(t.fake.edits.at(-1)?.message.rows).toEqual([]);
    expect(t.fake.edits.at(-1)?.message.text).toContain("⚠️ Couldn’t answer:");
    expect(t.relay.tracked()).toEqual([ID]);
  });

  test("a press on a message sent before a restart still works, and edits that message", async () => {
    const t = setup();
    t.store.putApproval(approval());
    const { p } = press(ID, { kind: "allow" }, { chat: "7", id: "42" });
    await t.relay.handlePress("telegram", p);
    expect(t.decision()).toEqual({ behavior: "allow" });
    expect(t.fake.edits.at(-1)?.ref).toEqual({ chat: "7", id: "42" });
  });

  test("buttons that aren't Switchboard's, or for a request that's gone, are answered with a reason", async () => {
    const t = setup();
    const notes: (string | undefined)[] = [];
    await t.relay.handlePress("telegram", { data: "hello", ref: { chat: "7", id: "1" }, done: (n) => notes.push(n) });
    await t.relay.handlePress("telegram", { data: encodeAction(ID2, { kind: "allow" }), ref: { chat: "7", id: "1" }, done: (n) => notes.push(n) });
    expect(notes).toEqual(["That button isn’t Switchboard’s.", "That request is gone."]);
    expect(decodeAction("hello")).toBeUndefined();
  });

  test("a press that fails unexpectedly is logged and still answered, never thrown", async () => {
    const t = setup();
    t.store.putApproval(approval());
    const broken = { ...t.store, getApproval: () => { throw new Error("database is closed"); } };
    const relay = createAfkRelay({ store: broken, approvalsDir: t.dir, afk: () => t.afk, channel: () => t.fake.channel, publish: () => {}, textGate: () => "Replying from chat is off.", rememberText: () => {}, log: (m) => t.logs.push(m) });
    const { p, notes } = press(ID, { kind: "allow" });
    await relay.handlePress("telegram", p);
    expect(notes).toEqual(["Something went wrong; answer on the dashboard or in the terminal."]);
    expect(t.logs.at(-1)).toContain("a Telegram button press failed: database is closed");
  });
});


describe("enhanced approval actions", () => {
  test("suggestion is sent as a session rule and retained in settled detail", async () => {
    const t = setup();
    const suggestion = { type: "addRules" as const, behavior: "allow" as const, destination: "projectSettings", rules: [{ toolName: "Bash", ruleContent: "npm test" }] };
    t.store.putApproval(approval({ caps: ["permissions"], suggestions: [suggestion] }));
    await t.relay.sync();
    const action = press(ID, { kind: "suggestion", index: 0 });
    await t.relay.handlePress("telegram", action.p);
    const sessionSuggestion = { ...suggestion, destination: "session" };
    expect(t.decision()).toEqual({ behavior: "allow", permissions: [sessionSuggestion] });
    expect(t.store.getApproval(ID)?.decisionDetail).toEqual({ suggestion: sessionSuggestion });
    expect(action.notes).toEqual(["Approved"]);
  });

  test("plan actions persist mode and denial", async () => {
    for (const [action, mode] of [["plan-approve", "default"], ["plan-accept-edits", "acceptEdits"]] as const) {
      const t = setup();
      t.store.putApproval(approval({ toolName: "ExitPlanMode", input: { plan: "Plan contents" }, caps: ["plan", "permissions"] }));
      await t.relay.sync();
      const p = press(ID, { kind: action });
      await t.relay.handlePress("telegram", p.p);
      expect(t.decision()).toEqual({ behavior: "allow", permissions: [{ type: "setMode", mode, destination: "session" }] });
      expect(t.store.getApproval(ID)?.decisionDetail).toEqual({ mode });
      expect(p.notes).toEqual(["Approved"]);
    }
    const t = setup();
    t.store.putApproval(approval({ toolName: "ExitPlanMode", input: { plan: "Plan contents" }, caps: ["plan"] }));
    await t.relay.sync();
    await t.relay.handlePress("telegram", press(ID, { kind: "plan-deny" }).p);
    expect(t.decision()).toMatchObject({ behavior: "deny", message: expect.any(String) });
    expect(t.store.getApproval(ID)?.outcome).toBe("deny");
  });

  test("deny note prompt and delivery obey gate, accept command prefixes, persist and settle once", async () => {
    const t = setup();
    t.store.putApproval(approval({ caps: ["deny_message"] }));
    await t.relay.sync();
    const blocked = press(ID, { kind: "note" });
    await t.relay.handlePress("telegram", blocked.p);
    expect(blocked.notes).toEqual(["Replying from chat is off."]);
    expect(t.fake.prompts).toHaveLength(0);
    t.textState.enabled = true;
    const requested = press(ID, { kind: "note" });
    await t.relay.handlePress("telegram", requested.p);
    expect(requested.notes).toEqual([undefined]);
    expect(t.fake.prompts[0]).toMatchObject({ maxLength: 2000, title: "Deny with a note" });
    expect(t.targets).toEqual([{ type: "approval", approvalId: ID, purpose: "deny_note" }]);
    t.textState.enabled = false;
    await t.relay.handleText("telegram", t.targets[0]!, "/change this");
    expect(t.decision()).toBeUndefined();
    t.textState.enabled = true;
    await t.relay.handleText("telegram", t.targets[0]!, "/change this");
    expect(t.decision()).toEqual({ behavior: "deny", message: "/change this" });
    expect(t.store.getApproval(ID)?.decisionDetail).toEqual({ message: "/change this" });
    await t.relay.handleText("telegram", t.targets[0]!, "again");
    expect(t.published).toHaveLength(1);
    expect(t.fake.posts.at(-1)?.text).toContain("no longer waiting");
  });


  test("plan note asks for changes and delivers a custom denial", async () => {
    const t = setup({ text: true });
    t.store.putApproval(approval({ toolName: "ExitPlanMode", input: { plan: "Plan contents" }, caps: ["plan", "deny_message"] }));
    await t.relay.sync();
    const p = press(ID, { kind: "note" });
    await t.relay.handlePress("telegram", p.p);
    expect(p.notes).toEqual([undefined]);
    expect(t.fake.prompts[0]).toMatchObject({ title: "Keep planning", maxLength: 2000 });
    expect(t.targets[0]).toEqual({ type: "approval", approvalId: ID, purpose: "plan_note" });
    await t.relay.handleText("telegram", t.targets[0]!, "Add tests");
    expect(t.decision()).toEqual({ behavior: "deny", message: "Add tests" });
    expect(t.store.getApproval(ID)?.decisionDetail).toEqual({ message: "Add tests" });
  });
  test("single and multi Other answers advance, preserve prefix text, and complete once", async () => {
    const t = setup({ text: true });
    t.store.putApproval(approval({ toolName: "AskUserQuestion", input: { questions } }));
    await t.relay.sync();
    const first = press(ID, { kind: "text", q: 0 });
    await t.relay.handlePress("telegram", first.p);
    expect(first.notes).toEqual([undefined]);
    expect(t.fake.prompts[0]).toMatchObject({ maxLength: 1000, title: "Your answer" });
    await t.relay.handleText("telegram", t.targets[0]!, "#my-db");
    expect(t.decision()).toBeUndefined();
    await t.relay.handlePress("telegram", press(ID, { kind: "pick", q: 1, o: 0 }).p);
    const other = press(ID, { kind: "text", q: 1 });
    await t.relay.handlePress("telegram", other.p);
    expect(other.notes).toEqual([undefined]);
    await t.relay.handleText("telegram", t.targets[1]!, "!extra");
    expect(t.decision()).toEqual({ behavior: "allow", answers: ["#my-db", "Lint, !extra"] });
    expect(t.store.getApproval(ID)?.decisionDetail).toEqual({ answers: ["#my-db", "Lint, !extra"] });
    const late = press(ID, { kind: "done", q: 1 });
    await t.relay.handlePress("telegram", late.p);
    expect(late.notes).toEqual(["Already answered."]);
    expect(t.published).toHaveLength(1);
  });
});


test("failed final answer delivery restores question controls and permits retry", async () => {
  for (const useText of [false, true]) {
    const t = setup({ text: true });
    t.store.putApproval(approval({ toolName: "AskUserQuestion", input: { questions: [questions[0]] } }));
    await t.relay.sync();
    writeFileSync(t.dir, "blocks directory creation");
    if (useText) {
      await t.relay.handlePress("telegram", press(ID, { kind: "text", q: 0 }).p);
      await t.relay.handleText("telegram", t.targets[0]!, "Custom");
    } else {
      const first = press(ID, { kind: "pick", q: 0, o: 0 });
      await t.relay.handlePress("telegram", first.p);
      expect(first.notes).toHaveLength(1);
      expect(first.notes[0]).toContain("could not deliver");
    }
    expect(t.store.getApproval(ID)?.decidedVia).toBeUndefined();
    expect(t.fake.edits.at(-1)?.message.text).toContain("Couldn’t answer");
    expect(t.fake.edits.at(-1)?.message.rows.flat().map((button) => button.label)).toContain("Postgres");
    rmSync(t.dir);
    const retry = press(ID, { kind: "pick", q: 0, o: 0 });
    await t.relay.handlePress("telegram", retry.p);
    expect(retry.notes).toEqual(["Answers sent"]);
    expect(t.decision()).toEqual({ behavior: "allow", answers: ["Postgres"] });
  }
});
