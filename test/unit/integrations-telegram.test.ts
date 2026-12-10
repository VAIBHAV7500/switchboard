import { describe, expect, test } from "bun:test";
import { parseUpdate, startPolling, telegramApi, telegramChannel, TelegramError, TOKEN_RE, type TelegramEvent } from "../../src/server/integrations/telegram";
import { buildMessage, clampMarks, TEXT_MAX } from "../../src/server/integrations/channel";

const TOKEN = "123456789:FAKE_TOKEN_FOR_TESTS_ONLY_1234567890";
type Call = { url: string; method: string; body: Record<string, unknown> };

/** A fake Bot API: `reply(method, body)` gives each method's result (or throws to fail the request). */
function fakeFetch(reply: (method: string, body: Record<string, unknown>) => unknown) {
  const calls: Call[] = [];
  const doFetch = (async (url: string | URL | Request, init?: RequestInit) => {
    const method = String(url).split("/").pop() ?? "";
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    calls.push({ url: String(url), method, body });
    const result = await reply(method, body);
    return Response.json(result instanceof Error ? { ok: false, description: result.message } : { ok: true, result });
  }) as unknown as typeof fetch;
  return { calls, fetch: doFetch };
}

describe("telegramApi", () => {
  test("posts JSON to <base>/bot<token>/<method> and answers the result", async () => {
    const fake = fakeFetch(() => ({ username: "sb_bot" }));
    const api = telegramApi(TOKEN, { fetch: fake.fetch, apiBase: "http://fake" });
    expect(await api("getMe")).toEqual({ username: "sb_bot" });
    expect(fake.calls[0]?.url).toBe(`http://fake/bot${TOKEN}/getMe`);
  });

  test("Telegram's refusal becomes its description; a network failure never shows the token", async () => {
    const refused = telegramApi(TOKEN, { fetch: fakeFetch(() => new Error("Unauthorized")).fetch });
    expect(refused("getMe")).rejects.toThrow(new TelegramError("Unauthorized"));
    const down = telegramApi(TOKEN, { fetch: (async () => Promise.reject(new Error(`connect failed for /bot${TOKEN}/getMe`))) as unknown as typeof fetch });
    const error = await down("getMe").catch((e: Error) => e);
    expect(String(error)).toContain("couldn’t reach Telegram");
    expect(String(error)).not.toContain(TOKEN);
  });

  test("token format", () => {
    expect(TOKEN_RE.test(TOKEN)).toBe(true);
    for (const bad of ["", "abc", "123:short", `${TOKEN} `, "xoxb-123"]) expect(TOKEN_RE.test(bad)).toBe(false);
  });
});

describe("parseUpdate", () => {
  test("/start <code> from the pairing link, with the chat it came from", () => {
    const u = { update_id: 1, message: { message_id: 5, text: "/start abc_123", from: { id: 7 }, chat: { id: 7, type: "private" } } };
    expect(parseUpdate(u)).toEqual({ kind: "start", code: "abc_123", chatId: 7, userId: 7, isPrivate: true });
    expect(parseUpdate({ ...u, message: { ...u.message, chat: { id: -9, type: "group" } } })).toMatchObject({ isPrivate: false });
  });

  test("private text and bare start become text events", () => {
    for (const text of ["hello", "/start"]) expect(parseUpdate({ message: { text, from: { id: 1 }, chat: { id: 2, type: "private" } } })).toEqual({ kind: "text", text, userId: 1, chatId: 2, isPrivate: true });
  });

  test("retains the replied-to message id only when valid", () => {
    const message = { text: "answer", from: { id: 1 }, chat: { id: 2, type: "private" }, reply_to_message: { message_id: 12 } };
    expect(parseUpdate({ message })).toMatchObject({ kind: "text", replyTo: 12 });
    expect(parseUpdate({ message: { ...message, reply_to_message: { message_id: "12" } } })).not.toHaveProperty("replyTo");
  });

  test("a button press", () => {
    const u = { update_id: 2, callback_query: { id: "q1", data: "sb:x", from: { id: 7 }, message: { message_id: 11, chat: { id: 7 } } } };
    expect(parseUpdate(u)).toEqual({ kind: "press", queryId: "q1", data: "sb:x", chatId: 7, userId: 7, messageId: 11 });
  });

  test("anything else is ignored", () => {
    for (const u of [null, {}, { message: { text: "hello", from: { id: 1 }, chat: { id: 1, type: "group" } } }, { callback_query: { id: "q", from: { id: 1 } } }])
      expect(parseUpdate(u)).toBeUndefined();
  });
});

describe("startPolling", () => {
  test("preserves the Telegram message date for replay protection", () => {
    expect(parseUpdate({ message: { text: "hello", date: 123, from: { id: 1 }, chat: { id: 2, type: "private" } } })).toMatchObject({ sentAt: 123000 });
  });

  test("hands over each update once, confirming it by offset; a failed poll is reported and retried", async () => {
    let polls = 0;
    const fake = fakeFetch((method) => {
      if (method !== "getUpdates") return true;
      polls++;
      if (polls === 1) return [{ update_id: 10, callback_query: { id: "q", data: "d", from: { id: 1 }, message: { message_id: 2, chat: { id: 1 } } } }];
      if (polls === 2) return new Error("Bad Gateway");
      return [];
    });
    const events: TelegramEvent[] = [];
    const errors: string[] = [];
    const poller = startPolling(telegramApi(TOKEN, { fetch: fake.fetch }), (e) => events.push(e), { onError: (m) => errors.push(m), retryMs: 5, minEmptyPollMs: 5 });
    while (polls < 4) await Bun.sleep(5);
    poller.stop();
    expect(events).toHaveLength(1);
    expect(errors).toEqual(["Bad Gateway"]);
    const offsets = fake.calls.filter((c) => c.method === "getUpdates").map((c) => c.body.offset);
    expect(offsets.slice(0, 3)).toEqual([0, 11, 11]);
    expect(fake.calls[0]?.body).toMatchObject({ timeout: 30, allowed_updates: ["message", "callback_query"] });
  });

  test("an empty answer that comes back at once isn't asked for again at once", async () => {
    let polls = 0;
    const fake = fakeFetch(() => (polls++, []));
    const poller = startPolling(telegramApi(TOKEN, { fetch: fake.fetch }), () => {}, { onError: () => {}, minEmptyPollMs: 50 });
    await Bun.sleep(120);
    poller.stop();
    expect(polls).toBeGreaterThanOrEqual(2);
    expect(polls).toBeLessThanOrEqual(4);
  });

  test("a handler that throws doesn't stop polling", async () => {
    let polls = 0;
    const fake = fakeFetch(() => (++polls <= 2 ? [{ update_id: polls, message: { text: "/start x", from: { id: 1 }, chat: { id: 1, type: "private" } } }] : []));
    const errors: string[] = [];
    const poller = startPolling(
      telegramApi(TOKEN, { fetch: fake.fetch }),
      () => {
        throw new Error("boom");
      },
      { onError: (m) => errors.push(m), minEmptyPollMs: 5 },
    );
    while (polls < 3) await Bun.sleep(5);
    poller.stop();
    expect(errors).toEqual(["a Telegram update failed: boom", "a Telegram update failed: boom"]);
  });
});

describe("telegramChannel", () => {
  test("asks for a reply with a bounded placeholder", async () => {
    const fake = fakeFetch(() => ({ message_id: 99 }));
    const channel = telegramChannel(telegramApi(TOKEN, { fetch: fake.fetch }), 42);
    expect(await channel.ask!({ text: "Reply", placeholder: "x".repeat(70), metadata: "m" })).toEqual({ chat: "42", id: "99" });
    expect(fake.calls[0]?.body).toEqual({ chat_id: 42, text: "Reply", reply_markup: { force_reply: true, input_field_placeholder: "x".repeat(64) } });
  });
  test("formats UTF-16 entities and sends silent notifications only on post", async () => {
    const fake = fakeFetch((method) => (method === "sendMessage" ? { message_id: 99 } : true));
    const channel = telegramChannel(telegramApi(TOKEN, { fetch: fake.fetch }), 42);
    const message = { ...buildMessage([{ text: "😀 Header", bold: true }, { text: "command", code: true }, { text: "a\nb", code: true }]), silent: true };
    const ref = await channel.post(message);
    const expected = [{ type: "bold", offset: 0, length: 9 }, { type: "code", offset: 10, length: 7 }, { type: "pre", offset: 18, length: 3 }];
    expect(fake.calls[0]?.body).toMatchObject({ entities: expected, disable_notification: true });
    await channel.edit(ref, message);
    expect(fake.calls[1]?.body.entities).toEqual(expected);
    expect(fake.calls[1]?.body).not.toHaveProperty("disable_notification");
    expect(fake.calls[1]?.body).not.toHaveProperty("parse_mode");
    await channel.post(buildMessage(["plain"]));
    expect(fake.calls[2]?.body).not.toHaveProperty("entities");
    expect(fake.calls[2]?.body).not.toHaveProperty("disable_notification");
  });

  test("clips formatting to retained text and drops marks beyond the limit", () => {
    const message = buildMessage(["x".repeat(TEXT_MAX - 4), { text: "abcdef", code: true }, { text: "hidden", bold: true }]);
    expect(message.text.length).toBe(TEXT_MAX);
    expect(message.text.endsWith("…")).toBe(true);
    expect(message.marks).toEqual([{ kind: "code", offset: TEXT_MAX - 3, length: 2 }]);
  });
  test("posts plain text with an inline keyboard, and edits it (dropping the keyboard when there are no buttons)", async () => {
    const fake = fakeFetch((method) => (method === "sendMessage" ? { message_id: 99 } : true));
    const channel = telegramChannel(telegramApi(TOKEN, { fetch: fake.fetch }), 42);
    const ref = await channel.post({ text: "hi", rows: [[{ label: "Approve", data: "sb:a" }]] });
    expect(ref).toEqual({ chat: "42", id: "99" });
    expect(fake.calls[0]?.body).toEqual({ chat_id: 42, text: "hi", reply_markup: { inline_keyboard: [[{ text: "Approve", callback_data: "sb:a" }]] } });
    expect(fake.calls[0]?.body).not.toHaveProperty("parse_mode");
    await channel.edit(ref, { text: "done", rows: [] });
    expect(fake.calls[1]).toMatchObject({ method: "editMessageText", body: { chat_id: 42, message_id: 99, text: "done", reply_markup: { inline_keyboard: [] } } });
    await channel.post({ text: "no buttons", rows: [] });
    expect(fake.calls[2]?.body).not.toHaveProperty("reply_markup");
  });

  test("an edit to the same text is fine; other failures are thrown", async () => {
    const same = telegramChannel(telegramApi(TOKEN, { fetch: fakeFetch(() => new Error("Bad Request: message is not modified")).fetch }), 1);
    expect(same.edit({ chat: "1", id: "2" }, { text: "x", rows: [] })).resolves.toBeUndefined();
    const gone = telegramChannel(telegramApi(TOKEN, { fetch: fakeFetch(() => new Error("Bad Request: message to edit not found")).fetch }), 1);
    expect(gone.edit({ chat: "1", id: "2" }, { text: "x", rows: [] })).rejects.toThrow("message to edit not found");
  });
});


test("clamps marks to the retained prefix and drops empty ranges", () => {
  expect(clampMarks(undefined, 4)).toBeUndefined();
  expect(clampMarks([
    { offset: 1, length: 5, kind: "code" },
    { offset: 4, length: 2, kind: "bold" },
    { offset: 0, length: 0, kind: "bold" },
  ], 4)).toEqual([{ offset: 1, length: 3, kind: "code" }]);
});
