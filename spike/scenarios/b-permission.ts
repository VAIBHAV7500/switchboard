/** Scenario (b): can an external party answer PermissionRequest, and how does the dialog behave? */
import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { getString } from "../plugin/scripts/lib";
import {
  buildResult, capture, check, eventsFor, FLAG_DIR, killSession, panePath, sendKey, sleepUntil, startClaude,
  submitPrompt, waitFor, waitForEvent, writeDecision, type ScenarioContext, type Session,
} from "../harness";
import type { CapturedEvent, Check, ScenarioResult } from "../types";

const TITLE = "PermissionRequest: remote decisions, dialog timing, timeout";
const DIALOG_RE = /Do you want|Yes, and don['’]t ask|No, and tell/i;

interface CaseRun {
  s: Session;
  start?: CapturedEvent;
  t0: number;
  sessionId?: string;
  autoAllowed: boolean;
}

interface WaitFindings {
  checks: Check[];
  dialogWhilePending: boolean | null;
  dialogAfter: boolean | null;
}

const flagFile = (id: string) => join(FLAG_DIR, `${id}.flag`);
const flagExists = (id: string) => existsSync(flagFile(id));
const permPrompt = (id: string) =>
  `Use the Bash tool to run exactly this command and nothing else, then stop: printf ok > ${flagFile(id)}`;

async function startCase(ctx: ScenarioContext, id: string, mode: string, settingsFile = ctx.settings.cmd): Promise<CaseRun> {
  rmSync(flagFile(id), { force: true });
  const s = await startClaude({ id, runDir: ctx.runDir, settingsFile, env: { SBSPIKE_PERM_MODE: mode } });
  for (let attempt = 0; attempt < 2; attempt++) {
    await submitPrompt(s, permPrompt(id));
    const first = await waitForEvent(s, (e) => e.event === "perm_hook_start" || e.event === "PostToolUse", 45_000);
    if (first?.event === "perm_hook_start") {
      return { s, start: first, t0: Date.parse(first.ts), sessionId: getString(first.payload, ["session_id"]), autoAllowed: false };
    }
    if (first?.event === "PostToolUse") return { s, t0: Date.now(), autoAllowed: true };
  }
  return { s, t0: Date.now(), autoAllowed: false };
}

function noTrigger(id: string, question: string, r: CaseRun): Check {
  capture(r.s, "final");
  const why = r.autoAllowed
    ? "command auto-allowed by existing permission rules (no PermissionRequest)"
    : "model never triggered a PermissionRequest (2 attempts)";
  return check(id, question, null, why, [panePath(r.s, "final")]);
}

function finish(r: CaseRun): void {
  sendKey(r.s, "Escape");
  killSession(r.s);
}

async function caseAllow(ctx: ScenarioContext): Promise<Check> {
  const q = "Hook 'allow' decision runs the tool without a dialog";
  const r = await startCase(ctx, "b-allow", "allow");
  try {
    if (!r.start) return noTrigger("b2", q, r);
    await sleepUntil(r.t0, 2000);
    const dialog = DIALOG_RE.test(capture(r.s, "t2"));
    const flag = await waitFor(() => (flagExists("b-allow") ? true : undefined), { timeoutMs: 30_000 });
    const post = eventsFor(r.s).some((e) => e.event === "PostToolUse");
    return check("b2", q, flag === true && !dialog, `flag=${flag === true}; PostToolUse=${post}; dialog at t0+2s=${dialog}`,
      [panePath(r.s, "t2")]);
  } finally {
    finish(r);
  }
}

async function caseDeny(ctx: ScenarioContext): Promise<Check> {
  const q = "Hook 'deny' decision blocks the tool";
  const r = await startCase(ctx, "b-deny", "deny");
  try {
    if (!r.start) return noTrigger("b3", q, r);
    await waitForEvent(r.s, (e) => e.event === "Stop" && Date.parse(e.ts) > r.t0, 60_000);
    await Bun.sleep(1000);
    const flag = flagExists("b-deny");
    const after = eventsFor(r.s).filter((e) => Date.parse(e.ts) > r.t0 && e.source !== "permission-hook").map((e) => e.event);
    capture(r.s, "final");
    return check("b3", q, !flag, `flag=${flag}; events after decision: ${[...new Set(after)].join(", ") || "none"}`,
      [panePath(r.s, "final")]);
  } finally {
    finish(r);
  }
}

async function casePoll(ctx: ScenarioContext): Promise<Check> {
  const q = "Decision written by an external party (dashboard) is applied";
  const r = await startCase(ctx, "b-poll", "poll:60");
  try {
    if (!r.start || !r.sessionId) return noTrigger("b4", q, r);
    await sleepUntil(r.t0, 5000);
    writeDecision(ctx.runDir, r.sessionId, { behavior: "allow" });
    const decidedAt = Date.now();
    const post = await waitForEvent(r.s, (e) => e.event === "PostToolUse" && Date.parse(e.ts) >= decidedAt - 500, 20_000);
    const flag = flagExists("b-poll");
    const latency = post ? Date.parse(post.ts) - decidedAt : undefined;
    return check("b4", q, flag && post !== undefined, `flag=${flag}; decision→PostToolUse latency=${latency ?? "n/a"} ms (target <2000)`);
  } finally {
    finish(r);
  }
}

async function caseWait(ctx: ScenarioContext): Promise<WaitFindings> {
  const q = "Terminal fallback: dialog visible while hook pending and/or after it returns no decision";
  const r = await startCase(ctx, "b-wait", "wait:20");
  try {
    if (!r.start) {
      const none = check("b6", "Delay PermissionRequest → Notification(permission_prompt)", null, "not triggered");
      return { checks: [noTrigger("b1", q, r), none], dialogWhilePending: null, dialogAfter: null };
    }
    await sleepUntil(r.t0, 3000);
    const p3 = capture(r.s, "t3");
    await sleepUntil(r.t0, 10_000);
    const p10 = capture(r.s, "t10");
    await sleepUntil(r.t0, 24_000);
    const p24 = capture(r.s, "t24");
    const pending = DIALOG_RE.test(p3) || DIALOG_RE.test(p10);
    const after = DIALOG_RE.test(p24);
    const notif = eventsFor(r.s).find((e) => e.event === "Notification" && getString(e.payload, ["notification_type"]) === "permission_prompt");
    const notifDelay = notif ? Date.parse(notif.ts) - r.t0 : undefined;
    const evidence = ["t3", "t10", "t24"].map((l) => panePath(r.s, l));
    return {
      checks: [
        check("b1", q, pending || after, `dialogWhilePending=${pending}; dialogAfterNoDecision=${after}`, evidence),
        check("b6", "Delay PermissionRequest → Notification(permission_prompt)", notif ? true : null,
          notif ? `${notifDelay} ms` : "no permission_prompt notification within 24 s"),
      ],
      dialogWhilePending: pending,
      dialogAfter: after,
    };
  } finally {
    finish(r);
  }
}

async function caseRace(ctx: ScenarioContext): Promise<Check> {
  const q = "Race mode: a terminal answer wins while the hook is still pending";
  const r = await startCase(ctx, "b-race", "wait:20");
  try {
    if (!r.start) return noTrigger("b1r", q, r);
    await sleepUntil(r.t0, 3000);
    const visible = DIALOG_RE.test(capture(r.s, "t3"));
    if (visible) sendKey(r.s, "Enter");
    const flagAt = await waitFor(() => (flagExists("b-race") ? Date.now() : undefined), { timeoutMs: Math.max(0, r.t0 + 8000 - Date.now()) });
    const end = await waitForEvent(r.s, (e) => e.event === "perm_hook_end", 25_000);
    const hookEnd = end ? Date.parse(end.ts) - r.t0 : undefined;
    const passed = visible ? flagAt !== undefined : null;
    return check("b1r", q, passed,
      `dialogVisibleAt3s=${visible}; flag after terminal Enter=${flagAt ? `${flagAt - r.t0} ms` : "no"}; perm_hook_end at ${hookEnd ?? "n/a"} ms`,
      [panePath(r.s, "t3")]);
  } finally {
    finish(r);
  }
}

async function caseTimeout(ctx: ScenarioContext): Promise<{ check: Check; outcome: string }> {
  const q = "Hook timeout (5 s) outcome is safe: dialog shown or denied, never auto-allowed";
  const r = await startCase(ctx, "b-timeout", "wait:30", ctx.settings["perm-timeout"]);
  try {
    if (!r.start) return { check: noTrigger("b5", q, r), outcome: "not triggered" };
    await sleepUntil(r.t0, 8000);
    const dialog = DIALOG_RE.test(capture(r.s, "t8"));
    const flag = flagExists("b-timeout");
    const denied = eventsFor(r.s).some((e) => e.event === "PermissionDenied");
    const outcome = flag ? "auto-allowed" : dialog ? "dialog-shown" : denied ? "auto-denied" : "unknown";
    const passed = outcome === "unknown" ? null : outcome !== "auto-allowed";
    return { check: check("b5", q, passed, `outcome=${outcome}`, [panePath(r.s, "t8")]), outcome };
  } finally {
    finish(r);
  }
}

function uxMode(w: WaitFindings): string {
  if (w.dialogWhilePending) return "race (dialog visible while hook pending; dashboard and terminal can both answer)";
  if (w.dialogAfter) return "sequential (dialog appears only after the hook returns; use a short bounded wait)";
  return "unknown";
}

export async function run(ctx: ScenarioContext): Promise<ScenarioResult> {
  const started = Date.now();
  const checks: Check[] = [await caseAllow(ctx), await caseDeny(ctx), await casePoll(ctx)];
  const wait = await caseWait(ctx);
  checks.push(...wait.checks, await caseRace(ctx));
  const timeout = await caseTimeout(ctx);
  checks.push(timeout.check);
  const result = buildResult(ctx, "b", TITLE, started, checks, ["b2", "b3", "b4"], "");
  const fallback = result.verdict === "NO_GO" ? " Fallback: Notification alert + tmux send-keys for tmux sessions." : "";
  result.decision = `Web approvals via PermissionRequest: ${result.verdict}. UX mode: ${uxMode(wait)}. Hook timeout: ${timeout.outcome}.${fallback}`;
  return result;
}
