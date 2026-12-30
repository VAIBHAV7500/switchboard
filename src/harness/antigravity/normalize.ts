import { isRecord } from "../../core/json";
import type { SpoolRecord } from "../../core/types";

export function canonicalAntigravityTool(toolName: string, toolInput: unknown): { toolName: string; toolInput: unknown } {
  const input = isRecord(toolInput) ? toolInput : {};
  if (toolName === "run_command") {
    const { CommandLine, Cwd, ...rest } = input;
    return { toolName: "Bash", toolInput: { ...rest, command: CommandLine, cwd: Cwd ?? undefined } };
  }
  if (["edit_file", "replace_file_content", "multi_replace_file_content"].includes(toolName)) return { toolName: "Edit", toolInput: { ...input, file_path: input.Path ?? input.TargetFile ?? input.AbsolutePath } };
  if (["write_file", "write_to_file"].includes(toolName)) return { toolName: "Write", toolInput: { ...input, file_path: input.Path ?? input.TargetFile, content: input.Content } };
  return { toolName, toolInput };
}

export function normalizeAntigravity(rec: SpoolRecord): SpoolRecord[] {
  if (rec.kind) return [rec];
  if (!isRecord(rec.payload)) return [];
  const native = rec.payload;
  if (typeof native.conversationId !== "string" || !native.conversationId || typeof native.hookEventName !== "string") return [];
  const child = typeof native.rootConversationId === "string" && !!native.rootConversationId && native.rootConversationId !== native.conversationId;
  const payload: Record<string, unknown> = { ...native, session_id: child ? native.rootConversationId : native.conversationId, ...(child ? { agent_id: native.conversationId } : {}), ...(typeof native.modelName === "string" ? { model: native.modelName } : {}), ...(typeof native.transcriptPath === "string" ? { native_transcript_path: native.transcriptPath } : {}) };
  delete payload.conversationId;
  delete payload.hookEventName;
  delete payload.transcript_path;
  const error = typeof native.error === "string" && native.error.trim() ? native.error : undefined;
  delete payload.error;
  let event = native.hookEventName;
  if (event === "SessionStart") { event = child ? "SubagentStart" : event; payload.source = "startup"; }
  else if (event === "PreInvocation") { if (child || native.invocationNum !== 0) return []; event = "UserPromptSubmit"; payload.prompt = native.lastUserInput; }
  else if (event === "PreToolUse" || event === "PostToolUse") {
    if (!isRecord(native.toolCall) || typeof native.toolCall.name !== "string" || typeof native.toolCall.id !== "string") return [];
    const tool = canonicalAntigravityTool(native.toolCall.name, native.toolCall.args);
    payload.tool_name = tool.toolName; payload.tool_input = tool.toolInput; payload.tool_use_id = native.toolCall.id;
    if (event === "PostToolUse" && error !== undefined) { event = "PostToolUseFailure"; payload.error = error; }
  } else if (event === "Stop") {
    event = child ? "SubagentStop" : native.terminationReason === "ERROR" ? "StopFailure" : "Stop";
    payload.stop_reason = native.terminationReason;
    payload.fully_idle = native.fullyIdle;
    if (error !== undefined) payload.error = error;
  } else return [];
  payload.hook_event_name = event;
  if (child) { const { pid: _pid, tmux: _tmux, identityUnavailable: _identity, ...rest } = rec; return [{ ...rest, payload }]; }
  return [{ ...rec, ...(rec.pid === undefined ? { identityUnavailable: true } : {}), payload }];
}
