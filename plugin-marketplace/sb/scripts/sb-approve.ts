#!/usr/bin/env bun
/**
 * Switchboard PermissionRequest hook: lets the dashboard answer a permission prompt.
 *
 * Off unless $SWITCHBOARD_HOME/config.json has `"webApprovals": true` (`sb approvals on`): it then exits at once
 * with no output, and Claude's own dialog is the only way to answer, exactly as without sb.
 *
 * When on, and a Switchboard server is running (fresh heartbeat), it records the request to the spool and waits
 * up to 10 minutes for $SWITCHBOARD_HOME/approvals/<request id>.json, which the server writes when you click
 * Approve or Deny. Claude's terminal dialog stays usable meanwhile: whichever answers first wins.
 *
 * Self-contained (node:* + the sibling hook shim). Prints at most one decision line (the hook
 * protocol) and nothing else. Always exits 0.
 */
import { randomBytes } from "node:crypto";
import { appendFileSync, mkdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { homeOf, MAX_LINE_BYTES, parsePayload, spoolDir, spoolFile, tmuxInfo, truncateStrings } from "./sb-hook";

type Env = Record<string, string | undefined>;
type Json = Record<string, unknown>;

export const WAIT_MS = 600_000;
export const POLL_MS = 250;
/** The server touches the heartbeat every 5 s; older than this means no server can answer. */
export const HEARTBEAT_FRESH_MS = 15_000;
export const HEARTBEAT = ".alive";
export const DENY_MESSAGE = "Denied from Switchboard by the user.";
const SESSION_RE = /^[A-Za-z0-9][A-Za-z0-9-]{0,63}$/;
/**
 * Tools whose "permission dialog" is really an interaction the dashboard can't complete: a plan review
 * has more than yes/no. These are answered in the terminal only. (AskUserQuestion is answered with
 * `answers`, below: a plain allow leaves the question unanswered.)
 */
export const TERMINAL_ONLY_TOOLS = new Set(["ExitPlanMode"]);
export const QUESTION_TOOL = "AskUserQuestion";
const ANSWER_MAX = 1000;
const TEXT_MAX = 1000;

export type Behavior = "allow" | "deny" | "none";
export type Outcome = "allow" | "deny" | "resolved" | "timeout" | "no-server" | "cancelled";

const isObj = (v: unknown): v is Json => v !== null && typeof v === "object" && !Array.isArray(v);
const text = (v: unknown, max = TEXT_MAX): string => (typeof v === "string" ? v.slice(0, max) : "");

export { homeOf };
export const approvalsDirOf = (home: string): string => join(home, "approvals");

export function approvalsEnabled(home: string): boolean {
  try {
    const config: unknown = JSON.parse(readFileSync(join(home, "config.json"), "utf8"));
    return isObj(config) && config.webApprovals === true;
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

export interface Decision {
  behavior: Behavior;
  /** AskUserQuestion's answers, by question position (allow only). */
  answers?: string[];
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
    const { behavior, answers } = decision;
    if (behavior !== "allow" && behavior !== "deny" && behavior !== "none") return undefined;
    if (answers === undefined) return { behavior };
    return behavior === "allow" && isAnswers(answers) ? { behavior, answers } : undefined;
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
}

/** Polls for this request's decision until it arrives, the server goes away, or the deadline passes. */
export async function waitForDecision(o: WaitOptions): Promise<WaitResult> {
  const now = o.now ?? Date.now;
  const sleep = o.sleep ?? Bun.sleep;
  const file = join(approvalsDirOf(o.home), `${o.id}.json`);
  for (;;) {
    const decision = readDecision(file);
    if (decision?.behavior === "none") return { outcome: "resolved" };
    if (decision) return { outcome: decision.behavior, ...(decision.answers ? { answers: decision.answers } : {}) };
    if (!serverAlive(o.home, now())) return { outcome: "no-server" };
    if (now() >= o.deadlineMs) return { outcome: "timeout" };
    await sleep(POLL_MS);
  }
}

function envelope(ts: string, env: Env, payload: Json): string {
  const tmux = tmuxInfo(env);
  return `${JSON.stringify({ v: 1, ts, ...(tmux ? { tmux } : {}), kind: "approval", payload })}\n`;
}

export interface Waiting {
  id: string;
  sessionId: string;
  toolName: string;
  toolInput: unknown;
  cwd: string;
  waitUntil: string;
}

/** The request, as one spool line; an input too big for a line is dropped rather than the line. */
export function waitingLine(w: Waiting, ts: string, env: Env): string {
  const payload = { event: "waiting", request_id: w.id, session_id: w.sessionId, tool_name: text(w.toolName, 200), tool_input: truncateStrings(w.toolInput), cwd: text(w.cwd), wait_until: w.waitUntil };
  const line = envelope(ts, env, payload);
  return Buffer.byteLength(line) <= MAX_LINE_BYTES ? line : envelope(ts, env, { ...payload, tool_input: {}, input_dropped: true });
}

export function endedLine(id: string, sessionId: string, outcome: Outcome, ts: string, env: Env): string {
  return envelope(ts, env, { event: "ended", request_id: id, session_id: sessionId, outcome });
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
export function decisionOutput(behavior: "allow" | "deny", updatedInput?: Json): string {
  const decision = behavior === "deny" ? { behavior, message: DENY_MESSAGE } : updatedInput ? { behavior, updatedInput } : { behavior };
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
  if (!approvalsEnabled(home)) return;
  const p = isObj(payload) ? payload : {};
  const sessionId = typeof p.session_id === "string" && SESSION_RE.test(p.session_id) ? p.session_id : undefined;
  if (!sessionId || p.hook_event_name !== "PermissionRequest" || TERMINAL_ONLY_TOOLS.has(text(p.tool_name))) return;
  const startMs = Date.now();
  if (!serverAlive(home, startMs)) return;

  const id = randomBytes(8).toString("hex");
  const waitUntil = new Date(startMs + WAIT_MS).toISOString();
  append(env, waitingLine({ id, sessionId, toolName: text(p.tool_name), toolInput: p.tool_input ?? null, cwd: text(p.cwd), waitUntil }, new Date(startMs).toISOString(), env));
  let finished = false;
  const finish = (outcome: Outcome) => {
    if (finished) return;
    finished = true;
    try {
      append(env, endedLine(id, sessionId, outcome, new Date().toISOString(), env));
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
  const { outcome, answers } = await waitForDecision({ home, id, deadlineMs: startMs + WAIT_MS });
  finish(outcome);
  const line = output(outcome, text(p.tool_name), p.tool_input, answers);
  // Awaited so the decision is fully written before process.exit.
  if (line) await Bun.write(Bun.stdout, line);
}

/**
 * What to print for an outcome. A question is only ever allowed with its answers: a plain allow would leave
 * it unanswered, so without fitting answers nothing is printed and the terminal dialog decides.
 */
export function output(outcome: Outcome, toolName: string, toolInput: unknown, answers?: string[]): string | undefined {
  if (outcome === "deny") return decisionOutput("deny");
  if (outcome !== "allow") return undefined;
  if (toolName !== QUESTION_TOOL) return decisionOutput("allow");
  const updatedInput = answers ? answeredInput(toolInput, answers) : undefined;
  return updatedInput ? decisionOutput("allow", updatedInput) : undefined;
}

if (import.meta.main) {
  try {
    await main(process.env);
  } catch {
    // Fail open: no output means Claude's own dialog decides.
  }
  process.exit(0);
}
