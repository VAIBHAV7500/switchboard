import { describe, expect, test } from "bun:test";
import { APP_TOKEN_RE, BOT_TOKEN_RE, countConnections, isOurs, MEMBER_ID_RE, parseInteractive, parseReplySubmission, parseSlashCommand, replyEphemeral, SLACK_MANIFEST, slackApi, slackBlocks, slackChannel, SlackError, startSocket, type Hello, type SlackPress, type SocketLike } from "../../src/server/integrations/slack";

type Call = { method: string; auth: string | null; body: Record<string, unknown> };

function fakeFetch(reply: (method: string, body: Record<string, unknown>) => Record<string, unknown>) {
  const calls: Call[] = [];
  const doFetch = (async (url: string | URL | Request, init?: RequestInit) => {
    const method = String(url).split("/").pop() ?? "";
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    calls.push({ method, auth: new Headers(init?.headers).get("authorization"), body });
    return Response.json(reply(method, body));
  }) as unknown as typeof fetch;
  return { calls, fetch: doFetch };
}

/** A fake Socket Mode WebSocket: records what is sent, lets the test deliver messages and close it. */
class FakeSocket implements SocketLike {
  static all: FakeSocket[] = [];
  sent: unknown[] = [];
  closed = false;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(readonly url: string) {
    FakeSocket.all.push(this);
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

const press = (over: Record<string, unknown> = {}) => ({
  type: "block_actions",
  user: { id: "U0123ABCD" },
  container: { type: "message", channel_id: "D1", message_ts: "1.2" },
  actions: [{ action_id: "sb-0-0", value: "sb:0123456789abcdef:a" }],
  ...over,
});

describe("slackApi", () => {
  test("sends the token as a Bearer header and JSON; Slack's error code becomes the error", async () => {
    const fake = fakeFetch((method) => (method === "auth.test" ? { ok: true, team: "Acme" } : { ok: false, error: "invalid_auth" }));
    const api = slackApi("xoxb-1", { fetch: fake.fetch });
    expect(await api("auth.test")).toMatchObject({ team: "Acme" });
    expect(fake.calls[0]?.auth).toBe("Bearer xoxb-1");
    expect(api("chat.postMessage", { channel: "D1" })).rejects.toThrow(new SlackError("invalid_auth"));
  });

  test("token and member id formats", () => {
    expect([BOT_TOKEN_RE.test("xoxb-123-456-abcDEF"), APP_TOKEN_RE.test("xapp-1-A1-123-abc"), MEMBER_ID_RE.test("U0123ABCD")]).toEqual([true, true, true]);
    expect([BOT_TOKEN_RE.test("xapp-123-456-abc"), APP_TOKEN_RE.test("xoxb-1234567890"), MEMBER_ID_RE.test("C0123"), MEMBER_ID_RE.test("u0123")]).toEqual([false, false, false, false]);
  });

  test("the manifest asks for Socket Mode, interactivity and only the scopes used", () => {
    expect(SLACK_MANIFEST.settings).toMatchObject({ socket_mode_enabled: true, interactivity: { is_enabled: true } });
    expect(SLACK_MANIFEST.features.slash_commands[0]?.command).toBe("/sb");
    expect(SLACK_MANIFEST.oauth_config.scopes.bot).toEqual(["chat:write", "im:write", "commands"]);
  });
});

describe("parseInteractive", () => {
  test("a button press on a message: its value, who pressed, and where", () => {
    expect(parseInteractive(press())).toEqual({ data: "sb:0123456789abcdef:a", userId: "U0123ABCD", channel: "D1", ts: "1.2" });
  });
  test("other interactions are ignored", () => {
    for (const p of [null, press({ type: "view_submission" }), press({ actions: [] }), press({ user: {} }), press({ container: {} })]) expect(parseInteractive(p)).toBeUndefined();
  });
});

test("parses only Switchboard reply submissions", () => {
  const payload = { type: "view_submission", user: { id: "U1" }, view: { callback_id: "sb:reply", private_metadata: "session", state: { values: { "sb-reply": { text: { value: "hello" } } } } } };
  expect(parseReplySubmission(payload)).toEqual({ userId: "U1", metadata: "session", text: "hello" });
  expect(parseReplySubmission({ ...payload, view: { ...payload.view, callback_id: "other" } })).toBeUndefined();
  expect(parseInteractive(press({ trigger_id: "trigger" }))?.trigger).toBe("trigger");
});

test("parses only valid /sb commands", () => {
  const payload = { command: "/sb", text: "list", user_id: "U1", channel_id: "C1", response_url: "https://hooks.slack.com/test" };
  expect(parseSlashCommand(payload)).toEqual({ text: "list", userId: "U1", channel: "C1", responseUrl: payload.response_url });
  expect(parseSlashCommand({ ...payload, command: "/other" })).toBeUndefined();
  expect(parseSlashCommand({ ...payload, user_id: undefined })).toBeUndefined();
});

describe("startSocket", () => {
  test("acknowledges and dispatches only our modal submission", async () => {
    FakeSocket.all = [];
    const replies: unknown[] = [];
    const fake = fakeFetch(() => ({ ok: true, url: "wss://fake" }));
    const socket = startSocket(slackApi("xapp-1", { fetch: fake.fetch }), () => {}, { socket: (url) => new FakeSocket(url), onError: () => {}, onReply: (reply) => replies.push(reply) });
    while (!FakeSocket.all.length) await Bun.sleep(1);
    const ws = FakeSocket.all[0]!;
    const view = { callback_id: "sb:reply", private_metadata: "m", state: { values: { "sb-reply": { text: { value: "answer" } } } } };
    ws.deliver({ type: "interactive", envelope_id: "other", payload: { type: "view_submission", user: { id: "U1" }, view: { ...view, callback_id: "other" } } });
    ws.deliver({ type: "interactive", envelope_id: "ours", payload: { type: "view_submission", user: { id: "U1" }, view } });
    expect(ws.sent).toEqual([{ envelope_id: "ours" }]);
    expect(replies).toEqual([{ userId: "U1", metadata: "m", text: "answer" }]);
    socket.stop();
  });
  test("opens the URL Slack gives, reports Slack's hello, hands over Switchboard's presses, and reconnects when Slack asks", async () => {
    FakeSocket.all = [];
    const fake = fakeFetch(() => ({ ok: true, url: `wss://fake/${FakeSocket.all.length}` }));
    const presses: SlackPress[] = [];
    const hellos: Hello[] = [];
    const socket = startSocket(slackApi("xapp-1", { fetch: fake.fetch }), (p) => presses.push(p), { socket: (url) => new FakeSocket(url), onError: () => {}, onHello: (h) => hellos.push(h), reconnectMs: 1, retryMs: 1 });
    while (FakeSocket.all.length < 1) await Bun.sleep(1);
    const first = FakeSocket.all[0]!;
    expect(first.url).toBe("wss://fake/0");
    expect(fake.calls[0]).toMatchObject({ method: "apps.connections.open", auth: "Bearer xapp-1" });
    first.deliver({ type: "hello", num_connections: 4, connection_info: { app_id: "A1" } });
    expect(hellos).toEqual([{ connections: 4, appId: "A1" }]);
    first.deliver({ envelope_id: "e1", type: "interactive", payload: press({ response_url: "https://hooks.slack.com/actions/T/1/x" }) });
    expect(presses).toEqual([{ data: "sb:0123456789abcdef:a", userId: "U0123ABCD", channel: "D1", ts: "1.2", responseUrl: "https://hooks.slack.com/actions/T/1/x" }]);
    first.deliver({ type: "disconnect", reason: "refresh_requested" });
    while (FakeSocket.all.length < 2) await Bun.sleep(1);
    socket.stop();
    await Bun.sleep(5);
    expect(FakeSocket.all[1]?.closed).toBe(true);
  });

  test("on an app other programs share, only Switchboard's own presses are acknowledged; theirs are left for them", async () => {
    FakeSocket.all = [];
    const fake = fakeFetch(() => ({ ok: true, url: "wss://fake/0" }));
    const presses: SlackPress[] = [];
    const commands: unknown[] = [];
    const socket = startSocket(slackApi("xapp-1", { fetch: fake.fetch }), (p) => presses.push(p), {
      socket: (url) => new FakeSocket(url), onError: () => {}, onCommand: (command) => commands.push(command),
    });
    while (FakeSocket.all.length < 1) await Bun.sleep(1);
    const ws = FakeSocket.all[0]!;
    ws.deliver({ type: "hello", num_connections: 2 });
    ws.deliver({ envelope_id: "theirs-event", type: "events_api", payload: { event: { type: "app_mention" } } });
    ws.deliver({ envelope_id: "theirs-command", type: "slash_commands", payload: { command: "/deploy" } });
    ws.deliver({ envelope_id: "theirs-button", type: "interactive", payload: press({ actions: [{ action_id: "approve_deploy", value: "deploy-42" }] }) });
    ws.deliver({ envelope_id: "ours", type: "interactive", payload: press() });
    expect(ws.sent).toEqual([{ envelope_id: "ours" }]);
    expect(presses.map((p) => p.data)).toEqual(["sb:0123456789abcdef:a"]);
    expect(commands).toEqual([]);
    socket.stop();
  });

  test("acknowledges /sb immediately and dispatches it", async () => {
    FakeSocket.all = [];
    const commands: unknown[] = [];
    const fake = fakeFetch(() => ({ ok: true, url: "wss://fake" }));
    const socket = startSocket(slackApi("xapp-1", { fetch: fake.fetch }), () => {}, { socket: (url) => new FakeSocket(url), onError: () => {}, onCommand: (command) => commands.push(command) });
    while (!FakeSocket.all.length) await Bun.sleep(1);
    const ws = FakeSocket.all[0]!;
    ws.deliver({ type: "slash_commands", envelope_id: "e", payload: { command: "/sb", text: "list", user_id: "U1", channel_id: "D1" } });
    expect(ws.sent).toEqual([{ envelope_id: "e" }]);
    expect(commands).toEqual([{ text: "list", userId: "U1", channel: "D1" }]);
    socket.stop();
  });

  test("a refused token is reported and retried", async () => {
    let opens = 0;
    const errors: string[] = [];
    const fake = fakeFetch(() => (++opens, { ok: false, error: "invalid_auth" }));
    const socket = startSocket(slackApi("xapp-1", { fetch: fake.fetch }), () => {}, { socket: (url) => new FakeSocket(url), onError: (m) => errors.push(m), retryMs: 1 });
    while (opens < 3) await Bun.sleep(1);
    socket.stop();
    expect(errors.slice(0, 2)).toEqual(["invalid_auth", "invalid_auth"]);
  });
});

describe("slackChannel", () => {
  test("opens a reply modal with the trigger and metadata", async () => {
    const fake = fakeFetch(() => ({ ok: true }));
    const channel = slackChannel(slackApi("xoxb-1", { fetch: fake.fetch }), "D1");
    await channel.ask!({ text: "Session", placeholder: "Type here", metadata: "m", trigger: "t" });
    expect(fake.calls[0]).toMatchObject({ method: "views.open", body: { trigger_id: "t", view: { callback_id: "sb:reply", private_metadata: "m", blocks: [{ type: "section" }, { block_id: "sb-reply", element: { action_id: "text", multiline: true, max_length: 3000 } }] } } });
    await channel.ask!({ text: "Reason", placeholder: "Type here", metadata: "m", trigger: "t", title: "Deny reason", maxLength: 2000 });
    expect(fake.calls[1]).toMatchObject({ body: { view: { title: { text: "Deny reason" }, blocks: [{}, { element: { max_length: 2000 } }] } } });
    await channel.ask!({ text: "Session", placeholder: "Type here", metadata: "m" });
    expect(fake.calls).toHaveLength(2);
  });
  test("posts plain text and buttons to the direct message, and edits by timestamp", async () => {
    const fake = fakeFetch((method) => (method === "chat.postMessage" ? { ok: true, channel: "D1", ts: "9.9" } : { ok: true }));
    const channel = slackChannel(slackApi("xoxb-1", { fetch: fake.fetch }), "D1");
    const message = { text: "Run <!channel> & co?", rows: [[{ label: "Approve", data: "sb:a", style: "primary" as const }, { label: "Deny", data: "sb:d" }]] };
    expect(await channel.post(message)).toEqual({ chat: "D1", id: "9.9" });
    const body = fake.calls[0]!.body;
    expect(body.channel).toBe("D1");
    // The notification text is escaped, so a request can't mention or link anything.
    expect(body.text).toBe("Run &lt;!channel&gt; &amp; co?");
    expect(body.blocks).toEqual(slackBlocks(message));
    await channel.edit({ chat: "D1", id: "9.9" }, { text: "done", rows: [] });
    expect(fake.calls[1]).toMatchObject({ method: "chat.update", body: { channel: "D1", ts: "9.9", text: "done" } });
  });

  test("blocks: a plain_text section, then one actions block per row with each button's value and style", () => {
    const blocks = slackBlocks({ text: "t", rows: [[{ label: "A", data: "x", style: "danger" }], [{ label: "B", data: "y" }]] });
    expect(blocks).toEqual([
      { type: "section", text: { type: "plain_text", text: "t", emoji: false } },
      { type: "actions", block_id: "sb-0", elements: [{ type: "button", action_id: "sb-0-0", text: { type: "plain_text", text: "A", emoji: false }, value: "x", style: "danger" }] },
      { type: "actions", block_id: "sb-1", elements: [{ type: "button", action_id: "sb-1-0", text: { type: "plain_text", text: "B", emoji: false }, value: "y" }] },
    ]);
  });

  test("ignores formatting marks and silent delivery hints", async () => {
    const fake = fakeFetch(() => ({ ok: true, channel: "D1", ts: "1" }));
    const channel = slackChannel(slackApi("xoxb-1", { fetch: fake.fetch }), "D1");
    await channel.post({ text: "Hello", rows: [], marks: [{ kind: "bold", offset: 0, length: 5 }], silent: true });
    expect(fake.calls[0]?.body).toEqual({ channel: "D1", text: "Hello", blocks: [{ type: "section", text: { type: "plain_text", text: "Hello", emoji: false } }] });
  });
});

describe("counting the app's connections", () => {
  test("a probe connection reads Slack's hello and closes at once", async () => {
    FakeSocket.all = [];
    const fake = fakeFetch(() => ({ ok: true, url: "wss://fake/probe" }));
    const counting = countConnections(slackApi("xapp-1", { fetch: fake.fetch }), { socket: (url) => new FakeSocket(url) });
    while (FakeSocket.all.length < 1) await Bun.sleep(1);
    FakeSocket.all[0]!.deliver({ type: "hello", num_connections: 5, connection_info: { app_id: "A09" } });
    expect(await counting).toEqual({ connections: 5, appId: "A09" });
    expect(FakeSocket.all[0]!.closed).toBe(true);
    expect(FakeSocket.all[0]!.sent).toEqual([]);
  });

  test("no hello in time is an error, and the probe is closed", async () => {
    FakeSocket.all = [];
    const fake = fakeFetch(() => ({ ok: true, url: "wss://fake/probe" }));
    expect(countConnections(slackApi("xapp-1", { fetch: fake.fetch }), { socket: (url) => new FakeSocket(url), timeoutMs: 10 })).rejects.toThrow("didn’t answer");
    await Bun.sleep(20);
    expect(FakeSocket.all[0]!.closed).toBe(true);
  });
});

describe("replies only the presser sees", () => {
  test("go to Slack's response URL as an ephemeral message that leaves the original alone", async () => {
    const calls: { url: string; body: unknown }[] = [];
    const doFetch = (async (url: string | URL | Request, init?: RequestInit) => (calls.push({ url: String(url), body: JSON.parse(String(init?.body)) }), new Response("ok"))) as unknown as typeof fetch;
    await replyEphemeral("https://hooks.slack.com/actions/T1/2/abc", "Already answered.", { fetch: doFetch });
    expect(calls).toEqual([{ url: "https://hooks.slack.com/actions/T1/2/abc", body: { response_type: "ephemeral", replace_original: false, text: "Already answered." } }]);
  });

  test("are never posted anywhere but Slack's reply endpoint (or the API server Switchboard was pointed at)", async () => {
    const calls: string[] = [];
    const doFetch = (async (url: string | URL | Request) => (calls.push(String(url)), new Response("ok"))) as unknown as typeof fetch;
    for (const url of ["http://hooks.slack.com/x", "https://evil.example/x", "https://hooks.slack.com.evil.example/x", "not a url"]) await replyEphemeral(url, "x", { fetch: doFetch });
    expect(calls).toEqual([]);
    await replyEphemeral("http://127.0.0.1:9/respond/1", "x", { fetch: doFetch, apiBase: "http://127.0.0.1:9/api" });
    expect(calls).toEqual(["http://127.0.0.1:9/respond/1"]);
  });

  test("Switchboard's buttons are told apart by their data", () => {
    expect([isOurs("sb:0123456789abcdef:a"), isOurs("deploy-42"), isOurs("")]).toEqual([true, false, false]);
  });
});
