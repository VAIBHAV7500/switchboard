/** Background jobs started by the main thread. Applies to every record, in or out of order. */
import { getPath, str } from "./json";
import { SUBAGENT_ID_MAX } from "./subagents";
import type { BackgroundTask, SessionState } from "./types";

export const BACKGROUND_TASKS_MAX = 50;
const LABEL_MAX = 100;

function labelOf(p: unknown, tool: string): string {
  const candidates = [str(p, ["tool_input", "description"]), str(p, ["tool_response", "summary"]), str(p, ["tool_input", "command"]), tool];
  const label = candidates.map((s) => s?.replace(/\s+/g, " ").trim()).find(Boolean) ?? tool;
  return label.length > LABEL_MAX ? `${label.slice(0, LABEL_MAX - 1)}…` : label;
}

/** Only injected notifications count; a user prompt can quote the same XML. */
export function notificationEnds(prompt: string): Array<{ id: string; status: string }> {
  if (!/^\s*<task-notification\b/.test(prompt)) return [];
  const ends: Array<{ id: string; status: string }> = [];
  for (const block of prompt.matchAll(/<task-notification\b[^>]*>([\s\S]*?)<\/task-notification>/g)) {
    const id = block[1]?.match(/<task-id>\s*([^<]+?)\s*<\/task-id>/)?.[1];
    const status = block[1]?.match(/<status>\s*([^<]+?)\s*<\/status>/)?.[1];
    if (id && status) ends.push({ id, status });
  }
  return ends;
}

export function expireTasks(s: SessionState, nowIso: string): SessionState {
  const tasks = s.backgroundTasks;
  if (!tasks?.some((t) => t.expiresAt && t.expiresAt <= nowIso)) return s;
  const remaining = tasks.filter((t) => !t.expiresAt || t.expiresAt > nowIso);
  return { ...s, backgroundTasks: remaining.length ? remaining : undefined };
}

/** Close jobs and any matching running agents (the task dialog can stop either). */
export function closeTasks(s: SessionState, ids: string[], ts: string): SessionState {
  const closed = new Set(ids);
  const tasks = s.backgroundTasks?.filter((t) => !closed.has(t.id));
  const agentsChanged = s.subagents?.some((a) => a.status === "running" && closed.has(a.id));
  if (tasks?.length === s.backgroundTasks?.length && !agentsChanged) return s;
  return {
    ...s,
    backgroundTasks: tasks?.length ? tasks : undefined,
    subagents: agentsChanged ? s.subagents?.map((a) => a.status === "running" && closed.has(a.id) ? { ...a, status: "stopped", endedAt: ts, activity: undefined } : a) : s.subagents,
  };
}

export function hasPendingWork(s: SessionState, atIso: string): boolean {
  return !!s.backgroundTasks?.some((t) => !t.expiresAt || t.expiresAt > atIso) || !!s.subagents?.some((a) => a.status === "running");
}

/** Reconcile waiting with pending work without changing any other status. */
export function settleStatus(s: SessionState, ts: string): SessionState {
  const pending = hasPendingWork(s, ts);
  if (s.status === "waiting_for_input" && pending) return { ...s, status: "background" };
  if (s.status === "background" && !pending) return { ...s, status: "waiting_for_input", statusTs: ts > s.statusTs ? ts : s.statusTs };
  return s;
}

function removeTasks(s: SessionState, ids: string[]): SessionState {
  const remaining = s.backgroundTasks?.filter((t) => !ids.includes(t.id));
  if (remaining?.length === s.backgroundTasks?.length) return s;
  return { ...s, backgroundTasks: remaining?.length ? remaining : undefined };
}

export function applyBackgroundEvent(s: SessionState, event: string, p: unknown, ts: string): SessionState {
  s = expireTasks(s, ts);
  if (event === "UserPromptSubmit") return removeTasks(s, notificationEnds(str(p, ["prompt"]) ?? "").map((e) => e.id));
  if (event !== "PostToolUse") return s;
  const tool = str(p, ["tool_name"]) ?? "";
  if (tool === "TaskStop" || tool === "KillShell") return removeTasks(s, [str(p, ["tool_input", "task_id"]) ?? str(p, ["tool_input", "shell_id"]) ?? ""]);
  if (str(p, ["agent_id"]) || tool === "Agent" || tool === "Task" || s.status === "ended") return s;
  const id = str(p, ["tool_response", "backgroundTaskId"]) ?? str(p, ["tool_response", "taskId"]);
  if (!id || id.length > SUBAGENT_ID_MAX || s.backgroundTasks?.some((t) => t.id === id)) return s;
  const timeout = getPath(p, ["tool_response", "timeoutMs"]) ?? getPath(p, ["tool_input", "timeout_ms"]);
  const end = typeof timeout === "number" && timeout > 0 && getPath(p, ["tool_response", "persistent"]) !== true ? Date.parse(ts) + timeout : NaN;
  const task: BackgroundTask = { id, tool, label: labelOf(p, tool), startedAt: ts, ...(Number.isFinite(end) && Number.isFinite(new Date(end).getTime()) ? { expiresAt: new Date(end).toISOString() } : {}) };
  return { ...s, backgroundTasks: [...(s.backgroundTasks ?? []), task].slice(-BACKGROUND_TASKS_MAX) };
}
