#!/usr/bin/env bun
/**
 * Switchboard PermissionRequest hook: lets the dashboard answer a permission prompt.
 *
 * When $SWITCHBOARD_HOME/config.json does not have `"webApprovals": true` (`sb approvals on`), it exits at once
 * with no output, and Claude's own dialog is the only way to answer, exactly as without sb.
 *
 * When on, and a Switchboard server is running (fresh heartbeat), it records the request to the spool and waits
 * up to 10 minutes for $SWITCHBOARD_HOME/approvals/<request id>.json, which the server writes when you click
 * Approve or Deny, including supported answers, denial notes, and session-scoped permission updates.
 * Claude's terminal dialog stays usable meanwhile: whichever answers first wins.
 *
 * Self-contained (node:* + the sibling hook shim). Prints at most one decision line (the hook
 * protocol) and nothing else. Always exits 0. See src/server/integrations/DESIGN.md,
 * "Hook protocol and compatibility", for the server and hook protocol.
 */
import { randomBytes } from "node:crypto";
import { appendFileSync, mkdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { harnessArg, homeOf, MAX_LINE_BYTES, parsePayload, readParentCommand, spoolDir, spoolFile, tmuxInfo, truncateStrings, trustedParent, type ParentCommandReader } from "./sb-hook";

type Env = Record<string, string | undefined>;
type Json = Record<string, unknown>;

export const WAIT_MS = 600_000;
export const POLL_MS = 250;
/** The server touches the heartbeat every 5 s; older than this means no server can answer. */
export const HEARTBEAT_FRESH_MS = 15_000;
export const HEARTBEAT = ".alive";
export const DENY_MESSAGE = "Denied from Switchboard by the user.";
const SESSION_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
/**
 * Tools whose "permission dialog" is really an interaction the dashboard can't complete: a plan review
 * has more than yes/no. Legacy servers handle these in the terminal; capable servers can handle plans.
 * AskUserQuestion uses `answers`, below: a plain allow leaves the question unanswered.
 */
export const TERMINAL_ONLY_TOOLS = new Set(["ExitPlanMode"]);
export const QUESTION_TOOL = "AskUserQuestion";
export const ANSWER_MAX = 1000;
export const DENY_NOTE_MAX = 2000;
export const PERMISSION_RULES_MAX = 8;
export const PERMISSION_TOOL_NAME_MAX = 200;
export const PERMISSION_RULE_CONTENT_MAX = 1000;
export const PERMISSION_SUGGESTIONS_MAX = 4;
const TEXT_MAX = 1000;
export const PLAN_MAX = 30_000;

type ApprovalProfile = { caps: string[]; needsAfk: boolean; terminalOnly: string[]; suggestions: boolean };
const PROFILES: Record<string, ApprovalProfile> = {
  claude: { caps: ["deny_message", "permissions", "plan"], needsAfk: false, terminalOnly: [], suggestions: true },
  codex: { caps: ["deny_message"], needsAfk: true, terminalOnly: ["ExitPlanMode", QUESTION_TOOL], suggestions: false },
};
function profileFor(harness: string): ApprovalProfile | undefined {
  return Object.hasOwn(PROFILES, harness) ? PROFILES[harness] : undefined;
}

export type Behavior = "allow" | "deny" | "none";
export type Outcome = "allow" | "deny" | "resolved" | "timeout" | "no-server" | "cancelled";

const isObj = (v: unknown): v is Json => v !== null && typeof v === "object" && !Array.isArray(v);
const text = (v: unknown, max = TEXT_MAX): string => (typeof v === "string" ? v.slice(0, max) : "");

export { homeOf };
export const approvalsDirOf = (home: string): string => join(home, "approvals");

export function approvalsEnabled(home: string, harness = "claude"): boolean {
  try {
    const config: unknown = JSON.parse(readFileSync(join(home, "config.json"), "utf8"));
    const profile = profileFor(harness);
    return !!profile && isObj(config) && config.webApprovals === true && (!profile.needsAfk || config.afk === true);
  } catch {
    return false;
  }
}

export function serverAlive(home: string, nowMs: number): boolean {
  try {
    return nowMs - statSync(join(approvalsDirOf(home), HEARTBEAT)).mtimeMs <= HEARTBEAT_FRESH_MS;
  } catch {
    return false;
  }
}

export type PermissionUpdate = { type: "addRules"; behavior: "allow"; destination: "session"; rules: Array<{ toolName: string; ruleContent?: string }> } | { type: "setMode"; mode: "default" | "acceptEdits"; destination: "session" };

function exactKeys(value: Json, keys: string[]): boolean {
  return Object.keys(value).every((key) => keys.includes(key));
}

function validRules(value: unknown, strict = false): value is Array<{ toolName: string; ruleContent?: string }> {
  return Array.isArray(value) && value.length > 0 && value.length <= PERMISSION_RULES_MAX && value.every((r) => isObj(r) && (!strict || exactKeys(r, ["toolName", "ruleContent"])) && typeof r.toolName === "string" && r.toolName.length > 0 && r.toolName.length <= PERMISSION_TOOL_NAME_MAX && (r.ruleContent === undefined || (typeof r.ruleContent === "string" && r.ruleContent.length <= PERMISSION_RULE_CONTENT_MAX)));
}

function validPermissions(value: unknown): value is PermissionUpdate[] {
  return Array.isArray(value) && value.length <= PERMISSION_SUGGESTIONS_MAX && value.every((p) => isObj(p) && p.destination === "session" && ((p.type === "addRules" && exactKeys(p, ["type", "behavior", "destination", "rules"]) && p.behavior === "allow" && validRules(p.rules, true)) || (p.type === "setMode" && exactKeys(p, ["type", "mode", "destination"]) && (p.mode === "default" || p.mode === "acceptEdits"))));
}

function suggestions(value: unknown): unknown[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const destinations = ["userSettings", "projectSettings", "localSettings", "session", "cliArg"];
  const items: unknown[] = [];
  for (const p of value) {
    if (!isObj(p) || p.type !== "addRules" || p.behavior !== "allow" || typeof p.destination !== "string" || !destinations.includes(p.destination) || !validRules(p.rules)) continue;
    items.push({ type: "addRules", behavior: "allow", destination: p.destination, rules: p.rules.map((r) => ({ toolName: r.toolName, ...(r.ruleContent !== undefined ? { ruleContent: r.ruleContent } : {}) })) });
    if (items.length === PERMISSION_SUGGESTIONS_MAX) break;
  }
  return items.length ? items : undefined;
}

export function serverSupportsPlan(home: string): boolean {
  try {
    const heartbeat: unknown = JSON.parse(readFileSync(join(approvalsDirOf(home), HEARTBEAT), "utf8"));
    return isObj(heartbeat) && typeof heartbeat.v === "number" && heartbeat.v >= 2 && Array.isArray(heartbeat.caps) && heartbeat.caps.includes("plan");
  } catch { return false; }
}

export interface Decision {
  behavior: Behavior;
  /** AskUserQuestion's answers, by question position (allow only). */
  answers?: string[];
  message?: string;
  permissions?: PermissionUpdate[];
}

const isAnswers = (v: unknown): v is string[] => Array.isArray(v) && v.length > 0 && v.every((a) => typeof a === "string" && a.trim() !== "" && a.length <= ANSWER_MAX);

/** Reads and removes a decision file: {"behavior": "allow" | "deny" | "none"}, an allow optionally with "answers". */
export function readDecision(path: string): Decision | undefined {
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
  rmSync(path, { force: true });
  try {
    const decision: unknown = JSON.parse(raw);
    if (!isObj(decision)) return undefined;
    const { behavior, answers, message, permissions } = decision;
    if (behavior !== "allow" && behavior !== "deny" && behavior !== "none") return undefined;
    if (answers !== undefined && (behavior !== "allow" || !isAnswers(answers))) return undefined;
    if (message !== undefined && (behavior !== "deny" || typeof message !== "string" || message.trim().length === 0 || message.trim().length > DENY_NOTE_MAX)) return undefined;
    if (permissions !== undefined && (behavior !== "allow" || !validPermissions(permissions))) return undefined;
    return { behavior, ...(answers !== undefined ? { answers } : {}), ...(message !== undefined ? { message: message.trim() } : {}), ...(permissions !== undefined ? { permissions } : {}) };
  } catch {
    return undefined;
  }
}

export interface WaitOptions {
  home: string;
  id: string;
  deadlineMs: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<unknown>;
}

export interface WaitResult {
  outcome: Outcome;
  answers?: string[];
  message?: string;
  permissions?: PermissionUpdate[];
}

/** Polls for this request's decision until it arrives, the server goes away, or the deadline passes. */
export async function waitForDecision(o: WaitOptions): Promise<WaitResult> {
  const now = o.now ?? Date.now;
  const sleep = o.sleep ?? Bun.sleep;
  const file = join(approvalsDirOf(o.home), `${o.id}.json`);
  for (;;) {
    const decision = readDecision(file);
    if (decision?.behavior === "none") return { outcome: "resolved" };
    if (decision) return { outcome: decision.behavior, ...(decision.answers ? { answers: decision.answers } : {}), ...(decision.message ? { message: decision.message } : {}), ...(decision.permissions ? { permissions: decision.permissions } : {}) };
    if (!serverAlive(o.home, now())) return { outcome: "no-server" };
    if (now() >= o.deadlineMs) return { outcome: "timeout" };
    await sleep(POLL_MS);
  }
}

function envelope(ts: string, env: Env, payload: Json, harness = "claude", trusted = true): string {
  const tmux = trusted ? tmuxInfo(env) : undefined;
  return `${JSON.stringify({ v: 1, ts, ...(harness !== "claude" ? { harness } : {}), ...(tmux ? { tmux } : {}), kind: "approval", payload })}\n`;
}

export interface Waiting {
  id: string;
  sessionId: string;
  toolName: string;
  toolInput: unknown;
  cwd: string;
  waitUntil: string;
  permissionSuggestions?: unknown;
}

/** The request, as one spool line; an input too big for a line is dropped rather than the line. */
export function waitingLine(w: Waiting, ts: string, env: Env, harness = "claude", read?: ParentCommandReader): string {
  const trusted = trustedParent(harness, process.ppid, read);
  const profile = profileFor(harness);
  const permissionSuggestions = profile?.suggestions ? suggestions(w.permissionSuggestions) : undefined;
  const input = w.toolName === "ExitPlanMode" && isObj(w.toolInput) && typeof w.toolInput.plan === "string"
    ? { ...(truncateStrings(w.toolInput) as Json), plan: truncateStrings(w.toolInput.plan, PLAN_MAX) }
    : truncateStrings(w.toolInput);
  const payload = { hook_caps: profile?.caps ?? [], ...(permissionSuggestions ? { permission_suggestions: permissionSuggestions } : {}), event: "waiting", request_id: w.id, session_id: w.sessionId, tool_name: text(w.toolName, 200), tool_input: input, cwd: text(w.cwd), wait_until: w.waitUntil };
  const line = envelope(ts, env, payload, harness, trusted);
  if (Buffer.byteLength(line) <= MAX_LINE_BYTES) return line;
  const { permission_suggestions: _dropped, ...withoutSuggestions } = payload;
  const smaller = envelope(ts, env, withoutSuggestions, harness, trusted);
  return Buffer.byteLength(smaller) <= MAX_LINE_BYTES ? smaller : envelope(ts, env, { ...withoutSuggestions, tool_input: {}, input_dropped: true }, harness, trusted);
}

export function endedLine(id: string, sessionId: string, outcome: Outcome, ts: string, env: Env, harness = "claude", read?: ParentCommandReader): string {
  return envelope(ts, env, { event: "ended", request_id: id, session_id: sessionId, outcome }, harness, trustedParent(harness, process.ppid, read));
}

/**
 * AskUserQuestion's input with the answers added, keyed by the original question text; undefined when they
 * don't fit (not a question input, wrong count, or two questions with the same text).
 */
export function answeredInput(toolInput: unknown, answers: string[]): Json | undefined {
  if (!isObj(toolInput) || !Array.isArray(toolInput.questions) || toolInput.questions.length !== answers.length) return undefined;
  const texts = toolInput.questions.map((q) => (isObj(q) && typeof q.question === "string" ? q.question : ""));
  if (texts.includes("") || new Set(texts).size !== texts.length) return undefined;
  return { ...toolInput, answers: Object.fromEntries(texts.map((t, i) => [t, answers[i]])) };
}

/** The documented PermissionRequest decision, as the single stdout line. */
export function decisionOutput(behavior: "allow" | "deny", updatedInput?: Json, message?: string, permissions?: PermissionUpdate[]): string {
  const decision = behavior === "deny" ? { behavior, message: message ?? DENY_MESSAGE } : { behavior, ...(updatedInput ? { updatedInput } : {}), ...(permissions ? { updatedPermissions: permissions } : {}) };
  return `${JSON.stringify({ hookSpecificOutput: { hookEventName: "PermissionRequest", decision } })}\n`;
}

function append(env: Env, line: string): void {
  const dir = spoolDir(env);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  appendFileSync(spoolFile(dir, new Date()), line, { mode: 0o600 });
}

async function main(env: Env): Promise<void> {
  // Read the payload first in every case, so Claude never writes into a closed pipe.
  const { payload } = parsePayload(await Bun.stdin.text().catch(() => ""));
  const home = homeOf(env);
  const harness = harnessArg(process.argv.slice(2));
  const profile = profileFor(harness);
  if (!profile || !approvalsEnabled(home, harness)) return;
  const p = isObj(payload) ? payload : {};
  const sessionId = typeof p.session_id === "string" && SESSION_RE.test(p.session_id) ? p.session_id : undefined;
  if (!sessionId || p.hook_event_name !== "PermissionRequest") return;
  const startMs = Date.now();
  if (!serverAlive(home, startMs) || (typeof p.tool_name === "string" && profile.terminalOnly.includes(p.tool_name)) || (p.tool_name === "ExitPlanMode" && !serverSupportsPlan(home))) return;

  const id = randomBytes(8).toString("hex");
  const parentCommand = harness === "codex" ? readParentCommand(process.ppid) : undefined;
  const parentReader: ParentCommandReader = () => parentCommand;
  const waitUntil = new Date(startMs + WAIT_MS).toISOString();
  const line = waitingLine({ id, sessionId, toolName: text(p.tool_name), toolInput: p.tool_input ?? null, cwd: text(p.cwd), waitUntil, permissionSuggestions: p.permission_suggestions }, new Date(startMs).toISOString(), env, harness, parentReader);
  const sentSuggestions = (JSON.parse(line) as { payload: { permission_suggestions?: unknown[] } }).payload.permission_suggestions;
  append(env, line);
  let finished = false;
  const finish = (outcome: Outcome) => {
    if (finished) return;
    finished = true;
    try {
      append(env, endedLine(id, sessionId, outcome, new Date().toISOString(), env, harness, parentReader));
    } catch {
      // The server also settles requests it hears nothing more about.
    }
  };
  // Claude cancels the hook when the dialog is answered "No" or Esc in the terminal.
  for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"] as const) {
    process.on(signal, () => {
      finish("cancelled");
      process.exit(0);
    });
  }
  const { outcome, answers, message, permissions } = await waitForDecision({ home, id, deadlineMs: startMs + WAIT_MS });
  finish(outcome);
  const decisionLine = decisionFor(profile, outcome, text(p.tool_name), p.tool_input, answers, message, permissions, sentSuggestions);
  // Awaited so the decision is fully written before process.exit.
  if (decisionLine) await Bun.write(Bun.stdout, decisionLine);
}

function decisionFor(profile: ApprovalProfile, outcome: Outcome, toolName: string, toolInput: unknown, answers?: string[], message?: string, permissions?: PermissionUpdate[], sentSuggestions?: unknown[]): string | undefined {
  if (profile.suggestions) return output(outcome, toolName, toolInput, answers, message, permissions, sentSuggestions);
  return outcome === "allow" ? decisionOutput("allow") : outcome === "deny" ? decisionOutput("deny", undefined, message) : undefined;
}

/**
 * What to print for an outcome. A question is only ever allowed with its answers: a plain allow would leave
 * it unanswered, so without fitting answers nothing is printed and the terminal dialog decides.
 */
export function output(outcome: Outcome, toolName: string, toolInput: unknown, answers?: string[], message?: string, permissions?: PermissionUpdate[], sentSuggestions?: unknown[]): string | undefined {
  if (outcome === "deny") return decisionOutput("deny", undefined, message);
  if (outcome !== "allow") return undefined;
  if (permissions?.some((p) => toolName === "ExitPlanMode" ? p.type !== "setMode" : p.type !== "addRules")) return undefined;
  if (permissions?.some((p) => p.type === "addRules" && (p.destination !== "session" || !sentSuggestions?.some((s) => {
    if (!isObj(s) || s.type !== p.type || s.behavior !== p.behavior || !validRules(s.rules)) return false;
    return s.rules.length === p.rules.length && s.rules.every((r, i) => r.toolName === p.rules[i]?.toolName && r.ruleContent === p.rules[i]?.ruleContent);
  })))) return undefined;
  if (toolName === "ExitPlanMode") return decisionOutput("allow", isObj(toolInput) ? toolInput : {}, undefined, permissions);
  if (toolName !== QUESTION_TOOL) return decisionOutput("allow", undefined, undefined, permissions);
  const updatedInput = answers ? answeredInput(toolInput, answers) : undefined;
  return updatedInput ? decisionOutput("allow", updatedInput, undefined, permissions) : undefined;
}

if (import.meta.main) {
  try {
    await main(process.env);
  } catch {
    // Fail open: no output means Claude's own dialog decides.
  }
  process.exit(0);
}
