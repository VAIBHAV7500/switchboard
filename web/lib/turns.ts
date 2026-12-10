/**
 * Turns for the Activity tab: hook events grouped by the prompt that caused them (`prompt_id`), each
 * tool call paired from PreToolUse to its PostToolUse / PostToolUseFailure by `tool_use_id`.
 */
import { oneLine } from "../../src/core/text";
import type { SaidText, ToolError } from "../../src/core/types";
import type { EventItem } from "./api";
import { EDIT_TOOLS, editDiff, parsePatch, type Diff } from "./diff";
import { promptParts } from "./prompt";
import { isShortened } from "./view";

export type StepKind = "shell" | "mcp" | "files" | "web" | "agents" | "other";
export type StepStatus = "running" | "ok" | "failed" | "blocked" | "unfinished" | "note";
export type TurnStatus = "running" | "done" | "interrupted";

export interface Step {
  key: string;
  kind: StepKind;
  /** The tool as people know it: "Bash", "Read", or "server · tool" for MCP. */
  name: string;
  /** One line: the command, file, URL, query or first argument. */
  summary: string;
  /** Bash's command as typed; otherwise the tool input as JSON. */
  input?: string;
  /** The tool input as given (the result's copy once it ran), read by each tool's view (tool-view.ts). */
  args?: unknown;
  output?: string;
  error?: string;
  /** A file edit's change: its patch once it ran, else what its input asked for. Shown instead of the input and output. */
  diff?: Diff;
  status: StepStatus;
  startedAt: string;
  endedAt?: string;
  /** Set on a subagent's own calls: the agent that made them. */
  agentId?: string;
  agentType?: string;
}

export interface Turn {
  id: string;
  prompt?: string;
  origin?: "command" | "notification" | "report";
  reportFrom?: string;
  startedAt: string;
  endedAt?: string;
  status: TurnStatus;
  steps: Step[];
  /** Claude's final message, when the Stop hook carried it. */
  reply?: string;
}

export const KIND_LABELS: Record<StepKind, string> = { shell: "Bash", mcp: "MCP", files: "Files", web: "Web", agents: "Agents", other: "Other" };

const FILE_TOOLS = new Set(["Read", "Write", "Edit", "MultiEdit", "NotebookEdit", "Glob", "Grep", "LS"]);
const SHELL_TOOLS = new Set(["Bash", "BashOutput", "KillShell", "KillBash"]);
const WEB_TOOLS = new Set(["WebFetch", "WebSearch"]);
const AGENT_TOOLS = new Set(["Task", "Agent", "Skill"]);

export function toolKind(tool: string): StepKind {
  if (tool.startsWith("mcp__")) return "mcp";
  if (SHELL_TOOLS.has(tool)) return "shell";
  if (FILE_TOOLS.has(tool)) return "files";
  if (WEB_TOOLS.has(tool)) return "web";
  if (AGENT_TOOLS.has(tool)) return "agents";
  return "other";
}

/** `mcp__github__create_issue` reads "github · create_issue". */
export function toolName(tool: string): string {
  const mcp = tool.match(/^mcp__(.+?)__(.+)$/);
  return mcp ? `${mcp[1]} · ${mcp[2]}` : tool;
}

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj => (v && typeof v === "object" && !Array.isArray(v) ? (v as Obj) : {});
const text = (v: unknown): string | undefined => (typeof v === "string" && v.trim() ? v : undefined);
const flat = (s: string) => oneLine(s, Number.MAX_SAFE_INTEGER);

const SUMMARY_KEYS = ["command", "file_path", "notebook_path", "path", "pattern", "url", "query", "description", "skill", "prompt"];

export function stepSummary(input: unknown): string {
  const o = obj(input);
  for (const key of SUMMARY_KEYS) {
    const v = text(o[key]);
    if (v) return flat(v);
  }
  const first = Object.values(o).find((v) => typeof v === "string" && v.trim());
  return typeof first === "string" ? flat(first) : "";
}

function inputText(tool: string, input: unknown): string | undefined {
  if (input === undefined) return undefined;
  const command = text(obj(input).command);
  if (SHELL_TOOLS.has(tool) && command) return command;
  return JSON.stringify(input, null, 2);
}

/** A leading `cd <dir> &&` is the same on almost every command, so the one-line summary drops it. */
export const withoutLeadingCd = (command: string) => command.replace(/^cd\s+("[^"]*"|'[^']*'|\S+)\s*&&\s*/, "");

function toolStep(e: EventItem, p: Obj): Step {
  const tool = text(p.tool_name) ?? "Tool";
  const summary = stepSummary(p.tool_input);
  return {
    key: text(p.tool_use_id) ?? `e${e.id}`,
    kind: toolKind(tool),
    name: toolName(tool),
    summary: SHELL_TOOLS.has(tool) ? withoutLeadingCd(summary) : summary,
    input: inputText(tool, p.tool_input),
    args: p.tool_input,
    diff: editDiff(tool, p.tool_input),
    status: "running",
    startedAt: e.ts,
    agentId: text(p.agent_id),
    agentType: text(p.agent_type),
  };
}

/** Events in a turn that aren't tool calls but say something happened: shown as notes between the steps. */
const NOTES: Record<string, (p: Obj) => string> = {
  PermissionRequest: (p) => `Asked permission for ${toolName(text(p.tool_name) ?? "a tool")}`,
  PermissionDenied: (p) => `Permission denied for ${toolName(text(p.tool_name) ?? "a tool")}`,
  Notification: (p) => text(p.message) ?? "Notification",
  PreCompact: () => "Compacting the conversation",
  Recap: (p) => `While you were away: ${text(p.message) ?? ""}`,
  Note: (p) => text(p.message) ?? "",
  SubagentStop: (p) => `Subagent finished${text(p.agent_type) ? `: ${p.agent_type as string}` : ""}`,
};

function finishStep(step: Step, e: EventItem, p: Obj): void {
  step.endedAt = e.ts;
  step.status = e.event === "PostToolUseFailure" ? (p.blocked === true ? "blocked" : "failed") : "ok";
  step.output = text(p.tool_output) ?? step.output;
  step.error = text(p.error) ?? step.error;
  const tool = text(p.tool_name) ?? "";
  if (!step.input) step.input = inputText(tool, p.tool_input);
  if (p.tool_input !== undefined) step.args = p.tool_input;
  // The patch wins: it has line numbers and context. Output stored before patches were kept is JSON, so the input stands in.
  if (EDIT_TOOLS.has(tool)) step.diff = parsePatch(step.output) ?? step.diff ?? editDiff(tool, p.tool_input);
}

function applyToTurn(turn: Turn, e: EventItem, p: Obj, open: Map<string, Step>): void {
  if (e.event === "UserPromptSubmit") {
    turn.prompt = text(p.prompt) ?? turn.prompt;
    turn.origin = p.report === true ? "report" : p.notification === true ? "notification" : p.command === true ? "command" : undefined;
    turn.reportFrom = typeof p.report_from === "string" ? p.report_from : undefined;
  }
  else if (e.event === "LocalCommandOutput") Object.assign(turn, { status: "done", endedAt: e.ts, reply: turn.reply ?? text(p.output) });
  else if (e.event === "Stop") Object.assign(turn, { status: "done", endedAt: e.ts, reply: text(p.last_assistant_message) ?? turn.reply });
  else if (e.event === "PreToolUse") {
    const step = toolStep(e, p);
    open.set(step.key, step);
    turn.steps.push(step);
  } else if (e.event === "PostToolUse" || e.event === "PostToolUseFailure") {
    const id = text(p.tool_use_id);
    const step = (id && open.get(id)) || toolStep(e, p);
    if (!turn.steps.includes(step)) turn.steps.push(step);
    finishStep(step, e, p);
  } else if (NOTES[e.event]) {
    turn.steps.push({ key: `e${e.id}`, kind: "other", name: "", summary: NOTES[e.event]!(p), status: "note", startedAt: e.ts });
  }
}

/**
 * Newest turn first. A turn without a Stop is still running if it is the newest one and the session is
 * live; otherwise it never finished (interrupted, or the session ended). Older commands and notifications
 * can finish without a Stop. Events with no prompt are skipped.
 */
export function buildTurns(events: EventItem[], sessionLive: boolean): Turn[] {
  const turns = new Map<string, Turn>();
  const open = new Map<string, Step>();
  for (const e of [...events].sort((a, b) => a.id - b.id)) {
    const p = obj(e.payload);
    const id = text(p.prompt_id);
    if (!id) continue;
    let turn = turns.get(id);
    if (!turn) turns.set(id, (turn = { id, startedAt: e.ts, status: "interrupted", steps: [] }));
    applyToTurn(turn, e, p, open);
  }
  const list = [...turns.values()].reverse();
  const newest = list[0];
  for (const turn of list.slice(1)) if (turn.origin === "command" || turn.origin === "notification") turn.status = "done";
  if (newest && newest.status !== "done" && sessionLive) newest.status = "running";
  for (const t of list) if (t.status !== "running") for (const s of t.steps) if (s.status === "running") s.status = "unfinished";
  return list;
}

/** A call with no recorded result takes the transcript's error: blocked by a hook or permission rule, or failed. */
export function withToolErrors(turns: Turn[], errors: Record<string, ToolError>): Turn[] {
  const settle = (s: Step): Step => {
    const e = errors[s.key];
    if (!e || (s.status !== "running" && s.status !== "unfinished")) return s;
    return { ...s, status: e.blocked ? "blocked" : "failed", error: e.text };
  };
  return turns.map((t) => ({ ...t, steps: t.steps.map(settle) }));
}

/** One row of a turn's timeline: Claude's text, a call (an Agent call holds its subagent's rows), or a subagent on its own. */
export type Entry = { type: "said"; key: string; text: string } | { type: "step"; step: Step; agent?: Entry[] } | { type: "agent"; key: string; name: string; entries: Entry[] };

/** A truncated copy (…) still counts as the same text. */
const SAME_TEXT_PREFIX = 200;
const sameText = (a: string, b: string | undefined) => b !== undefined && a.trim().slice(0, SAME_TEXT_PREFIX) === b.trim().slice(0, SAME_TEXT_PREFIX);

/**
 * The turn's reply: the Stop hook's copy (it comes first), unless the hook cut it ("…[+N chars]") and the transcript
 * has the same reply whole. A transcript that doesn't reach the turn, or holds another text, leaves the hook's copy.
 */
export function fullReply(hook: string | undefined, transcript: string | undefined): string | undefined {
  if (hook !== undefined && transcript !== undefined && isShortened(hook) && sameText(transcript, hook)) return transcript;
  return hook ?? transcript;
}

/** The displayed reply, including live text only for the newest running turn. */
export function turnReply(turn: Turn, replies: Record<string, string>, liveMessage: string | undefined, newest: boolean): string | undefined {
  return fullReply(turn.reply, replies[turn.id]) ?? (newest && turn.status === "running" ? liveMessage : undefined);
}

/**
 * What Retry sends: the prompt as you wrote it, pasted text included and internal reminders left out. None while the
 * turn runs, for turns you didn't write (reports, notifications), or when it held an image, which text can't carry.
 */
export function retryText(turn: Turn): string | undefined {
  if (turn.status === "running" || turn.origin === "report" || turn.origin === "notification" || !turn.prompt) return undefined;
  const text = promptParts(turn.prompt).map((p) => p.text).join("").trim();
  return text && !/\[Image #\d+\]/.test(text) ? text : undefined;
}

/** Claude's text goes before the call it led into, or at the end; text tied to a call that isn't loaded is left out, and so is the reply. */
function withSaid(entries: Entry[], said: SaidText[], reply: string | undefined): Entry[] {
  const before = new Map<string, Entry[]>();
  const after: Entry[] = [];
  said.forEach((s, i) => {
    if (sameText(s.text, reply)) return;
    const entry: Entry = { type: "said", key: `said-${i}`, text: s.text };
    if (s.before) before.set(s.before, [...(before.get(s.before) ?? []), entry]);
    else after.push(entry);
  });
  return [...entries.flatMap((e) => (e.type === "step" ? [...(before.get(e.step.key) ?? []), e] : [e])), ...after];
}

/**
 * A turn's steps as they happened, for reading: Claude's text before the call it led into, and each subagent's own
 * calls inside the Agent call that started it (`agents`: agent id → that call's tool_use id). A subagent whose call
 * isn't known or loaded is a group of its own, where its first call falls. The reply is left out: it shows under the turn.
 */
export function turnTimeline(steps: Step[], said: SaidText[] = [], agents: Record<string, string> = {}, reply?: string): Entry[] {
  const byAgent = new Map<string, Step[]>();
  for (const s of steps) {
    const own = byAgent.get(s.agentId ?? "");
    if (own) own.push(s);
    else byAgent.set(s.agentId ?? "", [s]);
  }
  const startedBy = new Map(Object.entries(agents).map(([agentId, call]) => [call, agentId]));
  const placed = new Set<string>([""]);
  const entriesOf = (agentId: string): Entry[] =>
    (byAgent.get(agentId) ?? []).map((step) => {
      const child = startedBy.get(step.key);
      if (!child || !byAgent.has(child) || placed.has(child)) return { type: "step", step };
      placed.add(child);
      return { type: "step", step, agent: entriesOf(child) };
    });
  const main = entriesOf("");
  for (const [agentId, own] of byAgent) {
    if (placed.has(agentId)) continue;
    placed.add(agentId);
    const first = own[0]!;
    const at = main.findIndex((e) => e.type === "step" && e.step.startedAt > first.startedAt);
    main.splice(at < 0 ? main.length : at, 0, { type: "agent", key: `agent-${agentId}`, name: first.agentType ?? "Subagent", entries: entriesOf(agentId) });
  }
  return withSaid(main, said, reply);
}

/** Tool calls among the entries, a subagent's included; notes and text don't count. */
export function callCount(entries: Entry[]): number {
  let n = 0;
  for (const e of entries) {
    if (e.type === "agent") n += callCount(e.entries);
    else if (e.type === "step") n += (e.step.status === "note" ? 0 : 1) + (e.agent ? callCount(e.agent) : 0);
  }
  return n;
}

export function kindCounts(steps: Step[]): [StepKind, number][] {
  const counts = new Map<StepKind, number>();
  for (const s of steps) if (s.status !== "note") counts.set(s.kind, (counts.get(s.kind) ?? 0) + 1);
  return (Object.keys(KIND_LABELS) as StepKind[]).filter((k) => counts.has(k)).map((k) => [k, counts.get(k)!]);
}

/** "850 ms", "12 s", "3 min 4 s". */
export function duration(fromIso: string, toIso: string | undefined): string | undefined {
  if (!toIso) return undefined;
  const ms = Date.parse(toIso) - Date.parse(fromIso);
  if (!Number.isFinite(ms) || ms < 0) return undefined;
  if (ms < 1000) return `${ms} ms`;
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s} s`;
  return s % 60 ? `${Math.floor(s / 60)} min ${s % 60} s` : `${s / 60} min`;
}
