import { isRecord } from "../../core/json";
import type { SpoolRecord } from "../../core/types";

const EVENTS = new Set(["SessionStart", "SessionEnd", "UserPromptSubmit", "PreToolUse", "PostToolUse", "PermissionRequest", "Stop", "SubagentStart", "SubagentStop", "PreCompact", "PostCompact", "Interrupt"]);

/** Convert Codex's hook payload to the shared Claude-shaped event contract. */
export function normalizeCodex(rec: SpoolRecord): SpoolRecord[] {
  if (!isRecord(rec.payload)) return [];
  const native = rec.payload;
  if (rec.kind) return [{ ...rec, payload: { ...native } }];
  if (typeof native.hook_event_name !== "string" || !EVENTS.has(native.hook_event_name)) return [];
  const payload: Record<string, unknown> = { ...native };
  delete payload.transcript_path;
  if (typeof native.transcript_path === "string") payload.native_transcript_path = native.transcript_path;
  if (typeof native.turn_id === "string") payload.prompt_id = native.turn_id;
  if (native.hook_event_name === "Interrupt") payload.hook_event_name = "Stop";
  if (typeof native.tool_name === "string") {
    const tool = canonicalCodexTool(native.tool_name, native.tool_input);
    payload.tool_name = tool.toolName;
    payload.tool_input = tool.toolInput;
  }
  return [{ ...rec, ...(rec.pid === undefined ? { identityUnavailable: true } : {}), payload }];
}

export function canonicalCodexTool(toolName: string, toolInput: unknown): { toolName: string; toolInput: unknown } {
  const input = isRecord(toolInput) ? toolInput : {};
  if (["shell", "shell_command", "exec_command", "Bash"].includes(toolName)) {
    const command = input.command ?? input.cmd;
    return { toolName: "Bash", toolInput: { ...input, command: Array.isArray(command) ? command.filter((v): v is string => typeof v === "string").join(" ") : command } };
  }
  if (toolName === "apply_patch") {
    const patch = typeof input.command === "string" ? input.command : "";
    const path = patch.match(/^\*\*\* (?:Add|Update|Delete) File: (.+)$/m)?.[1];
    return { toolName: "Edit", toolInput: { ...input, ...(path ? { file_path: path } : {}) } };
  }
  if (toolName === "spawn_agent") return { toolName: "Agent", toolInput: { ...input, description: input.description ?? input.message } };
  return { toolName, toolInput };
}
