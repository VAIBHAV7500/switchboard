/**
 * AFK mode's status messages. When a session enters a status you chose (Your turn, Error, Ended…), a message says so
 * with what you need to decide; when it moves on, the message is edited to say how, so the chat never shows a stale
 * call to action. Requests themselves are the relay's (afk.ts); a Needs approval with no request to answer remotely
 * (a plan review, say) gets a "waiting in the terminal" message here. Turning AFK mode on sends one summary.
 */
import type { Store } from "../db";
import { CHANNEL_LABELS, type ChannelKind, type SessionState, type SessionStatus } from "../../core/types";
import { endedText, NOTIFY_FRESH_MS, readableText, revealInvisible } from "../../core/presentation";
import { oneLine } from "../../core/text";
import { STATUS_DATA } from "../../core/status";
import { descriptorFor } from "../../core/harnesses";
import { formatCost } from "../../core/usage";
import { buildMessage, clampMarks, errorText, type Channel, type MessageRef, type OutMessage } from "./channel";
import { clip, TEXT_MAX } from "./message";
import { sessionLine } from "../../core/story";
import { REPLYABLE } from "./reply";
import { encodeCommandAction, isSessionId } from "./commands";

/** How long a Needs approval waits for the approval hook's request (whose own message then covers it). */
export const APPROVAL_GRACE_MS = 3_000;
/** At most one status message per session this often: a quicker change waits, and is dropped if it has passed. */
export const MIN_GAP_MS = 30_000;
/** A status message that couldn't be sent is tried again after this long, while the session is still in that status. */
export const RETRY_MS = 30_000;
export const LAST_MESSAGE_MAX = 1500;
export const PROMPT_MAX = 200;

export interface AfkState {
  on: boolean;
  channel: ChannelKind | null;
  notifyOn: SessionStatus[];
}

// ---------- rendering ----------

const TITLE: Partial<Record<SessionStatus, string>> = {
  waiting_for_input: "💬 Your turn",
  error: "⚠️ Error",
  ended: "⏹ Ended",
  idle: "○ Idle",
  needs_approval: "🔐 Waiting in the terminal",
};

const shown = (text: string, max: number) => clip(revealInvisible(text), max);

function footer(s: SessionState): string {
  const parts: string[] = [];
  if (s.tasks.length) parts.push(`Tasks ${s.tasks.filter((task) => task.done).length}/${s.tasks.length}`);
  if (s.usage) {
    if (s.usage.costUsd !== undefined) parts.push(formatCost(s.usage.costUsd));
    if (s.usage.contextPct !== undefined) parts.push(`context ${Math.round(s.usage.contextPct)}%`);
  }
  return parts.join(" · ");
}

function statusBody(s: SessionState, canReply: boolean): string[] {
  switch (s.status) {
    case "waiting_for_input": {
      const result = readableText(s.lastMessage);
      const details = footer(s);
      // Without a title of its own, the session is already named by its prompt in the heading.
      const asked = s.currentPrompt && (s.customTitle || s.aiTitle || s.title);
      return [
        s.lastMessage && result ? shown(result, LAST_MESSAGE_MAX) : `${descriptorFor(s).shortLabel} finished its turn.`,
        "",
        ...(asked ? [`You asked: ${oneLine(s.currentPrompt, PROMPT_MAX)}`] : []),
        ...(details ? [details] : []),
        ...(asked || details ? [""] : []),
        canReply ? "Reply here (button or reply to this message), in its terminal or on the dashboard." : "Reply in its terminal or on the dashboard.",
      ];
    }
    case "error": {
      const result = readableText(s.lastMessage);
      const details = footer(s);
      return [
        result ? shown(result, LAST_MESSAGE_MAX) : "It stopped with an error.", "", ...(details ? [details, ""] : []),
        canReply ? "It has stopped: reply here, or carry on in its terminal or on the dashboard."
          : "It has stopped: carry on in its terminal or on the dashboard.",
      ];
    }
    case "ended":
      return [`${endedText(s.endReason)}.`];
    case "idle":
      return ["It started and is waiting for its first prompt."];
    case "needs_approval":
      return [s.pendingPermission?.toolName === "ExitPlanMode" ? `${descriptorFor(s).shortLabel} has a plan for you to review.` : (s.pendingPermission?.summary ?? "A permission request."), "", "This one can only be answered in the terminal."];
    default:
      return [STATUS_DATA[s.status].label];
  }
}

/** The message for a session that just entered `s.status`. */
export function renderStatus(s: SessionState, repliesEnabled = false): OutMessage {
  const rows = repliesEnabled && REPLYABLE.includes(s.status) && isSessionId(s.sessionId) ? [[{ label: "💬 Reply", data: encodeCommandAction({ kind: "reply", id: s.sessionId }) }]] : [];
  return {
    ...buildMessage([{ text: `${TITLE[s.status] ?? STATUS_DATA[s.status].label} · ${sessionLine(s)}`, bold: true }, ...statusBody(s, rows.length > 0)], rows),
    ...(["ended", "idle"].includes(s.status) ? { silent: true } : {}),
  };
}

/** How a status message ends, given where its session went. */
export function closedLine(next: SessionState | undefined): string {
  if (!next) return "No longer waiting.";
  if (next.status === "working" || next.status === "compacting") return "✓ Back to work.";
  if (next.status === "ended") return "⏹ The session ended.";
  return `→ Now: ${STATUS_DATA[next.status].label}.`;
}

export const SUPERSEDED_LINE = "↓ A newer message follows.";

const closed = (message: OutMessage, line: string): OutMessage => {
  const combined = `${message.text}\n\n${line}`;
  const text = clip(combined, TEXT_MAX);
  const retained = combined.length > TEXT_MAX ? TEXT_MAX - 1 : combined.length;
  const marks = clampMarks(message.marks, retained);
  return { ...message, text, rows: [], ...(marks ? { marks } : {}) };
};

const listed = (labels: string[]) => (labels.length > 1 ? `${labels.slice(0, -1).join(", ")} or ${labels.at(-1)}` : (labels[0] ?? ""));

/** Sent once when AFK mode is turned on: what it will message you about, and what already waits for you. */
export function renderSummary(waiting: SessionState[], notifyOn: SessionStatus[]): OutMessage {
  const head = `🟢 AFK mode is on. You’ll hear here when a session is ${listed(notifyOn.map((s) => STATUS_DATA[s].label))}.`;
  const lines = waiting.length ? ["", "Waiting for you now:", ...waiting.map((s) => `• ${sessionLine(s)} — ${STATUS_DATA[s.status].label}`)] : ["", "Nothing is waiting for you right now."];
  return { ...buildMessage([{ text: head, bold: true }, ...lines]), silent: true };
}

// ---------- the notifier ----------

export interface StatusNotifierDeps {
  store: Store;
  /** AFK mode's current state; read on every call, so the dashboard and `sb afk` apply at once. */
  afk(): AfkState;
  channel(kind: ChannelKind): Channel | undefined;
  textGate(kind: ChannelKind): string | undefined;
  remember?(kind: ChannelKind, ref: MessageRef, sessionId: string, statusTs: string): void;
  log(message: string): void;
  now?: () => number;
  /** Runs `fn` after `ms` (setTimeout by default). */
  later?: (fn: () => void, ms: number) => { cancel(): void };
}

export interface StatusNotifier {
  /** A session's latest state (call it for every update; repeats are ignored). */
  observe(s: SessionState): void;
  /** Sends what is due, closes out what moved on, and the summary when AFK mode was just turned on. Calls never overlap. */
  sync(): Promise<void>;
  stop(): void;
}

/** A message out for a session's status, until the session leaves it. */
interface Open {
  status: SessionStatus;
  statusTs: string;
  kind: ChannelKind;
  message: OutMessage;
  ref?: MessageRef;
  closeWith?: string;
}

/** A status waiting to be sent (the approval grace, the per-session gap, or a retry). */
interface Due {
  status: SessionStatus;
  statusTs: string;
  dueAt: number;
  failures: number;
  timer?: { cancel(): void };
}

const keyOf = (s: { sessionId: string; status: SessionStatus; statusTs: string }) => `${s.sessionId}|${s.status}|${s.statusTs}`;
const defaultLater = (fn: () => void, ms: number) => {
  const t = setTimeout(fn, ms);
  return { cancel: () => clearTimeout(t) };
};

/** Statuses that are over once entered: their message never needs closing out. */
const FINAL: SessionStatus[] = ["ended"];

export function createStatusNotifier(deps: StatusNotifierDeps): StatusNotifier {
  const now = deps.now ?? Date.now;
  const later = deps.later ?? defaultLater;
  const open = new Map<string, Open>();
  const due = new Map<string, Due>();
  const seen = new Set<string>();
  const lastSent = new Map<string, number>();
  // A server (re)start with AFK mode already on sends no summary.
  const initialAfk = deps.afk();
  let previousChannel = initialAfk.on ? initialAfk.channel : null;

  async function edit(entry: Open, message: OutMessage): Promise<void> {
    if (!entry.ref) return;
    try {
      await deps.channel(entry.kind)?.edit(entry.ref, message);
    } catch (e) {
      deps.log(`sb: couldn’t update a ${CHANNEL_LABELS[entry.kind]} message: ${errorText(e)}`);
    }
  }

  function schedule(d: Due): void {
    d.timer?.cancel();
    d.timer = later(() => void sync(), Math.max(0, d.dueAt - now()));
  }

  function observe(s: SessionState): void {
    const current = open.get(s.sessionId);
    if (current && current.status !== s.status && !current.closeWith) {
      current.closeWith = closedLine(s);
      void sync();
    }
    const afk = deps.afk();
    if (!afk.on || !afk.channel || !afk.notifyOn.includes(s.status)) return;
    if (now() - Date.parse(s.statusTs) > NOTIFY_FRESH_MS) return;
    const key = keyOf(s);
    if (seen.has(key)) return;
    seen.add(key);
    const grace = s.status === "needs_approval" ? APPROVAL_GRACE_MS : 0;
    const d: Due = { status: s.status, statusTs: s.statusTs, dueAt: Math.max(now() + grace, (lastSent.get(s.sessionId) ?? -Infinity) + MIN_GAP_MS), failures: 0 };
    due.get(s.sessionId)?.timer?.cancel();
    due.set(s.sessionId, d);
    schedule(d);
  }

  async function send(id: string, d: Due, afk: AfkState): Promise<void> {
    const s = deps.store.getSession(id);
    // Moved on before it was due: a newer state, if it matters, has its own entry.
    if (!s || s.status !== d.status || s.statusTs !== d.statusTs) return void due.delete(id);
    // The approval hook's request is the message (afk.ts); only a request it can't relay needs one here.
    if (d.status === "needs_approval" && deps.store.pendingApprovals().some((a) => a.sessionId === id)) return void due.delete(id);
    const kind = afk.channel as ChannelKind;
    const channel = deps.channel(kind);
    if (!channel) return void due.delete(id);
    const older = open.get(id);
    if (older) {
      open.delete(id);
      await edit(older, closed(older.message, older.closeWith ?? SUPERSEDED_LINE));
    }
    const message = renderStatus(s, !deps.textGate(kind));
    try {
      const ref = await channel.post(message);
      deps.remember?.(kind, ref, s.sessionId, s.statusTs);
      due.delete(id);
      lastSent.set(id, now());
      if (!FINAL.includes(s.status)) open.set(id, { status: s.status, statusTs: s.statusTs, kind, message, ref });
      deps.log(`sb: told ${CHANNEL_LABELS[kind]} ${s.sessionId} is ${STATUS_DATA[s.status].label} (AFK mode)`);
    } catch (e) {
      d.failures++;
      d.dueAt = now() + RETRY_MS;
      schedule(d);
      if (d.failures === 1) deps.log(`sb: couldn’t tell ${CHANNEL_LABELS[kind]} ${s.sessionId} is ${STATUS_DATA[s.status].label} (will retry): ${errorText(e)}`);
    }
  }

  async function summary(afk: AfkState): Promise<void> {
    const channel = afk.channel ? deps.channel(afk.channel) : undefined;
    if (!channel) return;
    // Live sessions only: an ended one waits for nobody.
    const live = deps.store.listSessions({ endedSinceIso: new Date(now()).toISOString() });
    const waiting = live.filter((s) => s.status !== "ended" && STATUS_DATA[s.status].needsYou && afk.notifyOn.includes(s.status));
    try {
      await channel.post(renderSummary(waiting, afk.notifyOn));
    } catch (e) {
      deps.log(`sb: couldn’t send the AFK mode summary to ${CHANNEL_LABELS[channel.kind]}: ${errorText(e)}`);
    }
  }

  async function syncOnce(): Promise<void> {
    const afk = deps.afk();
    const nextChannel = afk.on ? afk.channel : null;
    if (nextChannel && nextChannel !== previousChannel) await summary(afk);
    previousChannel = nextChannel;
    for (const [id, entry] of [...open]) {
      const s = deps.store.getSession(id);
      const line = entry.closeWith ?? (!s || s.status !== entry.status ? closedLine(s) : undefined);
      if (!line) continue;
      open.delete(id);
      await edit(entry, closed(entry.message, line));
    }
    for (const [id, d] of [...due]) {
      if (!afk.on || !afk.channel || !afk.notifyOn.includes(d.status)) {
        d.timer?.cancel();
        due.delete(id);
      } else if (d.dueAt <= now()) {
        await send(id, d, afk);
      }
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
          deps.log(`sb: AFK status messages failed: ${errorText(e)}`);
        }
      } while (again);
    })().finally(() => {
      running = undefined;
    });
    return running;
  }

  return {
    observe,
    sync,
    stop() {
      for (const d of due.values()) d.timer?.cancel();
      due.clear();
    },
  };
}
