import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type { ChannelKind } from "../../src/core/types";
import type { MessageRef, Press } from "../../src/server/integrations/channel";
import { readCredentials, writeCredentials } from "../../src/server/integrations/credentials";
import { CONNECTED_TEXT, createIntegrations, NOT_YOURS, PAIRING_EXPIRED, sharedSlackText, slackCheckedText, telegramCheckedText, TEST_TEXT, type Integrations } from "../../src/server/integrations/manager";
import { encodeReplyTarget } from "../../src/server/integrations/reply";
import type { SocketLike } from "../../src/server/integrations/slack";
import { tmp } from "../helpers";

const TG_TOKEN = "123456789:FAKE_TOKEN_FOR_TESTS_ONLY_1234567890";
const SLACK = { botToken: "xoxb-1111-2222-abcdef", appToken: "xapp-1-A1-3333-abcdef", userId: "U0123ABCD" };

class FakeSocket implements SocketLike {
  sent: unknown[] = [];
  closed = false;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  /** How many connections Slack's hello reports (each socket says hello by itself, as Slack does). */
  static connections = 1;
  constructor(readonly url: string) {
    queueMicrotask(() => this.deliver({ type: "hello", num_connections: FakeSocket.connections, connection_info: { app_id: "A1" } }));
  }
  send(data: string) {
    this.sent.push(JSON.parse(data));
  }
  close() {
    if (this.closed) return;
    this.closed = true;
    queueMicrotask(() => this.onclose?.());
  }
  deliver(msg: unknown) {
    this.onmessage?.({ data: JSON.stringify(msg) });
  }
}

/** Fake Telegram (http://tg) and Slack (http://slack) APIs in one fetch. */
function fakeApis() {
  const calls: { api: "tg" | "slack"; method: string; body: Record<string, unknown> }[] = [];
  const updates: unknown[] = [];
  let nextUpdate = 1;
  const fail: Record<string, string> = {};
  const doFetch = (async (url: string | URL | Request, init?: RequestInit) => {
    const u = new URL(String(url));
    if (u.pathname.startsWith("/respond/")) {
      calls.push({ api: "slack", method: "respond", body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown> });
      return new Response("ok");
    }
    const api = u.host === "tg" ? "tg" : "slack";
    const method = u.pathname.split("/").pop() ?? "";
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    calls.push({ api, method, body });
    const failure = fail[`${api}.${method}`];
    if (api === "tg") {
      if (failure) return Response.json({ ok: false, description: failure });
      if (method === "getMe") return Response.json({ ok: true, result: { username: "sb_bot" } });
      if (method === "getUpdates") return Response.json({ ok: true, result: updates.splice(0) });
      if (method === "sendMessage") return Response.json({ ok: true, result: { message_id: 50 } });
      return Response.json({ ok: true, result: true });
    }
    if (failure) return Response.json({ ok: false, error: failure });
    if (method === "auth.test") return Response.json({ ok: true, team: "Acme" });
    if (method === "apps.connections.open") return Response.json({ ok: true, url: "wss://slack/socket" });
    if (method === "conversations.open") return Response.json({ ok: true, channel: { id: "D1" } });
    if (method === "chat.postMessage") return Response.json({ ok: true, channel: "D1", ts: "1.1" });
    return Response.json({ ok: true });
  }) as unknown as typeof fetch;
  const queue = (update: Record<string, unknown>) => updates.push({ update_id: nextUpdate++, ...update });
  return { calls, fail, fetch: doFetch, queue };
}

const startMsg = (code: string, chat = { id: 7, type: "private" }, from = 7) => ({ message: { message_id: 1, text: `/start ${code}`, from: { id: from }, chat } });
const pressMsg = (data: string, from = 7, chat = 7) => ({ callback_query: { id: `q${from}`, data, from: { id: from }, message: { message_id: 50, chat: { id: chat } } } });

async function until(fn: () => boolean, ms = 2000): Promise<void> {
  const end = Date.now() + ms;
  while (!fn()) {
    if (Date.now() > end) throw new Error("timed out");
    await Bun.sleep(2);
  }
}

let current: Integrations | undefined;
afterEach(() => current?.stop());

function setup(over: { path?: string; pairingMs?: number; now?: () => number; connections?: number } = {}) {
  FakeSocket.connections = over.connections ?? 1;
  const apis = fakeApis();
  const presses: { kind: ChannelKind; press: Press }[] = [];
  const texts: { kind: ChannelKind; text: string; context?: { replyTo?: MessageRef } }[] = [];
  const replies: unknown[] = [];
  const sockets: FakeSocket[] = [];
  const path = over.path ?? join(tmp(), "integrations.json");
  const integrations = createIntegrations({
    path,
    onPress: (kind, press) => presses.push({ kind, press }),
    onText: (kind, text, context) => texts.push({ kind, text, ...(context ? { context } : {}) }),
    onReplySubmit: (kind, target, text) => replies.push({ kind, target, text }),
    fetch: apis.fetch,
    telegramApiBase: "http://tg",
    slackApiBase: "http://slack",
    socket: (url) => {
      const s = new FakeSocket(url);
      sockets.push(s);
      return s;
    },
    retryMs: 5,
    ...(over.pairingMs !== undefined ? { pairingMs: over.pairingMs } : {}),
    ...(over.now ? { now: over.now } : {}),
  });
  current = integrations;
  const status = (kind: ChannelKind) => integrations.status().find((s) => s.kind === kind)!;
  /** Switchboard's own Socket Mode connection (probes close at once). */
  const live = () => sockets.filter((s) => !s.closed);
  return { apis, presses, texts, replies, sockets, live, path, integrations, status };
}

/** Connects Telegram and presses Start with the right code. */
async function pairTelegram(t: ReturnType<typeof setup>) {
  expect(await t.integrations.connect("telegram", { botToken: TG_TOKEN })).toEqual({ ok: true });
  const code = t.status("telegram").pairLink!.split("start=")[1]!;
  t.apis.queue(startMsg(code));
  await until(() => t.status("telegram").state === "connected");
  return code;
}

describe("integrations", () => {
  test("nothing is connected at first; unknown apps are 404", async () => {
    const { integrations } = setup();
    expect(integrations.status()).toEqual([
      { kind: "slack", state: "disconnected" },
      { kind: "telegram", state: "disconnected" },
    ]);
    expect(integrations.connected()).toEqual([]);
    expect(await integrations.connect("whatsapp", {})).toMatchObject({ ok: false, status: 404 });
    expect(integrations.disconnect("jira")).toMatchObject({ ok: false, status: 404 });
  });
});

describe("Telegram", () => {
  test("a malformed token is refused before asking Telegram; one Telegram refuses says why", async () => {
    const t = setup();
    expect(await t.integrations.connect("telegram", { botToken: "nope" })).toMatchObject({ ok: false, status: 400 });
    expect(t.apis.calls).toEqual([]);
    t.apis.fail["tg.getMe"] = "Unauthorized";
    expect(await t.integrations.connect("telegram", { botToken: TG_TOKEN })).toEqual({ ok: false, status: 502, error: "Telegram refused the token: Unauthorized" });
    expect(t.status("telegram").state).toBe("disconnected");
  });

  test("connecting gives a pairing link with a fresh secret code; the token never appears in the status", async () => {
    const t = setup();
    expect(await t.integrations.connect("telegram", { botToken: ` ${TG_TOKEN} ` })).toEqual({ ok: true });
    const s = t.status("telegram");
    expect(s).toMatchObject({ state: "pairing", account: "@sb_bot" });
    expect(s.pairLink).toMatch(/^https:\/\/t\.me\/sb_bot\?start=[0-9a-f]{32}$/);
    expect(JSON.stringify(t.integrations.status())).not.toContain(TG_TOKEN);
    expect(t.integrations.connected()).toEqual([]);
  });

  test("Start with the right code in a private chat pairs: saved (0600), confirmed in the chat, and connected", async () => {
    const t = setup();
    await pairTelegram(t);
    expect(t.status("telegram")).toEqual({ kind: "telegram", state: "connected", account: "@sb_bot" });
    expect(readCredentials(t.path).telegram).toEqual({ botToken: TG_TOKEN, botUsername: "sb_bot", chatId: 7, userId: 7 });
    expect(statSync(t.path).mode & 0o777).toBe(0o600);
    await until(() => t.apis.calls.some((c) => c.method === "sendMessage"));
    expect(t.apis.calls.find((c) => c.method === "sendMessage")?.body).toEqual({ chat_id: 7, text: CONNECTED_TEXT });
    expect(t.integrations.connected()).toEqual(["telegram"]);
  });

  test("a wrong code, a group chat, or a link used after it ran out doesn't pair", async () => {
    let clock = 1_000;
    const t = setup({ now: () => clock });
    await t.integrations.connect("telegram", { botToken: TG_TOKEN });
    const code = t.status("telegram").pairLink!.split("start=")[1]!;
    t.apis.queue(startMsg("0".repeat(32)));
    t.apis.queue(startMsg(code, { id: -100, type: "group" }));
    await until(() => t.apis.calls.filter((c) => c.method === "getUpdates").length >= 3);
    expect(t.status("telegram").state).toBe("pairing");
    clock += 11 * 60 * 1000;
    t.apis.queue(startMsg(code));
    await until(() => t.apis.calls.filter((c) => c.method === "getUpdates").length >= 5);
    expect(t.status("telegram").state).toBe("pairing");
    expect(readCredentials(t.path)).toEqual({});
  });

  test("an unused link expires: polling stops and the status says to connect again", async () => {
    const t = setup({ pairingMs: 30 });
    await t.integrations.connect("telegram", { botToken: TG_TOKEN });
    await until(() => t.status("telegram").state === "disconnected");
    expect(t.status("telegram").error).toBe(PAIRING_EXPIRED);
    const polls = t.apis.calls.length;
    await Bun.sleep(30);
    expect(t.apis.calls.length).toBe(polls);
  });

  test("only the paired person's presses get through; theirs are answered once, others are told no", async () => {
    const t = setup();
    await pairTelegram(t);
    t.apis.queue(pressMsg("sb:x", 999));
    t.apis.queue(pressMsg("sb:y"));
    await until(() => t.presses.length === 1 && t.apis.calls.some((c) => c.method === "answerCallbackQuery"));
    expect(t.apis.calls.find((c) => c.method === "answerCallbackQuery")?.body).toEqual({ callback_query_id: "q999", text: NOT_YOURS });
    const { kind, press } = t.presses[0]!;
    expect(kind).toBe("telegram");
    expect(press.data).toBe("sb:y");
    expect(press.ref).toEqual({ chat: "7", id: "50" });
    press.done("Approved");
    press.done("again");
    await until(() => t.apis.calls.filter((c) => c.method === "answerCallbackQuery").length === 2);
    await Bun.sleep(10);
    const answers = t.apis.calls.filter((c) => c.method === "answerCallbackQuery").map((c) => c.body);
    expect(answers).toEqual([
      { callback_query_id: "q999", text: NOT_YOURS },
      { callback_query_id: "q7", text: "Approved" },
    ]);
  });

  test("Telegram command registration failure does not set an integration error", async () => {
    const t = setup();
    t.apis.fail["tg.setMyCommands"] = "registration failed";
    await pairTelegram(t);
    await until(() => t.apis.calls.some((call) => call.method === "setMyCommands"));
    await Bun.sleep(15);
    expect(t.status("telegram")).toEqual({ kind: "telegram", state: "connected", account: "@sb_bot" });
  });

  test("only paired private text is routed and commands are registered", async () => {
    const t = setup();
    await pairTelegram(t);
    const msg = (text: string, user: number, chat: number, type = "private") => ({ message: { text, from: { id: user }, chat: { id: chat, type } } });
    t.apis.queue(msg("/list", 7, 7));
    t.apis.queue(msg("/list", 8, 7));
    t.apis.queue(msg("/list", 7, 8));
    t.apis.queue(msg("/list", 7, 7, "group"));
    await until(() => t.texts.length === 1);
    await Bun.sleep(15);
    expect(t.texts).toEqual([{ kind: "telegram", text: "/list", context: {} }]);
    expect(t.apis.calls.filter((c) => c.method === "setMyCommands")).toHaveLength(1);
  });

  test("paired replies carry the prompt reference and tracked channels can ask", async () => {
    const t = setup();
    await pairTelegram(t);
    expect(await t.integrations.channel("telegram")!.ask!({ text: "Reply", placeholder: "Answer", metadata: "m" })).toEqual({ chat: "7", id: "50" });
    t.apis.queue({ message: { text: "answer", from: { id: 7 }, chat: { id: 7, type: "private" }, reply_to_message: { message_id: 50 } } });
    t.apis.queue({ message: { text: "bad", from: { id: 8 }, chat: { id: 7, type: "private" }, reply_to_message: { message_id: 50 } } });
    await until(() => t.texts.length === 1);
    expect(t.texts).toEqual([{ kind: "telegram", text: "answer", context: { replyTo: { chat: "7", id: "50" } } }]);
  });

  test("connecting again while connected is refused; disconnecting forgets it and stops polling", async () => {
    const t = setup();
    await pairTelegram(t);
    expect(await t.integrations.connect("telegram", { botToken: TG_TOKEN })).toMatchObject({ ok: false, status: 409 });
    expect(t.integrations.disconnect("telegram")).toEqual({ ok: true });
    expect(t.status("telegram")).toEqual({ kind: "telegram", state: "disconnected" });
    expect(readCredentials(t.path)).toEqual({});
    await Bun.sleep(20);
    const polls = t.apis.calls.length;
    await Bun.sleep(30);
    expect(t.apis.calls.length).toBe(polls);
  });

  test("a test message: sent when connected, 409 when not; a failure shows in the status until a send works", async () => {
    const t = setup();
    expect(await t.integrations.test("telegram")).toMatchObject({ ok: false, status: 409 });
    await pairTelegram(t);
    expect(await t.integrations.test("telegram")).toEqual({ ok: true });
    expect(t.apis.calls.filter((c) => c.method === "sendMessage").at(-1)?.body).toEqual({ chat_id: 7, text: TEST_TEXT });
    t.apis.fail["tg.sendMessage"] = "Forbidden: bot was blocked by the user";
    expect(await t.integrations.test("telegram")).toMatchObject({ ok: false, status: 502 });
    expect(t.status("telegram").error).toBe("Forbidden: bot was blocked by the user");
    delete t.apis.fail["tg.sendMessage"];
    await t.integrations.channel("telegram")!.post({ text: "x", rows: [] });
    expect(t.status("telegram").error).toBeUndefined();
  });

  test("start() resumes polling for a saved connection", async () => {
    const path = join(tmp(), "integrations.json");
    writeCredentials(path, { telegram: { botToken: TG_TOKEN, botUsername: "sb_bot", chatId: 7, userId: 7 } });
    const t = setup({ path });
    t.integrations.start();
    t.apis.queue(pressMsg("sb:z"));
    await until(() => t.presses.length === 1);
    expect(t.status("telegram").state).toBe("connected");
  });
});

describe("Slack", () => {
  test("each credential is checked before asking Slack", async () => {
    const t = setup();
    const cases: [Record<string, string>, string][] = [
      [{ ...SLACK, botToken: "xapp-1-2" }, "xoxb-"],
      [{ ...SLACK, appToken: "xoxb-1111-2222" }, "xapp-"],
      [{ ...SLACK, userId: "C0123" }, "member ID"],
    ];
    for (const [body, hint] of cases) {
      const r = await t.integrations.connect("slack", body);
      expect(r).toMatchObject({ ok: false, status: 400 });
      expect(!r.ok && r.error).toContain(hint);
    }
    expect(t.apis.calls).toEqual([]);
  });

  test("a token Slack refuses is reported with Slack's reason, and nothing is saved", async () => {
    const t = setup();
    t.apis.fail["slack.apps.connections.open"] = "invalid_auth";
    expect(await t.integrations.connect("slack", SLACK)).toEqual({ ok: false, status: 502, error: "Slack refused: invalid_auth" });
    expect(readCredentials(t.path)).toEqual({});
  });

  test("connecting checks both tokens, opens the direct message, says hello there, saves, and starts Socket Mode", async () => {
    const t = setup();
    expect(await t.integrations.connect("slack", { ...SLACK, userId: "u0123abcd" })).toEqual({ ok: true });
    // auth.test, the app token, the direct message, hello there; a probe counting the app's connections; then Switchboard's own.
    expect(t.apis.calls.map((c) => c.method)).toEqual(["auth.test", "apps.connections.open", "conversations.open", "chat.postMessage", "apps.connections.open", "apps.connections.open"]);
    expect(t.apis.calls[2]?.body).toEqual({ users: "U0123ABCD" });
    expect(t.apis.calls[3]?.body).toMatchObject({ channel: "D1", text: CONNECTED_TEXT });
    expect(readCredentials(t.path).slack).toEqual({ ...SLACK, dmChannel: "D1", team: "Acme" });
    expect(t.status("slack")).toEqual({ kind: "slack", state: "connected", account: "Acme" });
    expect(JSON.stringify(t.integrations.status())).not.toContain("xoxb");
    await until(() => t.live().length === 1);
  });

  test("only the connected member's presses get through", async () => {
    const t = setup();
    await t.integrations.connect("slack", SLACK);
    await until(() => t.live().length === 1);
    const socket = t.live()[0]!;
    const action = (user: string) => ({ envelope_id: `e-${user}`, type: "interactive", payload: { type: "block_actions", user: { id: user }, container: { channel_id: "D1", message_ts: "1.2" }, actions: [{ value: "sb:v" }] } });
    socket.deliver(action("U9999"));
    socket.deliver(action("U0123ABCD"));
    expect(socket.sent).toEqual([{ envelope_id: "e-U9999" }, { envelope_id: "e-U0123ABCD" }]);
    expect(t.presses.map((p) => [p.kind, p.press.data, p.press.ref])).toEqual([["slack", "sb:v", { chat: "D1", id: "1.2" }]]);
  });

  test("reply submissions require the connected member and valid metadata", async () => {
    const t = setup();
    await t.integrations.connect("slack", SLACK);
    await until(() => t.live().length === 1);
    const socket = t.live()[0]!;
    const submit = (user: string, metadata: string) => ({ type: "interactive", envelope_id: user + metadata, payload: { type: "view_submission", user: { id: user }, view: { callback_id: "sb:reply", private_metadata: metadata, state: { values: { "sb-reply": { text: { value: "answer" } } } } } } });
    const sessionMeta = encodeReplyTarget({ type: "session", sessionId: "session", statusTs: "timestamp" });
    socket.deliver(submit("U9999", sessionMeta));
    socket.deliver(submit(SLACK.userId, "invalid"));
    socket.deliver(submit(SLACK.userId, sessionMeta));
    expect(t.replies).toEqual([{ kind: "slack", target: { type: "session", sessionId: "session", statusTs: "timestamp" }, text: "answer" }]);
    const meta = encodeReplyTarget({ type: "approval", approvalId: "abc", purpose: "other", q: 1 });
    socket.deliver(submit("U9999", meta));
    socket.deliver(submit(SLACK.userId, JSON.stringify({ a: "abc", p: "unknown" })));
    socket.deliver(submit(SLACK.userId, JSON.stringify({ a: "abc", p: "other", q: -1 })));
    socket.deliver(submit(SLACK.userId, meta));
    expect(t.replies).toHaveLength(2);
    expect(t.replies[1]).toEqual({ kind: "slack", target: { type: "approval", approvalId: "abc", purpose: "other", q: 1 }, text: "answer" });
    await t.integrations.channel("slack")!.ask!({ text: "Session", placeholder: "Reply", metadata: sessionMeta, trigger: "trigger" });
    expect(t.apis.calls.some((call) => call.method === "views.open")).toBe(true);
  });

  test("commands require the connected member and direct replies go to their DM", async () => {
    const t = setup();
    await t.integrations.connect("slack", SLACK);
    await until(() => t.live().length === 1);
    const socket = t.live()[0]!;
    const command = (user: string, channel: string) => ({ type: "slash_commands", envelope_id: user + channel, payload: { command: "/sb", text: "list", user_id: user, channel_id: channel, response_url: "http://slack/respond/1" } });
    socket.deliver(command("U9999", "C1"));
    socket.deliver(command(SLACK.userId, "C1"));
    socket.deliver(command(SLACK.userId, "D1"));
    await until(() => t.apis.calls.filter((c) => c.method === "respond").length === 2);
    expect(t.texts).toEqual([{ kind: "slack", text: "list" }, { kind: "slack", text: "list" }]);
    expect(t.apis.calls.filter((c) => c.method === "respond").map((c) => c.body.text)).toEqual([NOT_YOURS, "Switchboard answered in your direct messages with it."]);
  });

  test("disconnecting closes the socket and forgets the tokens; the saved file keeps Telegram", async () => {
    const t = setup();
    await pairTelegram(t);
    await t.integrations.connect("slack", SLACK);
    await until(() => t.live().length === 1);
    const socket = t.live()[0]!;
    t.integrations.disconnect("slack");
    await until(() => socket.closed);
    expect(Object.keys(JSON.parse(readFileSync(t.path, "utf8")))).toEqual(["telegram"]);
    expect(t.integrations.connected()).toEqual(["telegram"]);
  });
});

describe("testing credentials before connecting", () => {
  test("Telegram: a malformed token is refused at once; a good one names its bot; nothing is saved, polled or paired", async () => {
    const t = setup();
    expect(await t.integrations.check("telegram", { botToken: "nope" })).toMatchObject({ ok: false, status: 400 });
    expect(t.apis.calls).toEqual([]);
    expect(await t.integrations.check("telegram", { botToken: TG_TOKEN })).toEqual({ ok: true, detail: telegramCheckedText("sb_bot") });
    expect(t.apis.calls.map((c) => c.method)).toEqual(["getMe"]);
    await Bun.sleep(20);
    expect(t.apis.calls.map((c) => c.method)).toEqual(["getMe"]);
    expect(t.status("telegram")).toEqual({ kind: "telegram", state: "disconnected" });
    expect(readCredentials(t.path)).toEqual({});
  });

  test("Telegram: a token Telegram refuses says why", async () => {
    const t = setup();
    t.apis.fail["tg.getMe"] = "Unauthorized";
    expect(await t.integrations.check("telegram", { botToken: TG_TOKEN })).toEqual({ ok: false, status: 502, error: "Telegram refused the token: Unauthorized" });
  });

  test("Slack: checks both tokens and the member, sends a test message to the direct message, and saves nothing", async () => {
    const t = setup();
    expect(await t.integrations.check("slack", SLACK)).toEqual({ ok: true, detail: slackCheckedText("Acme") });
    expect(t.apis.calls.map((c) => c.method)).toEqual(["auth.test", "apps.connections.open", "conversations.open", "chat.postMessage", "apps.connections.open"]);
    expect(t.apis.calls.find((c) => c.method === "chat.postMessage")?.body).toMatchObject({ channel: "D1", text: TEST_TEXT });
    // Only the probe that counted connections, already closed: nothing keeps listening.
    expect(t.live()).toEqual([]);
    expect(t.status("slack")).toEqual({ kind: "slack", state: "disconnected" });
    expect(readCredentials(t.path)).toEqual({});
  });

  test("Slack: each credential's problem is reported, before or from Slack", async () => {
    const t = setup();
    expect(await t.integrations.check("slack", { ...SLACK, userId: "nobody" })).toMatchObject({ ok: false, status: 400 });
    t.apis.fail["slack.conversations.open"] = "user_not_found";
    expect(await t.integrations.check("slack", SLACK)).toEqual({ ok: false, status: 502, error: "Slack refused: user_not_found" });
    expect(await t.integrations.check("jira", {})).toMatchObject({ ok: false, status: 404 });
  });

  test("checking works while connected too, and leaves the connection alone", async () => {
    const t = setup();
    await pairTelegram(t);
    expect(await t.integrations.check("telegram", { botToken: TG_TOKEN })).toMatchObject({ ok: true });
    expect(t.status("telegram").state).toBe("connected");
  });
});

describe("a Slack app other programs share", () => {
  test("connecting warns at once when the app has other connections (Slack splits presses between them)", async () => {
    const t = setup({ connections: 4 });
    expect(await t.integrations.connect("slack", SLACK)).toEqual({ ok: true });
    expect(t.status("slack")).toMatchObject({ state: "connected", warning: sharedSlackText(3) });
    expect(sharedSlackText(3)).toContain("3 other connections");
    expect(sharedSlackText(1)).toContain("1 other connection:");
  });

  test("the warning follows what Slack's hello says: gone once the others disconnect", async () => {
    const t = setup({ connections: 3 });
    await t.integrations.connect("slack", SLACK);
    await until(() => t.live().length === 1);
    expect(t.status("slack").warning).toBe(sharedSlackText(2));
    t.live()[0]!.deliver({ type: "hello", num_connections: 1, connection_info: { app_id: "A1" } });
    expect(t.status("slack").warning).toBeUndefined();
  });

  test("Test tokens warns too; checking the app Switchboard is already connected to doesn't count its own connection", async () => {
    const shared = setup({ connections: 5 });
    expect(await shared.integrations.check("slack", SLACK)).toEqual({ ok: true, detail: slackCheckedText("Acme"), warning: sharedSlackText(4) });
    const own = setup({ connections: 1 });
    await own.integrations.connect("slack", SLACK);
    await until(() => own.live().length === 1);
    FakeSocket.connections = 2;
    expect(await own.integrations.check("slack", SLACK)).toEqual({ ok: true, detail: slackCheckedText("Acme") });
  });

  test("disconnecting clears the warning", async () => {
    const t = setup({ connections: 2 });
    await t.integrations.connect("slack", SLACK);
    t.integrations.disconnect("slack");
    expect(t.status("slack")).toEqual({ kind: "slack", state: "disconnected" });
  });
});

describe("Slack feedback for a press", () => {
  const pressFrom = (responseUrl: string) => ({ envelope_id: "e1", type: "interactive", payload: { type: "block_actions", user: { id: SLACK.userId }, container: { channel_id: "D1", message_ts: "1.2" }, actions: [{ value: "sb:0123456789abcdef:a" }], response_url: responseUrl } });

  test("a press that changed nothing is answered with a reply only the presser sees; a settled one isn't echoed", async () => {
    const t = setup();
    await t.integrations.connect("slack", SLACK);
    await until(() => t.live().length === 1);
    t.live()[0]!.deliver(pressFrom("http://slack/respond/1"));
    t.live()[0]!.deliver(pressFrom("http://slack/respond/2"));
    t.presses[0]!.press.done("Already answered.");
    t.presses[1]!.press.done("Approved", true);
    await until(() => t.apis.calls.some((c) => c.method === "respond"));
    await Bun.sleep(10);
    expect(t.apis.calls.filter((c) => c.method === "respond").map((c) => c.body)).toEqual([{ response_type: "ephemeral", replace_original: false, text: "Already answered." }]);
  });
});
