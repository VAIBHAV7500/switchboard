/**
 * Pure session state machine: applyEvent(prev, record) → next state.
 * Status/activity changes apply only to records at least as new as the last status change
 * (async hooks can arrive out of order). An ended session only reacts to SessionStart (resume).
 */
import { basename } from "node:path";
import { applyBackgroundEvent, settleStatus } from "./background";
import { getPath, str } from "./json";
import { applySubagentEvent } from "./subagents";
import { clip } from "./text";
import type { SessionState, SessionStatus, SpoolRecord, TaskItem } from "./types";

export const PROMPT_MAX = 500;
export const MESSAGE_MAX = 2000;
export const ACTIVITY_MAX = 100;

type Handler = (s: SessionState, payload: unknown, rec: SpoolRecord) => SessionState;
type TaskHandler = (tasks: TaskItem[], payload: unknown) => TaskItem[];

// State fields preserve undefined without flattening whitespace.
function clipOptional(text: string | undefined, max: number): string | undefined {
  return text === undefined ? undefined : clip(text, max);
}

export function projectName(cwd: string): string {
  return cwd ? basename(cwd) : "";
}

function toolDetail(name: string, input: unknown): string | undefined {
  const field = (key: string) => str(input, [key]);
  switch (name) {
    case "Bash":
      return field("command");
    case "Read":
    case "Edit":
    case "Write":
    case "MultiEdit":
    case "NotebookEdit": {
      const path = field("file_path") ?? field("notebook_path");
      return path ? basename(path) : undefined;
    }
    case "Glob":
    case "Grep":
      return field("pattern");
    case "WebFetch":
      return field("url");
    case "WebSearch":
      return field("query");
    case "Task":
    case "Agent":
      return field("description");
    default:
      return undefined;
  }
}

/** One-line, ≤100-char description of a tool call, e.g. "Bash: npm test" or "github:create_issue". */
export function summarizeTool(name: string, input: unknown): string {
  const detail = toolDetail(name, input);
  const mcp = name.match(/^mcp__(.+?)__(.+)$/);
  const text = detail ? `${name}: ${detail}` : mcp ? `${mcp[1]}:${mcp[2]}` : name;
  return clip(text.replace(/\s+/g, " ").trim(), ACTIVITY_MAX) ?? name;
}

function processInfo(rec: SpoolRecord): Partial<SessionState> {
  return {
    ...(rec.pid !== undefined ? { pid: rec.pid } : {}),
    ...(rec.tmux ? { tmuxSocket: rec.tmux.socket, tmuxPane: rec.tmux.pane } : {}),
  };
}

export function initialState(sessionId: string, rec: SpoolRecord): SessionState {
  const cwd = str(rec.payload, ["cwd"]) ?? "";
  return {
    sessionId,
    ...(rec.harness ? { harness: rec.harness } : {}),
    status: "idle",
    statusTs: rec.ts,
    cwd,
    project: projectName(cwd),
    tasks: [],
    startedAt: rec.ts,
    updatedAt: rec.ts,
    eventCount: 0,
    ...processInfo(rec),
  };
}

const setStatus = (s: SessionState, status: SessionStatus, ts: string): SessionState => ({ ...s, status, statusTs: ts });

function matchesPending(s: SessionState, p: unknown): boolean {
  const pending = s.pendingPermission;
  if (!pending) return false;
  const id = str(p, ["tool_use_id"]);
  if (id && pending.toolUseId) return id === pending.toolUseId;
  return str(p, ["tool_name"]) === pending.toolName && str(p, ["agent_id"]) === pending.agentId;
}

const toolDone: Handler = (s, p, rec) => {
  const matches = matchesPending(s, p);
  if ((s.status === "needs_approval" && s.pendingPermission && !matches) || (str(p, ["agent_id"]) && !matches)) return s;
  return setStatus({ ...s, pendingPermission: undefined }, "working", rec.ts);
};

const onSessionStart: Handler = (s, p, rec) => {
  const cwd = str(p, ["cwd"]) ?? s.cwd;
  // A resume runs in a new process: forget the old start time (or the liveness sweep reads it as PID
  // reuse) and, if the new process isn't in tmux, the old pane (or the dashboard would attach to it).
  const newProcess = rec.pid !== undefined && rec.pid !== s.pid;
  const next: SessionState = {
    ...s,
    ...(newProcess ? { pidStartedAt: undefined, tmuxSocket: undefined, tmuxPane: undefined, backgroundTasks: undefined } : {}),
    ...processInfo(rec),
    cwd,
    project: projectName(cwd),
    title: str(p, ["session_title"]) ?? s.title,
    model: str(p, ["model"]) ?? s.model,
    source: str(p, ["source"]) ?? s.source,
    transcriptPath: str(p, ["transcript_path"]) ?? s.transcriptPath,
    endedAt: undefined,
    endReason: undefined,
    pendingPermission: undefined,
  };
  return setStatus(next, "idle", rec.ts);
};

const onPermissionRequest: Handler = (s, p, rec) => {
  const toolName = str(p, ["tool_name"]) ?? "tool";
  const pendingPermission = { toolName, summary: summarizeTool(toolName, getPath(p, ["tool_input"])), since: rec.ts, requestId: str(p, ["request_id"]), toolUseId: str(p, ["tool_use_id"]), agentId: str(p, ["agent_id"]) };
  return setStatus({ ...s, pendingPermission }, "needs_approval", rec.ts);
};

const onNotification: Handler = (s, p, rec) => {
  const type = str(p, ["notification_type"]);
  if (type === "permission_prompt") return s.status === "needs_approval" ? s : setStatus(s, "needs_approval", rec.ts);
  if (type === "idle_prompt") return setStatus(s, "waiting_for_input", rec.ts);
  return s;
};

/** Claude Code delivers background-agent results and agent messages as prompts; they aren't what the user asked. */
const INJECTED_PROMPT_RE = /^\s*<(task-notification|agent-message)\b/;

const onPromptSubmit: Handler = (s, p, rec) => {
  const prompt = str(p, ["prompt"]);
  const currentPrompt = prompt !== undefined && INJECTED_PROMPT_RE.test(prompt) ? s.currentPrompt : clipOptional(prompt, PROMPT_MAX);
  return setStatus({ ...s, currentPrompt, currentActivity: undefined, narration: undefined, narrationTs: undefined, narrationToolsAgo: undefined, pendingPermission: undefined }, "working", rec.ts);
};

const HANDLERS: Record<string, Handler> = {
  SessionStart: onSessionStart,
  UserPromptSubmit: onPromptSubmit,
  PreToolUse: (s, p, rec) =>
    str(p, ["agent_id"]) ? s : setStatus({ ...s, currentActivity: summarizeTool(str(p, ["tool_name"]) ?? "tool", getPath(p, ["tool_input"])) }, "working", rec.ts),
  PermissionRequest: onPermissionRequest,
  Notification: onNotification,
  PostToolUse: toolDone,
  PostToolUseFailure: toolDone,
  PermissionDenied: (s, p, rec) => {
    const requestId = str(p, ["request_id"]);
    if (requestId) return requestId === s.pendingPermission?.requestId ? setStatus({ ...s, pendingPermission: undefined }, "working", rec.ts) : s;
    return toolDone(s, p, rec);
  },
  Stop: (s, p, rec) =>
    setStatus(
      { ...s, lastMessage: clipOptional(str(p, ["last_assistant_message"]), MESSAGE_MAX) ?? s.lastMessage, currentActivity: undefined, narration: undefined, narrationTs: undefined, narrationToolsAgo: undefined, pendingPermission: undefined },
      "waiting_for_input",
      rec.ts,
    ),
  StopFailure: (s, p, rec) =>
    setStatus({ ...s, lastMessage: clipOptional(str(p, ["error"]) ?? str(p, ["message"]), MESSAGE_MAX) ?? s.lastMessage }, "error", rec.ts),
  PreCompact: (s, _p, rec) => (s.status === "compacting" ? s : setStatus({ ...s, prevStatus: s.status }, "compacting", rec.ts)),
  PostCompact: (s, _p, rec) => setStatus({ ...s, prevStatus: undefined }, s.prevStatus ?? "idle", rec.ts),
  CwdChanged: (s, p) => {
    const cwd = str(p, ["cwd"]) ?? s.cwd;
    return { ...s, cwd, project: projectName(cwd) };
  },
  SessionEnd: (s, p, rec) =>
    setStatus({ ...s, endedAt: rec.ts, endReason: str(p, ["reason"]) ?? "unknown", pendingPermission: undefined, currentActivity: undefined }, "ended", rec.ts),
};

function upsertTask(tasks: TaskItem[], id: string | undefined, subject: string | undefined, done: boolean): TaskItem[] {
  if (!id) return tasks;
  if (!tasks.some((t) => t.id === id)) return [...tasks, { id, subject: subject ?? id, done }];
  return tasks.map((t) => (t.id === id ? { ...t, subject: subject ?? t.subject, done: done || t.done } : t));
}

const TASK_HANDLERS: Record<string, TaskHandler> = {
  TaskCreated: (tasks, p) => upsertTask(tasks, str(p, ["task_id"]), str(p, ["task_subject"]), false),
  TaskCompleted: (tasks, p) => upsertTask(tasks, str(p, ["task_id"]), str(p, ["task_subject"]), true),
};

function bookkeeping(s: SessionState, rec: SpoolRecord): SessionState {
  const mode = str(rec.payload, ["permission_mode"]);
  const transcript = str(rec.payload, ["transcript_path"]);
  const nativeTranscript = str(rec.payload, ["native_transcript_path"]);
  return {
    ...s,
    ...(rec.identityUnavailable && rec.ts >= s.updatedAt ? { pid: undefined, pidStartedAt: undefined, tmuxSocket: undefined, tmuxPane: undefined } : {}),
    updatedAt: rec.ts > s.updatedAt ? rec.ts : s.updatedAt,
    eventCount: s.eventCount + 1,
    ...(mode ? { permissionMode: mode } : {}),
    ...(!s.transcriptPath && transcript ? { transcriptPath: transcript } : {}),
    ...(!s.nativeTranscriptPath && nativeTranscript ? { nativeTranscriptPath: nativeTranscript } : {}),
    ...(s.pid === undefined && rec.pid !== undefined ? { pid: rec.pid } : {}),
    ...(!s.tmuxPane && rec.tmux ? { tmuxSocket: rec.tmux.socket, tmuxPane: rec.tmux.pane } : {}),
  };
}

/** A subagent's own tool call names the agent (`agent_id`): summarize it for its task line. */
function subagentActivity(event: string, payload: unknown): string | undefined {
  if (event !== "PreToolUse" || !str(payload, ["agent_id"])) return undefined;
  return summarizeTool(str(payload, ["tool_name"]) ?? "tool", getPath(payload, ["tool_input"]));
}

function isFresh(prev: SessionState, rec: SpoolRecord, event: string): boolean {
  if (prev.status === "ended" && event !== "SessionStart") return false;
  return rec.ts >= prev.statusTs;
}

/** Apply one spool record. Returns undefined when the payload carries no session_id. */
export function applyEvent(prev: SessionState | undefined, rec: SpoolRecord): SessionState | undefined {
  const sessionId = str(rec.payload, ["session_id"]);
  if (!sessionId) return undefined;
  const event = str(rec.payload, ["hook_event_name"]) ?? "unknown";
  const record: SpoolRecord = rec.ts ? rec : { ...rec, ts: prev?.updatedAt ?? "" };
  const base = prev ?? initialState(sessionId, record);
  let next = bookkeeping(base, record);
  const taskHandler = TASK_HANDLERS[event];
  if (taskHandler) next = { ...next, tasks: taskHandler(next.tasks, record.payload) };
  next = applySubagentEvent(next, event, record.payload, record.ts, subagentActivity(event, record.payload));
  next = applyBackgroundEvent(next, event, record.payload, record.ts);
  const handler = HANDLERS[event];
  if (!handler || !isFresh(base, record, event)) return settleStatus(next, record.ts);
  return settleStatus(handler(next, record.payload, record), record.ts);
}
