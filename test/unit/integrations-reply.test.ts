import { describe, expect, test } from "bun:test";
import { createReplies, createReplyRegistry, decodeReplyTarget, encodeReplyTarget, replyProblem, textGate } from "../../src/server/integrations/reply";
import type { SessionState } from "../../src/core/types";

describe("reply validation and message registry", () => {
  test("checks sanitized input and rejects command prefixes", () => {
    expect(replyProblem("\x1b ")).toBeDefined();
    expect(replyProblem(" \x1b/clear")).toBeDefined();
    expect(replyProblem("\n!command")).toBeDefined();
    expect(replyProblem("\t#comment")).toBeDefined();
    expect(replyProblem("x".repeat(4001))).toBeDefined();
    expect(replyProblem("normal / text")).toBeUndefined();
  });
  test("rejects hidden leading command prefixes and invisible-only input", () => {
    for (const text of ["\u200b!rm", "\ufeff/clear", "\u202e#note", "\u3164!rm", " \t\u200b!rm", "\u2060!rm", "\u{e0001}!rm"]) {
      expect(replyProblem(text)).toContain("cannot start");
    }
    for (const text of ["\u200b", " \u3164\u2060 "]) expect(replyProblem(text)).toBe("The reply is empty.");
    for (const text of ["a!b", "fix #12", "see /tmp/x"]) expect(replyProblem(text)).toBeUndefined();
  });
  test("scopes references and evicts the oldest", () => {
    const registry = createReplyRegistry();
    const ref = { chat: "chat", id: "0" };
    registry.remember("slack", ref, "session", "ts");
    const approval = { type: "approval" as const, approvalId: "abc", purpose: "other" as const, q: 2 };
    registry.remember("telegram", ref, approval);
    expect(registry.lookup("telegram", ref)).toEqual(approval);
    expect(registry.lookup("telegram", { chat: "different", id: "0" })).toBeUndefined();
    expect(registry.lookup("slack", { chat: "other", id: "0" })).toBeUndefined();
    for (let i = 1; i <= 500; i++) registry.remember("slack", { chat: "chat", id: String(i) }, "session", "ts");
    expect(registry.lookup("slack", ref)).toBeUndefined();
    expect(registry.lookup("slack", { chat: "chat", id: "500" })).toEqual({ type: "session", sessionId: "session", statusTs: "ts" });
  });
});

test("reply delivery rechecks settings, state, timestamp and sanitizes text", async () => {
  let enabled = true;
  let on = true;
  let selected: "slack" | "telegram" = "slack";
  let session = { sessionId: "s", status: "waiting_for_input", statusTs: "one" } as SessionState;
  const typed: string[] = [];
  const messages: string[] = [];
  const logs: string[] = [];
  const replies = createReplies({
    store: { getSession: () => session },
    afk: () => ({ on, channel: selected }), afkReplies: () => enabled,
    channel: () => ({ kind: "slack", post: async (m) => { messages.push(m.text); return { chat: "c", id: "m" }; }, edit: async () => {} }),
    type: (_id, text) => { typed.push(text); return { ok: true }; }, log: (line) => logs.push(line),
  });
  const target = { type: "session" as const, sessionId: "s", statusTs: "one" };
  enabled = false; expect(replies.gate("slack")).toContain("off"); await replies.send("slack", target, "secret");
  expect(messages.at(-1)).toBe("Replying from chat is off: turn it on in Settings → Integrations on your computer.");
  enabled = true; on = false; await replies.send("slack", target, "secret");
  expect(messages.at(-1)).toBe("Replies work while AFK mode is on. Turn it on from the dashboard or with sb afk on on your computer.");
  on = true; selected = "telegram"; await replies.send("slack", target, "secret");
  expect(messages.at(-1)).toBe("AFK mode is using Telegram; reply there, or switch apps on your computer.");
  selected = "slack";
  expect(replies.gate("slack")).toBeUndefined();
  on = true; session = { ...session, status: "working" }; await replies.send("slack", target, "secret");
  session = { ...session, status: "waiting_for_input", statusTs: "two" }; await replies.send("slack", target, "secret");
  expect(typed).toEqual([]);
  await replies.send("slack", { type: "session", sessionId: "s", statusTs: "two" }, "hello\x1b world");
  expect(typed).toEqual(["hello world"]);
  expect(messages.at(-1)).toContain("Sent");
  expect(logs.join(" ")).not.toContain("hello");
});

test("reply metadata round trips tagged targets and rejects malformed values", () => {
  const targets = [{ type: "session" as const, sessionId: "a|b", statusTs: "t|s" }, { type: "approval" as const, approvalId: "abc", purpose: "other" as const, q: 0 }];
  for (const target of targets) expect(decodeReplyTarget(encodeReplyTarget(target))).toEqual(target);
  for (const bad of ["session|ts", "{}", "null", '{"type":"session","sessionId":"a"}', '{"type":"session","sessionId":"a","statusTs":""}', '{"type":"session","sessionId":""}', '{"type":"approval","approvalId":"a","purpose":"other","q":-1}', '{"type":"approval","approvalId":"a","purpose":"bad"}']) expect(decodeReplyTarget(bad)).toBeUndefined();
});

test("a shared Slack app cannot receive typed text", () => {
  const deps = { afk: () => ({ on: true, channel: "slack" as const }), afkReplies: () => true, sharedSlack: () => true };
  expect(textGate(deps, "slack")).toBe("This Slack app is shared with another program, so typed text could reach it: create a Slack app just for Switchboard.");
});
