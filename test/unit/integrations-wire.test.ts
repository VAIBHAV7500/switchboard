import { describe, expect, test } from "bun:test";
import { routeIntegrationText } from "../../src/server/integrations/wire";
import type { ReplyTarget } from "../../src/server/integrations/reply";

const ref = { chat: "1", id: "2" };
const session: ReplyTarget = { type: "session", sessionId: "session" };
const approval: ReplyTarget = { type: "approval", approvalId: "request", purpose: "other", q: 0 };

describe("integration text routing", () => {
  function run(text: string, target?: ReplyTarget, context?: { replyTo?: typeof ref; sentAt?: number }) {
    const calls: unknown[][] = [];
    routeIntegrationText("telegram", text, context && { sentAt: 300_000, ...context }, {
      lookup: () => target,
      command: (...args) => calls.push(["command", ...args]),
      reply: (...args) => calls.push(["reply", ...args]),
      notice: (...args) => calls.push(["notice", ...args]),
      now: () => 300_000,
    });
    return calls;
  }
  test("routes commands, session and approval replies, and unknown references", () => {
    expect(run("list")[0]?.[0]).toBe("command");
    expect(run("hello", session, { replyTo: ref })[0]?.[2]).toEqual(session);
    expect(run("answer", approval, { replyTo: ref })[0]?.[2]).toEqual(approval);
    expect(run("hello", undefined, { replyTo: ref })[0]?.[0]).toBe("notice");
    expect(run("/list", approval, { replyTo: ref })[0]?.[0]).toBe("reply");
    expect(run("/list", session, { replyTo: ref })[0]?.[0]).toBe("command");
  });
  test("rejects replayed text that could change state while allowing read-only commands", () => {
    for (const [text, target, context] of [
      ["reply 1 hello", undefined, { sentAt: 1 }],
      ["hello", session, { replyTo: ref, sentAt: 1 }],
      ["answer", approval, { replyTo: ref, sentAt: 1 }],
    ] as const) expect(String(run(text, target, context)[0]?.[2])).toContain("send it again");
    expect(run("list", undefined, { sentAt: 1 })[0]?.[0]).toBe("command");
    expect(run("reply 1 hello", undefined, { sentAt: 180_000 })[0]?.[0]).toBe("command");
  });
});

test("shared command definitions drive parsing and the Slack usage hint", async () => {
  const { COMMANDS } = await import("../../src/core/chat-commands");
  const { SLACK_MANIFEST } = await import("../../src/core/slack-manifest");
  const { parseCommand } = await import("../../src/server/integrations/commands");
  expect(SLACK_MANIFEST.features.slash_commands[0]?.usage_hint).toBe(COMMANDS.map((item) => `${item.name}${item.args}`).join(" | "));
  for (const item of COMMANDS) {
    expect(parseCommand(item.name).name).toBe(item.name);
    for (const alias of item.aliases) expect(parseCommand(alias).name).toBe(item.name);
  }
});

 test("Telegram mutations without timestamps are refused", () => {
  const calls: string[] = [];
  const deps = { lookup: () => approval, command: () => calls.push("command"), reply: () => calls.push("reply"), notice: () => calls.push("notice") };
  routeIntegrationText("telegram", "/answer", { replyTo: ref }, deps);
  routeIntegrationText("telegram", "reply 1 hello", undefined, deps);
  routeIntegrationText("telegram", "list", undefined, deps);
  expect(calls).toEqual(["notice", "notice", "command"]);
});

describe("integration text routing without timestamps", () => {
  function run(kind: "telegram" | "slack", text: string, target?: ReplyTarget, context?: { replyTo?: typeof ref }) {
    const calls: unknown[][] = [];
    routeIntegrationText(kind, text, context, {
      lookup: () => target,
      command: (...args) => calls.push(["command", ...args]),
      reply: (...args) => calls.push(["reply", ...args]),
      notice: (...args) => calls.push(["notice", ...args]),
      now: () => 300_000,
    });
    return calls;
  }

  test("refuses a Telegram session reply without a timestamp", () => {
    const calls = run("telegram", "hello", session, { replyTo: ref });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.slice(0, 2)).toEqual(["notice", "telegram"]);
    expect(String(calls[0]?.[2])).toContain("send it again");
  });

  test("refuses a Telegram approval answer without a timestamp", () => {
    const calls = run("telegram", "my answer", approval, { replyTo: ref });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.slice(0, 2)).toEqual(["notice", "telegram"]);
    expect(String(calls[0]?.[2])).toContain("send it again");
  });

  test("refuses a Telegram reply command without a timestamp", () => {
    const calls = run("telegram", "reply 1 hello");
    expect(calls).toHaveLength(1);
    expect(calls[0]?.slice(0, 2)).toEqual(["notice", "telegram"]);
    expect(String(calls[0]?.[2])).toContain("send it again");
  });

  test("runs a read-only Telegram command without a timestamp", () => {
    expect(run("telegram", "/list")).toEqual([["command", "telegram", "/list"]]);
  });

  test("routes a Slack session reply without a timestamp", () => {
    expect(run("slack", "hello", session, { replyTo: ref })).toEqual([["reply", "slack", session, "hello"]]);
  });
});
