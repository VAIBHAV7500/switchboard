import { isRecord } from "../../core/json";
import type { SpoolRecord } from "../../core/types";

type Payload = Record<string, unknown>;
type EventHandler = (data: Payload, base: Payload) => Payload | undefined;

function toolEvent(data: Payload, base: Payload, before: boolean): Payload | undefined {
  if (typeof data.tool !== "string" || typeof data.id !== "string") return undefined;
  const names: Record<string, string> = { bash: "Bash", shell: "Bash", edit: "Edit", write: "Write", task: "Agent", subagent: "Agent", patch: "Edit", apply_patch: "Edit", question: "AskUserQuestion" };
  const input = isRecord(data.input) ? { ...data.input } : {};
  if (typeof input.filePath === "string" && typeof input.file_path !== "string") input.file_path = input.filePath;
  if (typeof input.path === "string" && typeof input.file_path !== "string") input.file_path = input.path;
  const result = isRecord(data.result) ? data.result : {};
  const content = result.content;
  const output = typeof content === "string" ? content : Array.isArray(content) ? content.filter(isRecord).filter((part) => part.type === "text" && typeof part.text === "string").map((part) => part.text).join("\n") : undefined;
  const error = isRecord(data.error) && typeof data.error.message === "string" ? data.error.message : typeof data.error === "string" ? data.error : undefined;
  Object.assign(base, { hook_event_name: before ? "PreToolUse" : data.status === "error" ? "PostToolUseFailure" : "PostToolUse", tool_name: names[data.tool] ?? data.tool, tool_use_id: data.id, prompt_id: data.turn_id, tool_input: input, tool_response: data.status === "error" ? error : output ?? data.result, ...(error ? { error } : {}) });
  return base;
}

const stop: EventHandler = (data, base) => Object.assign(base, { hook_event_name: "Stop", prompt_id: data.turn_id, ...(typeof data.last_assistant_message === "string" ? { last_assistant_message: data.last_assistant_message } : {}) });
const EVENTS: Record<string, EventHandler> = {
  "session.created": (data, base) => {
    const location = isRecord(data.location) ? data.location : {};
    const cwd = typeof data.cwd === "string" ? data.cwd : typeof location.directory === "string" ? location.directory : undefined;
    if (!cwd) return undefined;
    Object.assign(base, { hook_event_name: "SessionStart", cwd, source: "startup", session_title: data.title });
    return base;
  },
  "session.prompt": (data, base) => {
    const prompt = isRecord(data.prompt) && typeof data.prompt.text === "string" ? data.prompt.text : "";
    Object.assign(base, { hook_event_name: "UserPromptSubmit", prompt_id: data.messageID, prompt });
    return base;
  },
  "tool.execute.before": (data, base) => toolEvent(data, base, true),
  "tool.execute.after": (data, base) => toolEvent(data, base, false),
  "permission.asked": (data, base) => {
    const source = isRecord(data.source) ? data.source : {};
    if (typeof data.action !== "string") return undefined;
    Object.assign(base, { hook_event_name: "PermissionRequest", request_id: data.id, tool_name: data.action, tool_use_id: typeof source.id === "string" ? source.id : undefined, tool_input: { resources: data.resources } });
    return base;
  },
  "permission.replied": (data, base) => {
    if (data.reply !== "reject" || typeof data.requestID !== "string") return undefined;
    Object.assign(base, { hook_event_name: "PermissionDenied", request_id: data.requestID });
    return base;
  },
  "session.execution.failed": (data, base) => {
    Object.assign(base, { hook_event_name: "StopFailure", prompt_id: data.turn_id, error: typeof data.error === "string" ? data.error : isRecord(data.error) && typeof data.error.message === "string" ? data.error.message : "OpenCode execution failed" });
    return base;
  },
  "session.idle": stop,
  "session.execution.succeeded": stop,
  "session.execution.interrupted": stop,
  "session.status": (data, base) => isRecord(data.status) && data.status.type === "idle" ? stop(data, base) : undefined,
  "session.deleted": (_data, base) => Object.assign(base, { hook_event_name: "SessionEnd", reason: "deleted" }),
  "session.archived": (_data, base) => Object.assign(base, { hook_event_name: "SessionEnd", reason: "archived" }),
  "session.compaction.started": (_data, base) => Object.assign(base, { hook_event_name: "PreCompact" }),
  "session.compaction.ended": (_data, base) => Object.assign(base, { hook_event_name: "PostCompact" }),
};

/** Normalize the public v2 event and hook payloads emitted by our plugin. */
export function normalizeOpenCode(rec: SpoolRecord): SpoolRecord[] {
  if (!isRecord(rec.payload)) return [];
  if (rec.kind) return [rec];
  const event = rec.payload;
  const data = isRecord(event.data) ? event.data : isRecord(event.properties) ? event.properties : undefined;
  if (!data || typeof data.sessionID !== "string" || typeof event.type !== "string") return [];
  const handler = Object.hasOwn(EVENTS, event.type) ? EVENTS[event.type] : undefined;
  const payload = handler?.(data, { session_id: data.sessionID });
  return payload ? [{ ...rec, payload }] : [];
}
