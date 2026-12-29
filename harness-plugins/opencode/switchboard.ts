import { randomBytes } from "node:crypto";
import { readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { appendFileSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";

export const SWITCHBOARD_OPENCODE_PLUGIN_VERSION = 1;
export const home = () => process.env.SWITCHBOARD_HOME || join(homedir(), ".switchboard");
function truncate(value: unknown, depth = 0): unknown {
  if (typeof value === "string") return value.length > 2000 ? `${value.slice(0, 2000)}…[+${value.length - 2000} chars]` : value;
  if (depth >= 32) return "[max depth]";
  if (Array.isArray(value)) return value.map((item) => truncate(item, depth + 1));
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, truncate(item, depth + 1)]));
  return value;
}
export function write(payload: unknown, extra: Record<string, unknown> = {}): void {
  try {
    const now = new Date();
    const dir = join(home(), "spool");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const record = { v: 1, harness: "opencode", ts: now.toISOString(), ...extra, payload: truncate(payload) };
    let line = JSON.stringify(record);
    if (Buffer.byteLength(line) > 64 * 1024 && extra.kind === "approval" && payload && typeof payload === "object") {
      line = JSON.stringify({ ...record, payload: { ...(record.payload as object), tool_input: {}, input_dropped: true } });
    }
    if (Buffer.byteLength(line) > 64 * 1024 && payload && typeof payload === "object" && "type" in payload && "data" in payload) {
      const source = (payload as { type: unknown; data: unknown }).data;
      const data: Record<string, unknown> = {};
      if (source && typeof source === "object") for (const key of ["sessionID", "messageID", "id", "requestID", "tool", "status"]) {
        const value = (source as Record<string, unknown>)[key];
        if (typeof value === "string") data[key] = value.slice(0, 2000);
      }
      if (source && typeof source === "object") for (const [key, fields] of [["location", ["directory"]], ["source", ["type", "messageID", "id"]]] as const) {
        const value = (source as Record<string, unknown>)[key];
        if (!value || typeof value !== "object") continue;
        const nested: Record<string, string> = {};
        for (const field of fields) {
          const item = (value as Record<string, unknown>)[field];
          if (typeof item === "string") nested[field] = item.slice(0, 2000);
        }
        data[key] = nested;
      }
      line = JSON.stringify({ ...record, payload: { type: (payload as { type: string }).type.slice(0, 2000), data, truncated: true } });
    }
    if (Buffer.byteLength(line) <= 64 * 1024) appendFileSync(join(dir, `${now.toISOString().slice(0, 10)}.jsonl`), `${line}\n`, { mode: 0o600 });
  } catch { /* Reporting must never break OpenCode. */ }
}


type Json = Record<string, unknown>;
interface Request { id: string; sessionID: string; action: string; resources: string[]; metadata?: Json }
interface Context {
  location: { directory: string };
  event: { subscribe(): AsyncIterable<{ type: string; data: unknown }> };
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
      if (cancelled()) { outcome = "resolved"; break; }
      try {
        const decision: unknown = JSON.parse(readFileSync(file, "utf8"));
        rmSync(file, { force: true });
        if (decision && typeof decision === "object" && "behavior" in decision) {
          const behavior = (decision as Json).behavior;
          if (behavior === "none") { outcome = "resolved"; break; }
          if (behavior === "allow" || behavior === "deny") {
            if (cancelled()) { outcome = "resolved"; break; }
            try {
              const message = (decision as Json).message;
              await permission.reply({ sessionID: request.sessionID, requestID: request.id, decision: behavior === "allow" ? "once" : "reject", ...(behavior === "deny" && typeof message === "string" && message.trim() && message.length <= 2000 ? { message: message.trim() } : {}) });
              outcome = "resolved";
            } catch { outcome = "resolved"; }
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

export default {
  id: "switchboard-server",
  async setup(ctx: Context) {
    const emit = (type: string) => (data: Json) => write({ type, data });
    try {
    await ctx.session.hook("prompt", emit("session.prompt"));
    await ctx.tool.hook("execute.before", emit("tool.execute.before"));
    await ctx.tool.hook("execute.after", emit("tool.execute.after"));
    const iterator = ctx.event.subscribe()[Symbol.asyncIterator]();
    const pending = new Map<string, { cancelled: boolean }>();
    let stopped = false;
    void (async () => {
      try {
        while (!stopped) {
          const next = await iterator.next();
          if (next.done || stopped) break;
          try {
          const event = next.value;
          if (!RELEVANT_EVENTS.has(event.type)) continue;
          write(event);
          if (event.type === "session.usage.updated" && event.data && typeof event.data === "object") {
            const data = event.data as Json;
            const tokens = data.tokens as Json | undefined;
            if (typeof data.sessionID === "string" && tokens && typeof tokens.input === "number" && typeof tokens.output === "number") {
              write({ session_id: data.sessionID, context_window: { total_input_tokens: tokens.input, total_output_tokens: tokens.output }, ...(typeof data.cost === "number" ? { cost: { total_cost_usd: data.cost } } : {}) }, { kind: "status" });
            }
          }
          if (event.type === "permission.asked") {
            const request = event.data as Request;
            if (!request || typeof request.id !== "string" || typeof request.sessionID !== "string" || typeof request.action !== "string" || !Array.isArray(request.resources)) continue;
            if (pending.has(request.id)) continue;
            const token = { cancelled: false };
            pending.set(request.id, token);
            void waitForPermission(request, ctx.location.directory, ctx.permission, () => token.cancelled || stopped)
              .catch(() => {}).finally(() => { if (pending.get(request.id) === token) pending.delete(request.id); });
          } else if (event.type === "permission.replied") {
            const id = (event.data as Json)?.requestID;
            if (typeof id === "string") { const token = pending.get(id); if (token) token.cancelled = true; }
          }
          } catch { /* A malformed event must not stop later events. */ }
        }
      } catch { /* Event subscription can close during shutdown. */ }
    })();
    return () => { try { stopped = true; void iterator.return?.()?.catch(() => {}); } catch { /* best effort */ } };
    } catch { return () => {}; }
  },
};
