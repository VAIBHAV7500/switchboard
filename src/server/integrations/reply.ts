/**
 * Remote replies require dashboard opt-in, an AFK-on window, the paired person, and a free prompt. Command prefixes
 * are refused and message targets checked for staleness; typing uses the same guarded path as the dashboard.
 */
import { CHANNEL_LABELS, type ChannelKind, type SessionStatus } from "../../core/types";
import type { Store } from "../db";
import { STATUS_DATA } from "../../core/status";
import { INVISIBLE_RE } from "../../core/presentation";
import { oneLine } from "../../core/text";
import { sessionLine } from "../../core/story";
import { cleanInput } from "../tmux";
import { buildMessage, type Channel, type MessageRef } from "./channel";

/** Maximum length of a cleaned remote reply. */
export const REPLY_MAX = 4000;
/** Only these session statuses have a free prompt for replies. */
export const REPLYABLE: readonly SessionStatus[] = ["waiting_for_input", "error", "idle"];

// Use the display sanitizer’s character set so both definitions stay in sync.
const LEADING_HIDDEN = new RegExp(`^(?:\\s|${INVISIBLE_RE.source})+`, "u");

/** Validate sanitized text after skipping leading whitespace and invisible characters. */
export function replyProblem(raw: string): string | undefined {
  const text = cleanInput(raw);
  const visibleStart = text.replace(LEADING_HIDDEN, "");
  if (!visibleStart) return "The reply is empty.";
  if (text.length > REPLY_MAX) return `The reply is longer than ${REPLY_MAX} characters.`;
  if (/^[!/#]/.test(visibleStart)) return "Replies cannot start with !, /, or # because those may run shell commands or change settings. Please rephrase.";
}

/** A session and, for message-specific replies, the status that produced the message. */
export interface SessionReplyTarget { type: "session"; sessionId: string; statusTs?: string }
export interface ApprovalReplyTarget { type: "approval"; approvalId: string; purpose: "deny_note" | "plan_note" | "other"; q?: number }
export type ReplyTarget = SessionReplyTarget | ApprovalReplyTarget;

/** Encode modal metadata without relying on delimiters that may occur in IDs. */
export function encodeReplyTarget(target: ReplyTarget): string { return JSON.stringify(target); }

/** Reject malformed or ambiguous metadata before it can route text. */
export function decodeReplyTarget(raw: string): ReplyTarget | undefined {
  try {
    const value: unknown = JSON.parse(raw);
    if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
    const v = value as Record<string, unknown>;
    if (v.type === "session" && typeof v.sessionId === "string" && v.sessionId && (typeof v.statusTs === "string" && v.statusTs)) return { type: "session", sessionId: v.sessionId, statusTs: v.statusTs as string };
    if (v.type === "approval" && typeof v.approvalId === "string" && v.approvalId && (v.purpose === "deny_note" || v.purpose === "plan_note" || v.purpose === "other") && (v.q === undefined || (Number.isSafeInteger(v.q) && (v.q as number) >= 0))) return { type: "approval", approvalId: v.approvalId, purpose: v.purpose, ...(v.q !== undefined ? { q: v.q as number } : {}) };
  } catch { /* Invalid metadata is ignored. */ }
  return undefined;
}

/** A bounded, process-local mapping of messages to the session state that produced them. */
export function createReplyRegistry() {
  const entries = new Map<string, ReplyTarget>();
  // JSON encoding avoids collisions even when a provider's IDs contain separators.
  const key = (kind: ChannelKind, ref: MessageRef) => JSON.stringify([kind, ref.chat, ref.id]);
  return {
    remember(kind: ChannelKind, ref: MessageRef, target: string | ReplyTarget, statusTs?: string): void {
      const k = key(kind, ref);
      entries.delete(k);
      entries.set(k, typeof target === "string" ? { type: "session", sessionId: target, ...(statusTs !== undefined ? { statusTs } : {}) } : { ...target });
      if (entries.size > 500) entries.delete(entries.keys().next().value!);
    },
    lookup(kind: ChannelKind, ref: MessageRef): ReplyTarget | undefined {
      const target = entries.get(key(kind, ref));
      return target && { ...target };
    },
  };
}

/** Dependencies for checking and delivering replies from a paired channel. */
export interface RepliesDeps {
  store: Pick<Store, "getSession">;
  afk(): { on: boolean; channel: ChannelKind | null };
  afkReplies(): boolean;
  channel(kind: ChannelKind): Channel | undefined;
  type(sessionId: string, text: string): { ok: true } | { ok: false; error: string } | Promise<{ ok: true } | { ok: false; error: string }>;
  log(message: string): void;
  sharedSlack?(): boolean;
}

/** The shared opt-in and AFK channel gate for remote text. */
export function textGate(deps: Pick<RepliesDeps, "afk" | "afkReplies" | "sharedSlack">, kind: ChannelKind): string | undefined {
  if (kind === "slack" && deps.sharedSlack?.()) return "This Slack app is shared with another program, so typed text could reach it: create a Slack app just for Switchboard.";
  if (!deps.afkReplies()) return "Replying from chat is off: turn it on in Settings → Integrations on your computer.";
  const state = deps.afk();
  if (!state.on || !state.channel) return "Replies work while AFK mode is on. Turn it on from the dashboard or with sb afk on on your computer.";
  if (state.channel !== kind) return `AFK mode is using ${CHANNEL_LABELS[state.channel]}; reply there, or switch apps on your computer.`;
}

/** Deliver a reply only after rechecking authorization and session state. */
export function createReplies(deps: RepliesDeps) {
  async function send(kind: ChannelKind, target: SessionReplyTarget, raw: string): Promise<void> {
    try {
      const channel = deps.channel(kind);
      if (!channel) return;
      let outcome: string;
      const text = cleanInput(raw);
      const problem = replyProblem(raw);
      const session = deps.store.getSession(target.sessionId);
      const gate = textGate(deps, kind);
      if (gate) outcome = gate;
      else if (problem) outcome = problem;
      else if (!session || session.status === "ended") outcome = "That session has ended or is unavailable.";
      else if (!REPLYABLE.includes(session.status)) outcome = `${sessionLine(session)} is ${STATUS_DATA[session.status].label} now; reply when it's your turn.`;
      else if (target.statusTs !== undefined && target.statusTs !== session.statusTs) {
        outcome = `That message is out of date: ${sessionLine(session)} has moved on. Use status to see it now.`;
      }
      else {
        try {
          const result = await deps.type(target.sessionId, text);
          outcome = result.ok ? `✓ Sent to ${sessionLine(session)}: “${oneLine(text, 120)}”` : `Couldn’t send it: ${result.error}`;
          if (result.ok) deps.log(`sb: typed a message (${text.length} chars) into ${target.sessionId} from ${CHANNEL_LABELS[kind]}`);
        } catch { outcome = "Couldn’t send it: an unexpected error occurred."; }
      }
      await channel.post(buildMessage([outcome]));
    } catch {
      try { deps.log(`sb: could not handle a reply from ${kind}`); } catch { /* Logging must not reject the handler. */ }
    }
  }
  return { send, gate: (kind: ChannelKind) => textGate(deps, kind) };
}
