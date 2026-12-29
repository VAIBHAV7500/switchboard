import { isRecord } from "../../core/json";
import type { SpoolRecord } from "../../core/types";

/** Normalize the public v2 event and hook payloads emitted by our plugin. */
export function normalizeOpenCode(rec: SpoolRecord): SpoolRecord[] {
  if (!isRecord(rec.payload)) return [];
  if (rec.kind) return [rec];
  const event = rec.payload;
  const data = isRecord(event.data) ? event.data : isRecord(event.properties) ? event.properties : undefined;
  if (!data || typeof data.sessionID !== "string" || typeof event.type !== "string") return [];
  const base: Record<string, unknown> = { session_id: data.sessionID };
  const type = event.type;
  if (type === "session.created") {
    const location = isRecord(data.location) ? data.location : {};
    const cwd = typeof data.cwd === "string" ? data.cwd : typeof location.directory === "string" ? location.directory : undefined;
    if (!cwd) return [];
    Object.assign(base, { hook_event_name: "SessionStart", cwd, source: "startup", session_title: data.title });
  } else if (type === "session.prompt") {
    const prompt = isRecord(data.prompt) && typeof data.prompt.text === "string" ? data.prompt.text : "";
    Object.assign(base, { hook_event_name: "UserPromptSubmit", prompt_id: data.messageID, prompt });
  } else if (type === "tool.execute.before" || type === "tool.execute.after") {
    if (typeof data.tool !== "string" || typeof data.id !== "string") return [];
    const names: Record<string, string> = { bash: "Bash", shell: "Bash", edit: "Edit", write: "Write", task: "Agent", subagent: "Agent", patch: "Edit", apply_patch: "Edit", question: "AskUserQuestion" };
    const input = isRecord(data.input) ? { ...data.input } : {};
    if (typeof input.filePath === "string" && typeof input.file_path !== "string") input.file_path = input.filePath;
    if (typeof input.path === "string" && typeof input.file_path !== "string") input.file_path = input.path;
    const result = isRecord(data.result) ? data.result : {};
    const content = result.content;
    const output = typeof content === "string" ? content : Array.isArray(content) ? content.filter(isRecord).filter((part) => part.type === "text" && typeof part.text === "string").map((part) => part.text).join("\n") : undefined;
    const error = isRecord(data.error) && typeof data.error.message === "string" ? data.error.message : typeof data.error === "string" ? data.error : undefined;
    Object.assign(base, { hook_event_name: type.endsWith("before") ? "PreToolUse" : data.status === "error" ? "PostToolUseFailure" : "PostToolUse", tool_name: names[data.tool] ?? data.tool, tool_use_id: data.id, prompt_id: data.messageID, tool_input: input, tool_response: data.status === "error" ? error : output ?? data.result, ...(error ? { error } : {}) });
  } else if (type === "permission.asked") {
    const source = isRecord(data.source) ? data.source : {};
    if (typeof data.action !== "string") return [];
    Object.assign(base, { hook_event_name: "PermissionRequest", request_id: data.id, tool_name: data.action, tool_use_id: typeof source.id === "string" ? source.id : undefined, tool_input: { resources: data.resources } });
  } else if (type === "permission.replied" && ["once", "always", "reject"].includes(String(data.reply)) && typeof data.requestID === "string") {
    Object.assign(base, { hook_event_name: data.reply === "reject" ? "PermissionDenied" : "PermissionResolved", request_id: data.requestID });
  } else if (type === "session.execution.failed") {
    Object.assign(base, { hook_event_name: "StopFailure", error: typeof data.error === "string" ? data.error : isRecord(data.error) && typeof data.error.message === "string" ? data.error.message : "OpenCode execution failed" });
  } else if (type === "session.idle" || type === "session.execution.succeeded" || type === "session.execution.interrupted" || (type === "session.status" && isRecord(data.status) && data.status.type === "idle")) {
    base.hook_event_name = "Stop";
  } else if (type === "session.deleted" || type === "session.archived") {
    Object.assign(base, { hook_event_name: "SessionEnd", reason: type === "session.archived" ? "archived" : "deleted" });
  } else if (type === "session.compaction.started") base.hook_event_name = "PreCompact";
  else if (type === "session.compaction.ended") base.hook_event_name = "PostCompact";
  else return [];
  return [{ ...rec, payload: base }];
}
