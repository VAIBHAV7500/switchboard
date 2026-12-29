import { randomBytes } from "node:crypto";
import { readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";

export { SWITCHBOARD_OPENCODE_PLUGIN_VERSION, home, write } from "./spool";
import { home, write } from "./spool";

type Json = Record<string, unknown>;
interface Request { id: string; sessionID: string; action: string; resources: string[]; metadata?: Json }
type NativeEvent = { id?: string; type: string; data: unknown };
type Shared = { seen: Set<string>; prompts: Map<string, string>; messages: Map<string, string>; pending: Map<string, { cancelled: boolean }> };
const shared = ((globalThis as typeof globalThis & { __switchboardOpenCode?: Shared }).__switchboardOpenCode ??= { seen: new Set(), prompts: new Map(), messages: new Map(), pending: new Map() });

function firstEvent(event: NativeEvent): boolean {
  const key = typeof event.id === "string" ? `id:${event.id}` : `data:${event.type}:${JSON.stringify(event.data)}`;
  if (shared.seen.has(key)) return false;
  shared.seen.add(key);
  if (shared.seen.size > 2000) shared.seen.delete(shared.seen.values().next().value!);
  return true;
}

interface Context {
  location: { directory: string };
  event: { subscribe(): AsyncIterable<NativeEvent> };
  session: { hook(name: string, cb: (event: Json) => void): Promise<unknown> };
  tool: { hook(name: string, cb: (event: Json) => void): Promise<unknown> };
  permission: { reply(input: { sessionID: string; requestID: string; decision: "once" | "reject"; message?: string }): Promise<unknown> };
}
const RELEVANT_EVENTS = new Set([
  "session.created", "session.idle", "session.status", "session.execution.succeeded", "session.execution.failed", "session.execution.interrupted",
  "session.deleted", "session.archived", "session.compaction.started", "session.compaction.ended", "session.usage.updated",
  "permission.asked", "permission.replied",
]);
const WAIT_MS = 600_000;
const POLL_MS = 250;
const enabled = (dir: string) => {
  try { return JSON.parse(readFileSync(join(dir, "config.json"), "utf8")).webApprovals === true; } catch { return false; }
};
const alive = (dir: string) => {
  try { return Date.now() - statSync(join(dir, "approvals", ".alive")).mtimeMs <= 15_000; } catch { return false; }
};

export async function waitForPermission(request: Request, cwd: string, permission: Context["permission"], cancelled: () => boolean): Promise<void> {
  const dir = home();
  if (!enabled(dir) || !alive(dir)) return;
  const id = randomBytes(8).toString("hex");
  const deadline = Date.now() + WAIT_MS;
  const file = join(dir, "approvals", `${id}.json`);
  write({ event: "waiting", request_id: id, session_id: request.sessionID, tool_name: request.action, tool_input: { resources: request.resources, ...request.metadata }, cwd, native_request_id: request.id, hook_caps: ["deny_message"], wait_until: new Date(deadline).toISOString() }, { kind: "approval" });
  let outcome = "timeout";
  try {
    while (Date.now() < deadline) {
      if (cancelled()) { outcome = "cancelled"; break; }
      try {
        const decision: unknown = JSON.parse(readFileSync(file, "utf8"));
        rmSync(file, { force: true });
        if (decision && typeof decision === "object" && "behavior" in decision) {
          const behavior = (decision as Json).behavior;
          if (behavior === "none") { outcome = "cancelled"; break; }
          if (behavior === "allow" || behavior === "deny") {
            if (cancelled()) { outcome = "cancelled"; break; }
            try {
              const message = (decision as Json).message;
              await permission.reply({ sessionID: request.sessionID, requestID: request.id, decision: behavior === "allow" ? "once" : "reject", ...(behavior === "deny" && typeof message === "string" && message.trim() && message.length <= 2000 ? { message: message.trim() } : {}) });
              outcome = "resolved";
            } catch { outcome = "cancelled"; }
            break;
          }
        }
      } catch { /* No decision yet. */ }
      if (!alive(dir)) { outcome = "timeout"; break; }
      await new Promise((resolve) => setTimeout(resolve, POLL_MS));
    }
  } finally {
    try { rmSync(file, { force: true }); } catch { /* best effort */ }
    write({ event: "ended", request_id: id, session_id: request.sessionID, outcome }, { kind: "approval" });
  }
}

async function registerHooks(ctx: Context): Promise<void> {
  const emit = (type: string) => (data: Json) => {
    const turn_id = typeof data.sessionID === "string" ? shared.prompts.get(data.sessionID) : undefined;
    write({ type, data: turn_id ? { ...data, turn_id } : data });
  };
  await ctx.session.hook("prompt", (data) => {
    if (typeof data.sessionID === "string" && typeof data.messageID === "string") shared.prompts.set(data.sessionID, data.messageID);
    write({ type: "session.prompt", data });
  });
  await ctx.tool.hook("execute.before", emit("tool.execute.before"));
  await ctx.tool.hook("execute.after", emit("tool.execute.after"));
}

function usageStatus(event: { type: string; data: unknown }): Json | undefined {
  if (event.type !== "session.usage.updated" || !event.data || typeof event.data !== "object") return;
  const data = event.data as Json;
  const tokens = data.tokens as Json | undefined;
  if (typeof data.sessionID !== "string" || !tokens || typeof tokens.input !== "number" || typeof tokens.output !== "number") return;
  return {
    session_id: data.sessionID,
    context_window: { total_input_tokens: tokens.input, total_output_tokens: tokens.output },
    ...(typeof data.cost === "number" ? { cost: { total_cost_usd: data.cost } } : {}),
  };
}

function trackPermission(event: { type: string; data: unknown }, ctx: Context, pending: Map<string, { cancelled: boolean }>, isStopped: () => boolean): void {
  if (event.type === "permission.asked") {
    const request = event.data as Request;
    if (!request || typeof request.id !== "string" || typeof request.sessionID !== "string" || typeof request.action !== "string" || !Array.isArray(request.resources) || pending.has(request.id)) return;
    const token = { cancelled: false };
    pending.set(request.id, token);
    void waitForPermission(request, ctx.location.directory, ctx.permission, () => token.cancelled || isStopped())
      .catch(() => {}).finally(() => { if (pending.get(request.id) === token) pending.delete(request.id); });
  } else if (event.type === "permission.replied") {
    const id = (event.data as Json)?.requestID;
    if (typeof id === "string") {
      const token = pending.get(id);
      if (token) token.cancelled = true;
    }
  }
}

function handleEvent(event: NativeEvent, ctx: Context, isStopped: () => boolean): void {
  if (event.type !== "session.text.ended" && !RELEVANT_EVENTS.has(event.type)) return;
  if (!firstEvent(event)) return;
  const { pending, messages } = shared;
  const data = event.data && typeof event.data === "object" ? event.data as Json : undefined;
  const sessionID = typeof data?.sessionID === "string" ? data.sessionID : undefined;
  if (event.type === "session.text.ended") {
    if (sessionID && typeof data?.assistantMessageID === "string" && typeof data.text === "string") {
      messages.set(sessionID, data.text.slice(0, 2000));
    }
    return;
  }
  if (!RELEVANT_EVENTS.has(event.type)) return;
  const stop = event.type === "session.idle" || event.type === "session.execution.succeeded" || event.type === "session.execution.interrupted" ||
    (event.type === "session.status" && data?.status && typeof data.status === "object" && (data.status as Json).type === "idle");
  const message = sessionID && stop ? messages.get(sessionID) : undefined;
  const turn_id = sessionID && (stop || event.type === "session.execution.failed") ? shared.prompts.get(sessionID) : undefined;
  write(message !== undefined || turn_id ? { ...event, data: { ...data, ...(message !== undefined ? { last_assistant_message: message } : {}), ...(turn_id ? { turn_id } : {}) } } : event);
  if (sessionID && (event.type === "session.deleted" || event.type === "session.archived")) shared.prompts.delete(sessionID);
  if (sessionID && (stop || event.type === "session.execution.failed" || event.type === "session.deleted" || event.type === "session.archived")) messages.delete(sessionID);
  const status = usageStatus(event);
  if (status) write(status, { kind: "status" });
  trackPermission(event, ctx, pending, isStopped);
}

async function eventLoop(iterator: AsyncIterator<NativeEvent>, ctx: Context, isStopped: () => boolean): Promise<void> {
  try {
    while (!isStopped()) {
      const next = await iterator.next();
      if (next.done || isStopped()) break;
      try { handleEvent(next.value, ctx, isStopped); } catch { /* A malformed event must not stop later events. */ }
    }
  } catch { /* Event subscription can close during shutdown. */ }
}

export default {
  id: "switchboard-server",
  async setup(ctx: Context) {
    try {
      await registerHooks(ctx);
      const iterator = ctx.event.subscribe()[Symbol.asyncIterator]();
      let stopped = false;
      void eventLoop(iterator, ctx, () => stopped);
      return () => { try { stopped = true; void iterator.return?.()?.catch(() => {}); } catch { /* best effort */ } };
    } catch { return () => {}; }
  },
};
