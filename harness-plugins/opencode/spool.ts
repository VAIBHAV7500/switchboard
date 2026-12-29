import { appendFileSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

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
      if (source && typeof source === "object") for (const key of ["sessionID", "messageID", "turn_id", "id", "requestID", "tool", "status"]) {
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

