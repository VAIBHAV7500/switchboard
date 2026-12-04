/**
 * Subagent bookkeeping (a Story's Tasks on the board). Applies to every record, in or out of order.
 * - SubagentStart/Stop carry the agent's id, so ids and statuses are exact.
 * - The description comes from the parent's Agent tool call, which no hook links to the id. It is matched
 *   by type (an exact type first, then an untyped one), first in first out, so it is cosmetic for
 *   parallel agents of one type.
 */
import { str } from "./json";
import { oneLine } from "./text";
import type { AgentCall, SessionState, SubagentItem } from "./types";

export const SUBAGENTS_MAX = 50;
export const AGENT_CALLS_MAX = 20;
export const SUBAGENT_TEXT_MAX = 300;
export const SUBAGENT_TYPE_MAX = 100;
/** Real ids are 17 characters; anything this long is not one. */
export const SUBAGENT_ID_MAX = 200;
/** A late Agent call is attached only to an agent that started this close to it (hooks in reverse order). */
export const REVERSE_MATCH_MS = 10_000;
/** A call that hasn't started an agent by then never will (interrupted). */
export const CALL_STALE_MS = 10 * 60_000;
const AGENT_TOOLS = new Set(["Agent", "Task"]);

/** Claude Code sends `agent_type: ""` for some internal agents: treat it as unknown. */
const typeFrom = (text: string | undefined): string | undefined => oneLine(text, SUBAGENT_TYPE_MAX, true);
const msBetween = (a: string, b: string): number => Math.abs(Date.parse(a) - Date.parse(b));

/** First item of exactly this type; else the first one where either side's type is unknown. */
function bestMatch<T>(items: T[], type: string | undefined, typeOf: (item: T) => string | undefined): number {
  const exact = type === undefined ? -1 : items.findIndex((x) => typeOf(x) === type);
  return exact >= 0 ? exact : items.findIndex((x) => typeOf(x) === undefined || type === undefined);
}

const isAgentCall = (p: unknown): boolean => AGENT_TOOLS.has(str(p, ["tool_name"]) ?? "");

function callOf(p: unknown, ts: string): AgentCall {
  return { type: typeFrom(str(p, ["tool_input", "subagent_type"])), description: oneLine(str(p, ["tool_input", "description"]), SUBAGENT_TEXT_MAX, true), ts };
}

/** Hooks arrived in reverse order: a running agent started moments ago is still waiting for its description. */
function withDescription(agents: SubagentItem[], call: AgentCall): SubagentItem[] | undefined {
  const waiting = agents.map((a, i) => ({ a, i })).filter(({ a }) => a.status === "running" && !a.description && msBetween(a.startedAt, call.ts) <= REVERSE_MATCH_MS);
  const pick = waiting[bestMatch(waiting, call.type, ({ a }) => a.type)];
  if (!pick) return undefined;
  return agents.map((a, j) => (j === pick.i ? { ...a, description: call.description, type: a.type ?? call.type } : a));
}

function onAgentCall(s: SessionState, p: unknown, ts: string): SessionState {
  if (!isAgentCall(p)) return s;
  const call = callOf(p, ts);
  const matched = call.description ? withDescription(s.subagents ?? [], call) : undefined;
  if (matched) return { ...s, subagents: matched };
  return { ...s, agentCalls: [...(s.agentCalls ?? []), call].slice(-AGENT_CALLS_MAX) };
}

/** A denied or failed Agent call starts no agent: forget it, so the next one doesn't take its description. */
function onAgentCallFailed(s: SessionState, p: unknown): SessionState {
  const calls = s.agentCalls ?? [];
  if (!isAgentCall(p) || calls.length === 0) return s;
  const failed = callOf(p, "");
  const same = calls.findIndex((c) => c.type === failed.type && c.description === failed.description);
  const i = same >= 0 ? same : bestMatch(calls, failed.type, (c) => c.type);
  return i < 0 ? s : { ...s, agentCalls: calls.filter((_, j) => j !== i) };
}

function onStart(s: SessionState, p: unknown, ts: string): SessionState {
  const id = str(p, ["agent_id"]);
  if (!id || id.length > SUBAGENT_ID_MAX) return s;
  const agents = s.subagents ?? [];
  const ended = s.status === "ended";
  // SendMessage resumes an agent under the same id, with no new Agent call.
  if (agents.some((a) => a.id === id)) {
    if (ended) return s;
    return { ...s, subagents: agents.map((a) => (a.id === id ? { ...a, status: "running", endedAt: undefined } : a)) };
  }
  const type = typeFrom(str(p, ["agent_type"]));
  const calls = (s.agentCalls ?? []).filter((c) => Date.parse(ts) - Date.parse(c.ts) <= CALL_STALE_MS);
  const i = bestMatch(calls, type, (c) => c.type);
  const call = calls[i];
  // A start recorded after its session ended (hooks out of order) can never get a stop.
  const agent: SubagentItem = ended
    ? { id, type: type ?? call?.type, description: call?.description, status: "stopped", startedAt: ts, endedAt: s.endedAt ?? ts }
    : { id, type: type ?? call?.type, description: call?.description, status: "running", startedAt: ts };
  return {
    ...s,
    subagents: [...agents, agent].slice(-SUBAGENTS_MAX),
    agentCalls: i >= 0 ? calls.filter((_, j) => j !== i) : calls,
  };
}

/** Stops for ids never started are Claude Code's internal agents: ignored. A repeated stop updates the message. */
function onStop(s: SessionState, p: unknown, ts: string): SessionState {
  const id = str(p, ["agent_id"]);
  const agents = s.subagents ?? [];
  if (!id || !agents.some((a) => a.id === id)) return s;
  const message = oneLine(str(p, ["last_assistant_message"]), SUBAGENT_TEXT_MAX, true);
  return {
    ...s,
    subagents: agents.map((a) => (a.id === id ? { ...a, status: "done", endedAt: ts, activity: undefined, lastMessage: message ?? a.lastMessage } : a)),
  };
}

/** A subagent's own tool calls carry its id: they become its live activity line. */
function onAgentActivity(s: SessionState, p: unknown, activity: string): SessionState {
  const id = str(p, ["agent_id"]);
  const agents = s.subagents ?? [];
  if (!id || !agents.some((a) => a.id === id && a.status === "running")) return s;
  return { ...s, subagents: agents.map((a) => (a.id === id ? { ...a, activity } : a)) };
}

/** Every way a session ends (SessionEnd, a dead process, a /clear or resume in the same process) stops its agents. */
export function stopRunning(s: SessionState, ts: string): SessionState {
  const running = s.subagents?.some((a) => a.status === "running");
  if (!running && !s.agentCalls?.length && !s.backgroundTasks?.length) return s;
  return {
    ...s,
    agentCalls: undefined,
    backgroundTasks: undefined,
    subagents: s.subagents?.map((a) => (a.status === "running" ? { ...a, status: "stopped", endedAt: ts, activity: undefined } : a)),
  };
}

/** `activity` is the summarized tool call, computed once by the caller for a subagent's PreToolUse. */
export function applySubagentEvent(s: SessionState, event: string, p: unknown, ts: string, activity?: string): SessionState {
  switch (event) {
    case "PreToolUse": {
      const withActivity = activity ? onAgentActivity(s, p, activity) : s;
      return onAgentCall(withActivity, p, ts);
    }
    case "PermissionDenied":
    case "PostToolUseFailure":
      return onAgentCallFailed(s, p);
    case "SubagentStart":
      return onStart(s, p, ts);
    case "SubagentStop":
      return onStop(s, p, ts);
    case "SessionEnd":
      return stopRunning(s, ts);
    default:
      return s;
  }
}
