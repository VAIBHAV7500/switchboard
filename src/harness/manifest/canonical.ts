import type { SpoolRecord } from "../../core/types";
import { isRecord } from "../../core/json";
import { isAbsolute } from "node:path";

const events = new Set(["SessionStart", "UserPromptSubmit", "PreToolUse", "PostToolUse", "PostToolUseFailure", "PermissionRequest", "PermissionDenied", "Stop", "StopFailure", "SessionEnd", "Notification", "CwdChanged", "PreCompact", "PostCompact"]);
const fields = ["session_id", "hook_event_name", "cwd", "source", "model", "session_title", "prompt", "prompt_id", "last_assistant_message", "message", "tool_name", "tool_use_id", "tool_input", "tool_response", "error", "reason", "notification_type"] as const;
const identifying = new Set(["session_id", "hook_event_name", "cwd", "source", "model", "prompt_id", "tool_name", "tool_use_id", "reason", "notification_type"]);

const required: Record<string, readonly string[]> = {
  SessionStart: ["cwd"], UserPromptSubmit: ["prompt"],
  PreToolUse: ["tool_name", "tool_use_id"], PostToolUse: ["tool_name", "tool_use_id"],
  PostToolUseFailure: ["tool_name", "tool_use_id"], PermissionRequest: ["tool_name"],
  Stop: ["last_assistant_message"], StopFailure: ["error"], CwdChanged: ["cwd"],
};
const stringFields = ["cwd", "source", "model", "session_title", "prompt", "prompt_id", "last_assistant_message", "message", "tool_name", "tool_use_id", "error", "reason", "notification_type"] as const;

/** Check a native v1 payload without changing the permissive ingestion path. */
export function checkCanonical(payload: unknown): string[] {
  if (!isRecord(payload)) return ["payload must be a JSON object"];
  const errors: string[] = [];
  if (typeof payload.session_id !== "string" || !/^[A-Za-z0-9._-]{1,128}$/.test(payload.session_id)) errors.push("session_id must match ^[A-Za-z0-9._-]{1,128}$");
  const event = payload.hook_event_name;
  if (typeof event !== "string" || !events.has(event)) errors.push("hook_event_name must be a v1 event");
  else for (const field of required[event] ?? []) {
    if (payload[field] === undefined) errors.push(`${field} is required for ${event}`);
  }
  for (const field of stringFields) {
    if (payload[field] !== undefined && typeof payload[field] !== "string") errors.push(`${field} must be a string`);
  }
  if (typeof payload.cwd === "string" && !isAbsolute(payload.cwd)) errors.push("cwd must be an absolute path");
  if (payload.source !== undefined && payload.source !== "startup" && payload.source !== "resume") errors.push("source must be startup or resume");
  if (payload.tool_input !== undefined && !isRecord(payload.tool_input)) errors.push("tool_input must be an object");
  return errors;
}

function clean(value: unknown, depth = 0): unknown {
  if (typeof value === "string") return value.length > 2000 ? `${value.slice(0, 2000)}…[+${value.length - 2000} chars]` : value;
  if (depth >= 16) return undefined;
  if (Array.isArray(value)) return value.slice(0, 1024).map(v => clean(v, depth + 1));
  if (isRecord(value)) return Object.fromEntries(Object.entries(value).slice(0, 1024).map(([k, v]) => [k, clean(v, depth + 1)]));
  return value;
}

/** Normalize only protocol events and namespace their native session id. */
export function canonicalNormalize(harnessId: string): (rec: SpoolRecord) => SpoolRecord[] {
 return (rec) => {
  if (rec.kind || !isRecord(rec.payload)) return [];
  const data = rec.payload;
  if (typeof data.session_id !== "string" || !/^[A-Za-z0-9._-]{1,128}$/.test(data.session_id) || typeof data.hook_event_name !== "string" || !events.has(data.hook_event_name)) return [];
  let oversized = false;
  try { oversized = Buffer.byteLength(JSON.stringify(data)) > 64 * 1024; } catch { return []; }
  const payload: Record<string, unknown> = {};
  for (const key of fields) if (data[key] !== undefined && (!oversized || identifying.has(key))) payload[key] = clean(data[key]);
  payload.session_id = `${harnessId}:${data.session_id}`;
  const { pid: _pid, ...rest } = rec;
  return [{ ...rest, payload }];
 };
}
