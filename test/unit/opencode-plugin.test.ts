import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import tui from "../../harness-plugins/opencode/switchboard-tui";
import { waitForPermission } from "../../harness-plugins/opencode/switchboard";

const oldHome = process.env.SWITCHBOARD_HOME;
let home = "";
function setup() {
  const shared = (globalThis as any).__switchboardOpenCode;
  if (shared) for (const value of Object.values(shared)) (value as Map<unknown, unknown>).clear();
  home = mkdtempSync(join(tmpdir(), "sb-opencode-"));
  process.env.SWITCHBOARD_HOME = home;
}
function records() {
  const dir = join(home, "spool");
  return readFileSync(join(dir, readdirSync(dir)[0]!), "utf8").trim().split("\n").map((line) => JSON.parse(line));
}
afterEach(() => { if (oldHome === undefined) delete process.env.SWITCHBOARD_HOME; else process.env.SWITCHBOARD_HOME = oldHome; if (home) rmSync(home, { recursive: true, force: true }); });

test("TUI show, navigation and cleanup publish ordered bindings", async () => {
  setup();
  let sessionID = "ses_one";
  const cleanup = tui.setup({ ui: { router: { current: () => ({ type: "session", sessionID }) } } });
  sessionID = "ses_two";
  await Bun.sleep(300);
  cleanup();
  const lines = records();
  expect(lines.map((r) => [r.payload.event, r.payload.session_id, r.payload.generation])).toEqual([
    ["show", "ses_one", 1], ["detach", "ses_one", 2], ["show", "ses_two", 3], ["detach", "ses_two", 4],
  ]);
  expect(new Set(lines.map((r) => r.payload.tui_id)).size).toBe(1);
  expect(lines.filter((r) => r.payload.event === "show").map((r) => [r.payload.reason, r.payload.cwd])).toEqual([["start", process.cwd()], ["route", process.cwd()]]);
  expect(lines.every((r) => r.kind === "binding" && r.pid === process.pid)).toBe(true);
});

test("web permission replies once and closes its approval", async () => {
  setup();
  mkdirSync(join(home, "approvals"));
  writeFileSync(join(home, "approvals", ".alive"), "{}");
  writeFileSync(join(home, "config.json"), '{"webApprovals":true}');
  const replies: unknown[] = [];
  const waiting = waitForPermission({ id: "per_1", sessionID: "ses_1", action: "bash", resources: ["ls"] }, "/project", { reply: async (input) => { replies.push(input); } }, () => false);
  const first = records()[0];
  writeFileSync(join(home, "approvals", `${first.payload.request_id}.json`), '{"behavior":"allow"}');
  await waiting;
  expect(replies).toEqual([{ sessionID: "ses_1", requestID: "per_1", decision: "once" }]);
  expect(records().map((r) => r.payload.event)).toEqual(["waiting", "ended"]);
  expect(records()[1].payload.outcome).toBe("resolved");
});

test("a terminal reply cancels the dashboard wait", async () => {
  setup();
  mkdirSync(join(home, "approvals"));
  writeFileSync(join(home, "approvals", ".alive"), "{}");
  writeFileSync(join(home, "config.json"), '{"webApprovals":true}');
  let cancelled = false;
  const replies: unknown[] = [];
  const waiting = waitForPermission({ id: "per_1", sessionID: "ses_1", action: "bash", resources: [] }, "/project", { reply: async (input) => { replies.push(input); } }, () => cancelled);
  cancelled = true;
  await waiting;
  expect(replies).toEqual([]);
  expect(records()[1].payload.outcome).toBe("cancelled");
});

test("oversized native events retain identifying correlation fields", async () => {
  setup();
  const { write } = await import("../../harness-plugins/opencode/switchboard");
  write({ type: "tool.execute.before", data: { sessionID: "ses_1", messageID: "msg_1", turn_id: "user_1", id: "call_1", tool: "bash", input: Array(100).fill("x".repeat(2000)) } });
  expect(records()[0].payload).toEqual({ type: "tool.execute.before", data: { sessionID: "ses_1", messageID: "msg_1", turn_id: "user_1", id: "call_1", tool: "bash" }, truncated: true });
});

test("other native permission actions can be answered with denial feedback", async () => {
  setup();
  mkdirSync(join(home, "approvals"));
  writeFileSync(join(home, "approvals", ".alive"), "{}");
  writeFileSync(join(home, "config.json"), '{"webApprovals":true}');
  const replies: unknown[] = [];
  const waiting = waitForPermission({ id: "per_2", sessionID: "ses_1", action: "custom", resources: [] }, "/project", { reply: async (input) => { replies.push(input); } }, () => false);
  const first = records()[0];
  expect(first.payload.native_request_id).toBe("per_2");
  expect(first.payload.hook_caps).toEqual(["deny_message"]);
  writeFileSync(join(home, "approvals", `${first.payload.request_id}.json`), JSON.stringify({ behavior: "deny", message: "Please revise" }));
  await waiting;
  expect(replies).toEqual([{ sessionID: "ses_1", requestID: "per_2", decision: "reject", message: "Please revise" }]);
});


test("strings are recursively shortened before writing", async () => {
  setup();
  const { write } = await import("../../harness-plugins/opencode/switchboard");
  write({ type: "example", data: { text: "x".repeat(2100), nested: ["y".repeat(2100)] } });
  expect(records()[0].payload.data.text).toEndWith("…[+100 chars]");
  expect(records()[0].payload.data.nested[0]).toEndWith("…[+100 chars]");
});

test("oversized event fallback retains location and permission source", async () => {
  setup();
  const { write } = await import("../../harness-plugins/opencode/switchboard");
  write({ type: "permission.asked", data: { sessionID: "ses_1", id: "per_1", location: { directory: "/project" }, source: { type: "tool", messageID: "msg_1", id: "call_1" }, data: Array(100).fill("x".repeat(2000)) } });
  expect(records()[0].payload.data).toEqual({ sessionID: "ses_1", id: "per_1", location: { directory: "/project" }, source: { type: "tool", messageID: "msg_1", id: "call_1" } });
});

test("a malformed event does not stop the server subscription", async () => {
  setup();
  const { default: server } = await import("../../harness-plugins/opencode/switchboard");
  const malformed = { get type(): string { throw new Error("bad event"); }, data: {} };
  async function* events() { yield malformed; yield { type: "session.idle", data: { sessionID: "ses_1" } }; }
  const cleanup = await server.setup({ location: { directory: "/project" }, event: { subscribe: events }, session: { hook: async () => {} }, tool: { hook: async () => {} }, permission: { reply: async () => {} } });
  await Bun.sleep(50);
  cleanup();
  expect(records().some((r) => r.payload.type === "session.idle")).toBe(true);
});

test("TUI router failures and cleanup remain safe", () => {
  setup();
  const cleanup = tui.setup({ ui: { router: { current: () => { throw new Error("router"); } } } });
  expect(() => cleanup()).not.toThrow();
});

test("disabled web approvals do not create a dashboard request", async () => {
  setup();
  mkdirSync(join(home, "approvals"));
  writeFileSync(join(home, "approvals", ".alive"), "{}");
  writeFileSync(join(home, "config.json"), '{"webApprovals":false}');
  const replies: unknown[] = [];
  await waitForPermission({ id: "per_1", sessionID: "ses_1", action: "bash", resources: [] }, "/project", { reply: async (input) => { replies.push(input); } }, () => false);
  expect(replies).toEqual([]);
  expect(readdirSync(home)).not.toContain("spool");
});

test("a stale heartbeat leaves the permission to OpenCode", async () => {
  setup();
  mkdirSync(join(home, "approvals"));
  writeFileSync(join(home, "approvals", ".alive"), "{}");
  writeFileSync(join(home, "config.json"), '{"webApprovals":true}');
  const originalNow = Date.now;
  try {
    Date.now = () => originalNow() + 60_000;
    const replies: unknown[] = [];
    await waitForPermission({ id: "per_1", sessionID: "ses_1", action: "bash", resources: [] }, "/project", { reply: async (input) => { replies.push(input); } }, () => false);
    expect(replies).toEqual([]);
    expect(readdirSync(home)).not.toContain("spool");
  } finally { Date.now = originalNow; }
});

test("permission expiry closes the dashboard request without a reply", async () => {
  setup();
  mkdirSync(join(home, "approvals"));
  writeFileSync(join(home, "approvals", ".alive"), "{}");
  writeFileSync(join(home, "config.json"), '{"webApprovals":true}');
  const originalNow = Date.now;
  const start = originalNow();
  let calls = 0;
  try {
    Date.now = () => ++calls <= 2 ? start : start + 600_001;
    const replies: unknown[] = [];
    await waitForPermission({ id: "per_1", sessionID: "ses_1", action: "bash", resources: [] }, "/project", { reply: async (input) => { replies.push(input); } }, () => false);
    expect(replies).toEqual([]);
    expect(records().map((r) => [r.payload.event, r.payload.outcome])).toEqual([["waiting", undefined], ["ended", "timeout"]]);
  } finally { Date.now = originalNow; }
});

test("an already replied permission ignores a dashboard decision", async () => {
  setup();
  mkdirSync(join(home, "approvals"));
  writeFileSync(join(home, "approvals", ".alive"), "{}");
  writeFileSync(join(home, "config.json"), '{"webApprovals":true}');
  const replies: unknown[] = [];
  const waiting = waitForPermission({ id: "per_1", sessionID: "ses_1", action: "bash", resources: [] }, "/project", { reply: async (input) => { replies.push(input); } }, () => true);
  await waiting;
  expect(replies).toEqual([]);
  expect(records().map((r) => [r.payload.event, r.payload.outcome])).toEqual([["waiting", undefined], ["ended", "cancelled"]]);
});

test("TUI periodically refreshes a binding with a new generation", async () => {
  setup();
  const originalNow = Date.now;
  let now = originalNow();
  try {
    Date.now = () => now;
    const cleanup = tui.setup({ ui: { router: { current: () => ({ type: "session", sessionID: "ses_1" }) } } });
    now += 30_001;
    await Bun.sleep(300);
    cleanup();
    expect(records().map((r) => [r.payload.event, r.payload.generation])).toEqual([["show", 1], ["show", 2], ["detach", 3]]);
    expect(records()[1].payload).toMatchObject({ reason: "heartbeat", cwd: process.cwd() });
  } finally { Date.now = originalNow; }
});

test("server filters unrelated events and deduplicates pending permissions", async () => {
  setup();
  mkdirSync(join(home, "approvals"));
  writeFileSync(join(home, "approvals", ".alive"), "{}");
  writeFileSync(join(home, "config.json"), '{"webApprovals":true}');
  const { default: server } = await import("../../harness-plugins/opencode/switchboard");
  const request = { id: "per_1", sessionID: "ses_1", action: "bash", resources: [] };
  async function* events() {
    yield { type: "session.text.delta", data: { sessionID: "ses_1", text: "unneeded" } };
    yield { type: "permission.asked", data: request };
    yield { type: "permission.asked", data: request };
    yield { type: "permission.replied", data: { requestID: "per_1", sessionID: "ses_1", reply: "once" } };
  }
  const cleanup = await server.setup({ location: { directory: "/project" }, event: { subscribe: events }, session: { hook: async () => {} }, tool: { hook: async () => {} }, permission: { reply: async () => {} } });
  await Bun.sleep(350);
  cleanup();
  const lines = records();
  expect(lines.some((r) => r.payload.type === "session.text.delta")).toBe(false);
  expect(lines.filter((r) => r.kind === "approval" && r.payload.event === "waiting")).toHaveLength(1);
  expect(lines.filter((r) => r.kind === "approval" && r.payload.event === "ended").map((r) => r.payload.outcome)).toEqual(["cancelled"]);
});


test("server forwards execution failures", async () => {
  setup();
  const { default: server } = await import("../../harness-plugins/opencode/switchboard");
  async function* events() { yield { type: "session.execution.failed", data: { sessionID: "ses_1" } }; }
  const cleanup = await server.setup({ location: { directory: "/project" }, event: { subscribe: events }, session: { hook: async () => {} }, tool: { hook: async () => {} }, permission: { reply: async () => {} } });
  await Bun.sleep(30);
  cleanup();
  expect(records().map((r) => r.payload.type)).toEqual(["session.execution.failed"]);
});

test("server attaches the latest completed assistant text to its session's stop and clears it", async () => {
  setup();
  const { default: server } = await import("../../harness-plugins/opencode/switchboard");
  const ended = (sessionID: string, text: string) => ({ type: "session.text.ended", data: { sessionID, assistantMessageID: "msg_1", ordinal: 0, text } });
  async function* events() {
    yield ended("ses_1", "old");
    yield ended("ses_2", "other");
    yield ended("ses_1", "x".repeat(2100));
    yield { id: "idle_1", type: "session.idle", data: { sessionID: "ses_1" } };
    yield { id: "idle_2", type: "session.idle", data: { sessionID: "ses_1" } };
    yield { type: "session.execution.succeeded", data: { sessionID: "ses_2" } };
  }
  const cleanup = await server.setup({ location: { directory: "/project" }, event: { subscribe: events }, session: { hook: async () => {} }, tool: { hook: async () => {} }, permission: { reply: async () => {} } });
  await Bun.sleep(30);
  cleanup();
  const lines = records().map((r) => r.payload);
  expect(lines).toHaveLength(3);
  expect(lines[0].data.last_assistant_message).toBe("x".repeat(2000));
  expect(lines[1].data.last_assistant_message).toBeUndefined();
  expect(lines[2].data.last_assistant_message).toBe("other");
});


test("a no-op dashboard decision cancels the wait", async () => {
  setup();
  mkdirSync(join(home, "approvals"));
  writeFileSync(join(home, "approvals", ".alive"), "{}");
  writeFileSync(join(home, "config.json"), '{"webApprovals":true}');
  const replies: unknown[] = [];
  const waiting = waitForPermission({ id: "per_1", sessionID: "ses_1", action: "bash", resources: [] }, "/project", { reply: async (input) => { replies.push(input); } }, () => false);
  const requestId = records()[0].payload.request_id;
  writeFileSync(join(home, "approvals", `${requestId}.json`), '{"behavior":"none"}');
  await waiting;
  expect(replies).toEqual([]);
  expect(records()[1].payload.outcome).toBe("cancelled");
});

test("instances deduplicate events and permissions across subscriptions", async () => {
  setup();
  mkdirSync(join(home, "approvals"));
  writeFileSync(join(home, "approvals", ".alive"), "{}");
  writeFileSync(join(home, "config.json"), '{"webApprovals":true}');
  const { default: server } = await import("../../harness-plugins/opencode/switchboard");
  const request = { id: "per_shared", sessionID: "ses_shared", action: "bash", resources: [] };
  async function* events() {
    yield { id: "evt_shared", type: "session.created", data: { sessionID: "ses_shared", cwd: "/project" } };
    yield { type: "session.idle", data: { sessionID: "ses_shared" } };
    yield { id: "evt_permission", type: "permission.asked", data: request };
    yield { id: "evt_reply", type: "permission.replied", data: { sessionID: "ses_shared", requestID: request.id, reply: "once" } };
  }
  const ctx = { location: { directory: "/project" }, event: { subscribe: events }, session: { hook: async () => {} }, tool: { hook: async () => {} }, permission: { reply: async () => {} } };
  const cleanups = await Promise.all([server.setup(ctx), server.setup(ctx)]);
  await Bun.sleep(350);
  cleanups.forEach((cleanup) => cleanup());
  const lines = records();
  for (const type of ["session.created", "session.idle", "permission.asked"]) expect(lines.filter((r) => r.payload.type === type)).toHaveLength(1);
  expect(lines.filter((r) => r.kind === "approval" && r.payload.event === "waiting")).toHaveLength(1);
  expect(lines.find((r) => r.kind === "approval" && r.payload.event === "ended")?.payload.outcome).toBe("cancelled");
});

test("event deduplication evicts the oldest of 2000 keys", async () => {
  setup();
  const { default: server } = await import("../../harness-plugins/opencode/switchboard");
  async function* events() {
    for (let i = 0; i <= 2000; i++) yield { id: `evict_${i}`, type: "session.idle", data: { sessionID: "ses_evict" } };
    yield { id: "evict_1", type: "session.idle", data: { sessionID: "ses_evict" } };
    yield { id: "evict_0", type: "session.idle", data: { sessionID: "ses_evict" } };
  }
  const cleanup = await server.setup({ location: { directory: "/project" }, event: { subscribe: events }, session: { hook: async () => {} }, tool: { hook: async () => {} }, permission: { reply: async () => {} } });
  await Bun.sleep(100);
  cleanup();
  expect(records().filter((r) => r.payload.id === "evict_0")).toHaveLength(2);
  expect(records().filter((r) => r.payload.id === "evict_1")).toHaveLength(1);
});

test("hooks and stop events use the current user prompt per session", async () => {
  setup();
  const { default: server } = await import("../../harness-plugins/opencode/switchboard");
  const hooks = new Map<string, (data: Record<string, unknown>) => void>();
  let send!: (event: { id: string; type: string; data: object }) => void;
  const queue: Array<{ id: string; type: string; data: object }> = [];
  let wake: (() => void) | undefined;
  async function* events() { while (true) { if (!queue.length) await new Promise<void>((resolve) => { wake = resolve; }); yield queue.shift()!; } }
  send = (event) => { queue.push(event); wake?.(); };
  const ctx = { location: { directory: "/project" }, event: { subscribe: events }, session: { hook: async (name: string, cb: (data: Record<string, unknown>) => void) => { hooks.set(name, cb); } }, tool: { hook: async (name: string, cb: (data: Record<string, unknown>) => void) => { hooks.set(name, cb); } }, permission: { reply: async () => {} } };
  const cleanup = await server.setup(ctx);
  for (const [i, prompt] of ["user_1", "user_2"].entries()) {
    hooks.get("prompt")!({ sessionID: "ses_stamp", messageID: prompt });
    for (const hook of ["execute.before", "execute.after"]) hooks.get(hook)!({ sessionID: "ses_stamp", messageID: `assistant_${i}`, id: `call_${i}`, tool: "bash" });
    send({ id: `stop_${i}`, type: "session.idle", data: { sessionID: "ses_stamp" } });
    await Bun.sleep(10);
  }
  cleanup();
  const lines = records().map((r) => r.payload);
  expect(lines.filter((r) => r.type.startsWith("tool.") || r.type === "session.idle").map((r) => r.data.turn_id)).toEqual(["user_1", "user_1", "user_1", "user_2", "user_2", "user_2"]);
  expect(lines.filter((r) => r.type === "tool.execute.before").map((r) => r.data.messageID)).toEqual(["assistant_0", "assistant_1"]);
});
