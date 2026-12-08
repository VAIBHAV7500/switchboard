/**
 * Remote replies require dashboard opt-in, an AFK-on window, the paired person, and a free prompt. Command prefixes
 * are refused and message targets checked for staleness; typing uses the same guarded path as the dashboard.
 */
import { CHANNEL_LABELS, type ChannelKind, type SessionStatus } from "../../core/types";
import type { Store } from "../db";
import { STATUS_DATA } from "../../core/status";
import { INVISIBLE_RE } from "../../core/presentation";
import { oneLine } from "../../core/text";
import { sessionLine } from "./message";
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
export interface ReplyTarget { sessionId: string; statusTs?: string }

/** A bounded, process-local mapping of messages to the session state that produced them. */
export function createReplyRegistry() {
  const entries = new Map<string, ReplyTarget>();
  // JSON encoding avoids collisions even when a provider's IDs contain separators.
  const key = (kind: ChannelKind, ref: MessageRef) => JSON.stringify([kind, ref.chat, ref.id]);
  return {
    remember(kind: ChannelKind, ref: MessageRef, sessionId: string, statusTs: string): void {
      const k = key(kind, ref);
      entries.delete(k);
      entries.set(k, { sessionId, statusTs });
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
}

/** Deliver a reply only after rechecking authorization and session state. */
export function createReplies(deps: RepliesDeps) {
  async function send(kind: ChannelKind, target: ReplyTarget, raw: string): Promise<void> {
    try {
      const channel = deps.channel(kind);
      if (!channel) return;
      let outcome: string;
      const state = deps.afk();
      const text = cleanInput(raw);
      const problem = replyProblem(raw);
      const session = deps.store.getSession(target.sessionId);
      if (!deps.afkReplies()) outcome = "Replying from chat is off: turn it on in Settings → Integrations on your computer.";
      else if (!state.on || !state.channel) outcome = "Replies work while AFK mode is on. Send afk on, then reply again.";
      else if (state.channel !== kind) outcome = `AFK mode is using ${CHANNEL_LABELS[state.channel]}; reply there, or send afk on here first.`;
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
  return { send };
}
