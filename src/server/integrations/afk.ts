/**
 * AFK mode: sends each waiting permission request (and Claude's questions) to the chosen chat app, turns its
 * button presses into the same decisions the dashboard makes (src/server/approvals.ts decideApproval, so the
 * hook needs nothing new), and edits each message once its request is settled, wherever that happened.
 */
import { DEADLINE_MARGIN_MS, decideApproval } from "../approvals";
import type { Store } from "../db";
import { CHANNEL_LABELS, type Approval, type ApprovalOutcome, type ChannelKind, type SessionStatus } from "../../core/types";
import { errorText, type Channel, type MessageRef, type OutMessage, type Press } from "./channel";
import { askableQuestions, decodeAction, renderRequest, renderSettled, startProgress, step, type Progress, type RenderOptions } from "./message";

/** A message that couldn't be sent is tried again after this long, until its request stops waiting. */
export const POST_RETRY_MS = 30_000;

export interface AfkDeps {
  store: Store;
  /** $SWITCHBOARD_HOME/approvals */
  approvalsDir: string;
  /** AFK mode's current state; read on every sync, so `sb afk` and the dashboard apply at once. Requests go out only while `notifyOn` has Needs approval. */
  afk(): { on: boolean; channel: ChannelKind | null; notifyOn: readonly SessionStatus[] };
  channel(kind: ChannelKind): Channel | undefined;
  /** Tells dashboards about a request answered from a chat app. */
  publish(approval: Approval): void;
  log(message: string): void;
  now?: () => number;
  render?: RenderOptions;
}

export interface AfkRelay {
  /** Sends what is waiting (when AFK mode is on) and closes out what was settled. Safe to call often; calls never overlap. */
  sync(): Promise<void>;
  /** Never rejects: a failure is logged and the press is still answered. */
  handlePress(kind: ChannelKind, press: Press): Promise<void>;
  /** Ids of the requests with a message out (or being sent). */
  tracked(): string[];
}

interface Tracked {
  kind: ChannelKind;
  ref?: MessageRef;
  progress?: Progress;
  posting?: boolean;
  retryAt?: number;
  failures: number;
}

const DONE_NOTE: Record<ApprovalOutcome, string> = { allow: "Approved", deny: "Denied", answered: "Answers sent" };
const LOG_VERB: Record<ApprovalOutcome, string> = { allow: "approved", deny: "denied", answered: "answered" };

export function createAfkRelay(deps: AfkDeps): AfkRelay {
  const now = deps.now ?? Date.now;
  const tracked = new Map<string, Tracked>();
  const sessionOf = (a: Approval) => deps.store.getSession(a.sessionId);
  const request = (a: Approval, progress?: Progress, note?: string) => renderRequest(a, sessionOf(a), progress, note, deps.render);

  async function edit(channel: Channel | undefined, ref: MessageRef, message: OutMessage): Promise<void> {
    try {
      await channel?.edit(ref, message);
    } catch (e) {
      deps.log(`sb: couldn’t update a ${channel?.kind} message: ${errorText(e)}`);
    }
  }

  async function close(id: string, t: Tracked, approval: Approval): Promise<void> {
    tracked.delete(id);
    if (t.ref) await edit(deps.channel(t.kind), t.ref, renderSettled(approval, sessionOf(approval)));
  }

  async function post(approval: Approval, t: Tracked): Promise<void> {
    const channel = deps.channel(t.kind);
    if (!channel) return;
    t.posting = true;
    try {
      t.ref = await channel.post(request(approval, t.progress));
      deps.log(`sb: sent "${approval.summary}" for ${approval.sessionId} to ${CHANNEL_LABELS[t.kind]} (AFK mode)`);
    } catch (e) {
      t.failures++;
      t.retryAt = now() + POST_RETRY_MS;
      if (t.failures === 1) deps.log(`sb: couldn’t send "${approval.summary}" to ${CHANNEL_LABELS[t.kind]} (will retry): ${errorText(e)}`);
    } finally {
      t.posting = false;
    }
    // Answered elsewhere while it was being sent.
    const latest = deps.store.getApproval(approval.id);
    if (latest?.decidedVia && tracked.get(approval.id) === t) await close(approval.id, t, latest);
  }

  async function syncOnce(): Promise<void> {
    for (const [id, t] of [...tracked]) {
      if (t.posting) continue;
      const approval = deps.store.getApproval(id);
      if (!approval) tracked.delete(id);
      else if (approval.decidedVia) await close(id, t, approval);
    }
    const afk = deps.afk();
    if (!afk.on || !afk.channel || !afk.notifyOn.includes("needs_approval")) return;
    for (const approval of deps.store.pendingApprovals()) {
      // Too close to the hook's deadline to be answered from anywhere but the terminal.
      if (now() > Date.parse(approval.waitUntil) - DEADLINE_MARGIN_MS) continue;
      const t = tracked.get(approval.id) ?? { kind: afk.channel, failures: 0 };
      if (t.ref || t.posting || (t.retryAt ?? 0) > now()) continue;
      t.kind = afk.channel;
      tracked.set(approval.id, t);
      await post(approval, t);
    }
  }

  let running: Promise<void> | undefined;
  let again = false;
  function sync(): Promise<void> {
    if (running) {
      again = true;
      return running;
    }
    running = (async () => {
      do {
        again = false;
        try {
          await syncOnce();
        } catch (e) {
          deps.log(`sb: AFK mode sync failed: ${errorText(e)}`);
        }
      } while (again);
    })().finally(() => {
      running = undefined;
    });
    return running;
  }

  async function decide(kind: ChannelKind, press: Press, approval: Approval, decision: "allow" | "deny" | "answer", answers?: string[]): Promise<void> {
    const channel = deps.channel(kind);
    const result = decideApproval({ store: deps.store, dir: deps.approvalsDir, nowMs: now() }, approval.id, decision, answers, kind);
    if (!result.ok) {
      const latest = deps.store.getApproval(approval.id) ?? approval;
      if (latest.decidedVia) {
        tracked.delete(approval.id);
        await edit(channel, press.ref, renderSettled(latest, sessionOf(latest)));
      } else {
        // Still waiting, but not answerable from here (e.g. its wait is about to end); only a delivery failure is worth retrying.
        const message = request(approval, tracked.get(approval.id)?.progress, `Couldn’t answer: ${result.error}`);
        await edit(channel, press.ref, result.status >= 500 ? message : { ...message, rows: [] });
      }
      return press.done(result.error);
    }
    tracked.delete(approval.id);
    const outcome = result.approval.outcome ?? "allow";
    deps.publish(result.approval);
    deps.log(`sb: ${LOG_VERB[outcome]} "${approval.summary}" for ${approval.sessionId} from ${CHANNEL_LABELS[kind]}`);
    await edit(channel, press.ref, renderSettled(result.approval, sessionOf(result.approval), answers));
    press.done(DONE_NOTE[outcome], true);
  }

  async function handlePress(kind: ChannelKind, press: Press): Promise<void> {
    let answered = false;
    const once: Press = { ...press, done: (note, quiet) => ((answered = true), press.done(note, quiet)) };
    try {
      await applyPress(kind, once);
    } catch (e) {
      deps.log(`sb: a ${CHANNEL_LABELS[kind]} button press failed: ${errorText(e)}`);
      if (!answered) press.done("Something went wrong; answer on the dashboard or in the terminal.");
    }
  }

  async function applyPress(kind: ChannelKind, press: Press): Promise<void> {
    const parsed = decodeAction(press.data);
    if (!parsed) return press.done("That button isn’t Switchboard’s.");
    const approval = deps.store.getApproval(parsed.id);
    if (!approval) return press.done("That request is gone.");
    if (approval.decidedVia) {
      tracked.delete(approval.id);
      await edit(deps.channel(kind), press.ref, renderSettled(approval, sessionOf(approval)));
      return press.done("Already answered.");
    }
    // The pressed message is the one to update, even if it was sent before a restart.
    const t: Tracked = { failures: 0, ...tracked.get(approval.id), kind, ref: press.ref };
    tracked.set(approval.id, t);
    const { action } = parsed;
    if (action.kind === "allow" || action.kind === "deny") return decide(kind, press, approval, action.kind);
    const questions = askableQuestions(approval);
    if (!questions) return press.done("Answer this one in the terminal.");
    const result = step(questions, t.progress ?? startProgress(questions), action);
    if (!result.ok) return press.done(result.note);
    t.progress = result.progress;
    if (result.answers) return decide(kind, press, approval, "answer", result.answers);
    await edit(deps.channel(kind), press.ref, request(approval, t.progress));
    press.done();
  }

  return { sync, handlePress, tracked: () => [...tracked.keys()] };
}
