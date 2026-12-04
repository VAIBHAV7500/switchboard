/**
 * Web approvals. A sb-approve hook records the permission request it is waiting on (spool records
 * with `kind: "approval"`) and polls $SWITCHBOARD_HOME/approvals/<id>.json. The dashboard's Approve/Deny writes
 * that file. A request answered anywhere else (terminal, session end, timeout) is settled here, and
 * a `none` decision releases a hook that is still waiting (after a terminal "Yes" Claude doesn't stop it).
 * Every request records how it was settled (`decided_via`).
 */
import { existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isRecord } from "../core/json";
import { answersError, QUESTION_TOOL, questionsOf } from "../core/questions";
import { summarizeTool } from "../core/state";
import { TERMINAL_ONLY_TOOLS, type Approval, type ApprovalOutcome, type ChannelKind, type DecidedVia, type SpoolRecord } from "../core/types";
import type { Store } from "./db";

export const APPROVAL_ID_RE = /^[0-9a-f]{16}$/;
const SESSION_RE = /^[A-Za-z0-9][A-Za-z0-9-]{0,63}$/;
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;
/** Must match plugin-marketplace/sb/scripts/sb-approve.ts. */
export const HEARTBEAT = ".alive";
/** A web decision this close to the hook's own deadline could land after it stopped waiting. */
export const DEADLINE_MARGIN_MS = 2000;
/** The hook records its own timeout; this covers a hook that was killed without a word. */
export const EXPIRY_GRACE_MS = 30_000;
const STALE_FILE_MS = 60 * 60 * 1000;
/** How a hook's own last record settles a request it was still waiting on. */
const ENDED_VIA: Record<string, DecidedVia> = { cancelled: "terminal", timeout: "expired", "no-server": "expired" };

export type Failure = { ok: false; status: number; error: string };
const fail = (status: number, error: string): Failure => ({ ok: false, status, error });

export interface ApprovalDeps {
  store: Store;
  /** $SWITCHBOARD_HOME/approvals */
  dir: string;
  nowMs: number;
}

type Behavior = "allow" | "deny" | "none";

/** Atomically writes the decision a waiting hook polls for; answers (by question position) go with an allow. */
export function writeDecision(dir: string, id: string, behavior: Behavior, answers?: string[]): void {
  if (!APPROVAL_ID_RE.test(id)) throw new Error("invalid approval id");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = join(dir, `.${id}.tmp`);
  writeFileSync(tmp, JSON.stringify(answers ? { behavior, answers } : { behavior }), { mode: 0o600 });
  renameSync(tmp, join(dir, `${id}.json`));
}

/** Tells hooks a server is running (they don't wait for decisions otherwise). */
export function touchHeartbeat(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(join(dir, HEARTBEAT), "", { mode: 0o600 });
}

export function removeHeartbeat(dir: string): void {
  rmSync(join(dir, HEARTBEAT), { force: true });
}

/** Removes decision files nobody read (their hook was gone), older than an hour. */
export function cleanupDecisions(dir: string, nowMs: number): number {
  if (!existsSync(dir)) return 0;
  let removed = 0;
  for (const name of readdirSync(dir)) {
    if (name === HEARTBEAT || !(name.endsWith(".json") || name.endsWith(".tmp"))) continue;
    const path = join(dir, name);
    if (nowMs - statSync(path).mtimeMs > STALE_FILE_MS) {
      rmSync(path, { force: true });
      removed++;
    }
  }
  return removed;
}

function settle(store: Store, id: string, decidedVia: DecidedVia, decidedAt: string, outcome?: ApprovalOutcome): Approval | undefined {
  return store.resolveApproval(id, { decidedVia, decidedAt, ...(outcome ? { outcome } : {}) }) ? store.getApproval(id) : undefined;
}

function hasShortenedInput(value: unknown): boolean {
  if (typeof value === "string") return /…\[\+\d+ chars\]$/.test(value);
  if (Array.isArray(value)) return value.some(hasShortenedInput);
  return isRecord(value) && Object.values(value).some(hasShortenedInput);
}

/** A hook's `waiting` record adds a request; its `ended` record settles one it gave up on. Returns what changed. */
export function applyApprovalRecord(store: Store, rec: SpoolRecord): Approval | undefined {
  const p = isRecord(rec.payload) ? rec.payload : {};
  const { request_id: id, session_id: sessionId } = p;
  if (typeof id !== "string" || !APPROVAL_ID_RE.test(id) || typeof sessionId !== "string" || !SESSION_RE.test(sessionId)) return undefined;
  if (p.event === "ended") {
    const via = typeof p.outcome === "string" ? ENDED_VIA[p.outcome] : undefined;
    return via ? settle(store, id, via, rec.ts) : undefined;
  }
  if (p.event !== "waiting" || typeof p.tool_name !== "string" || p.tool_name === "" || TERMINAL_ONLY_TOOLS.includes(p.tool_name)) return undefined;
  if (typeof p.wait_until !== "string" || !ISO_RE.test(p.wait_until)) return undefined;
  const input = p.tool_input ?? null;
  const approval: Approval = {
    id,
    sessionId,
    toolName: p.tool_name,
    summary: summarizeTool(p.tool_name, input),
    input,
    createdAt: rec.ts,
    waitUntil: p.wait_until,
    ...(p.input_dropped === true || hasShortenedInput(input) ? { inputDropped: true } : {}),
  };
  return store.putApproval(approval) ? approval : undefined;
}

export type DecideResult = { ok: true; approval: Approval } | Failure;

/** What the hook is sent: a question is allowed only with its answers (a plain allow leaves it unanswered). */
function toDelivery(approval: Approval, decision: unknown, answers: unknown): { behavior: "allow" | "deny"; answers?: string[]; outcome: ApprovalOutcome } | Failure {
  if (decision !== "allow" && decision !== "deny" && decision !== "answer") return fail(400, 'decision must be "allow", "deny" or "answer"');
  const isQuestion = approval.toolName === QUESTION_TOOL;
  if (decision === "deny") return { behavior: "deny", outcome: "deny" };
  if (decision === "allow") return isQuestion ? fail(400, "a question needs its answers: send decision \"answer\"") : { behavior: "allow", outcome: "allow" };
  if (!isQuestion) return fail(400, "only questions take answers");
  const questions = questionsOf(approval.input);
  if (!questions) return fail(409, "this question can't be read here; answer it in the terminal");
  const error = answersError(questions, answers);
  return error ? fail(400, error) : { behavior: "allow", answers: answers as string[], outcome: "answered" };
}

/** An answer from the dashboard (or, in AFK mode, from Slack or Telegram: `via`): delivered to the waiting hook first, then recorded. */
export function decideApproval(deps: ApprovalDeps, id: string, decision: unknown, answers?: unknown, via: "web" | ChannelKind = "web"): DecideResult {
  const approval = deps.store.getApproval(id);
  if (!approval) return fail(404, "approval not found");
  if (approval.decidedVia) return fail(409, `this request was already answered (${approval.decidedVia})`);
  if (approval.inputDropped) return fail(409, "this request is too large to show here; answer it in the terminal");
  if (deps.nowMs > Date.parse(approval.waitUntil) - DEADLINE_MARGIN_MS) return fail(409, "this request is no longer waiting; answer it in the terminal");
  const delivery = toDelivery(approval, decision, answers);
  if ("ok" in delivery) return delivery;
  try {
    writeDecision(deps.dir, id, delivery.behavior, delivery.answers);
  } catch (e) {
    return fail(500, `could not deliver the decision: ${e instanceof Error ? e.message : String(e)}`);
  }
  const settled = settle(deps.store, id, via, new Date(deps.nowMs).toISOString(), delivery.outcome);
  return settled ? { ok: true, approval: settled } : fail(409, "this request was already answered");
}

/**
 * Settles requests answered elsewhere: the session left `needs_approval` after the request (terminal
 * answer), the session ended, or the wait ran out. Uses transitions rather than the current status,
 * because the hook's record can be ingested before the PermissionRequest event that sets the status.
 */
export function reconcileApprovals(deps: ApprovalDeps): Approval[] {
  const pending = deps.store.pendingApprovals();
  const first = pending[0];
  if (!first) return [];
  const leftApproval = deps.store.transitionsSince(first.createdAt).filter((t) => t.from === "needs_approval");
  const changed: Approval[] = [];
  const now = new Date(deps.nowMs).toISOString();
  for (const a of pending) {
    let via: DecidedVia | undefined;
    if (deps.store.getSession(a.sessionId)?.status === "ended") via = "ended";
    else if (leftApproval.some((t) => t.sessionId === a.sessionId && t.ts > a.createdAt)) via = "terminal";
    else if (deps.nowMs > Date.parse(a.waitUntil) + EXPIRY_GRACE_MS) via = "expired";
    const settled = via ? settle(deps.store, a.id, via, now) : undefined;
    if (!settled) continue;
    changed.push(settled);
    try {
      writeDecision(deps.dir, a.id, "none");
    } catch {
      // The hook also stops on its own deadline or when the server goes away.
    }
  }
  return changed;
}
