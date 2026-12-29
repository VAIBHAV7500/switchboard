/** Chat commands, AFK off and opt-in session replies. */
import { homedir } from "node:os";
import { descriptorFor } from "../../core/harnesses";
import { COMMANDS } from "../../core/chat-commands";
import { cardLine, readableText, revealInvisible } from "../../core/presentation";
import { sortForStatus, STATUS_DATA } from "../../core/status";
import { clip, oneLine } from "../../core/text";
import { relative } from "../../core/time";
import type { ChannelKind, SessionState, SessionStatus } from "../../core/types";
import { formatCost } from "../../core/usage";
import type { Store } from "../db";
import { buildMessage, errorText, TEXT_MAX, type Channel, type OutMessage, type Press, type MessageRef } from "./channel";
import { encodeReplyTarget, REPLYABLE, type ReplyTarget, type SessionReplyTarget } from "./reply";
import { contextLines, LABEL_MAX } from "./message";
import { sessionLine } from "../../core/story";

/** Commands understood by both chat apps. */
export type CommandName = (typeof COMMANDS)[number]["name"] | "unknown";

/** Normalize a chat command without interpreting its argument. */
export function parseCommand(text: string): { name: CommandName; arg: string } {
  const [, first = "", rest = ""] = /^(\S*)(?:\s+([\s\S]*))?$/.exec(text.trim()) ?? [];
  const name = first.replace(/^\//, "").replace(/@[^@\s]+$/, "").toLowerCase();
  const command = COMMANDS.find((item) => item.name === name || (item.aliases as readonly string[]).includes(name));
  return { name: name === "start" && rest.trim() ? "unknown" : name === "" ? "help" : command?.name ?? "unknown", arg: rest.trim() };
}
/** List live parent sessions in the same order as the status display. */
export function liveSessions(store: Store, nowMs: number): SessionState[] {
  const sessions = store.listSessions({ endedSinceIso: new Date(nowMs).toISOString() });
  return sortForStatus(sessions.filter((s) => s.status !== "ended" && !s.parentSessionId));
}

/** Resolve a number, ID, or name without guessing between matches. */
export function resolveSession(arg: string, sessions: SessionState[], idsOnly = false): { session: SessionState } | { matches: SessionState[] } | { none: true } {
  const query = arg.trim().toLowerCase();
  let matches: SessionState[];
  if (!query) matches = sessions;
  else if (/^\d+$/.test(query)) matches = sessions[Number(query) - 1] ? [sessions[Number(query) - 1]!] : [];
  else {
    matches = sessions.filter((s) => s.sessionId.toLowerCase() === query);
    if (!matches.length && query.length >= 4) matches = sessions.filter((s) => s.sessionId.toLowerCase().startsWith(query));
    if (!matches.length && !idsOnly) matches = sessions.filter((s) => sessionLine(s).toLowerCase().includes(query));
  }
  if (matches.length === 1) return { session: matches[0]! };
  if (matches.length || !query) return { matches };
  return { none: true };
}
/** Consistent status marks across command replies. */
export const STATUS_EMOJI: Record<SessionStatus, string> = {
  needs_approval: "🔐", waiting_for_input: "💬", error: "⚠️", working: "⚙️",
  background: "⏳", compacting: "🗜", idle: "○", ended: "⏹",
};

export const ID_RE = /^[A-Za-z0-9_-]{1,48}$/;
export const isSessionId = (id: string): boolean => ID_RE.test(id);
export const LIST_LIMIT = 15;
/** Actions carried by command buttons. */
export type CommandAction = { kind: "list" } | { kind: "detail" | "refresh" | "screen" | "refreshScreen" | "reply"; id: string };
const CODES = { detail: "d", refresh: "r", screen: "x", refreshScreen: "xr", reply: "p" } as const;
const KINDS = { d: "detail", r: "refresh", x: "screen", xr: "refreshScreen", p: "reply" } as const;

/** Keep button data within Telegram’s limit and separate from approvals. */
export function encodeCommandAction(action: CommandAction): string {
  if (action.kind === "list") return "sb:l";
  if (!isSessionId(action.id)) throw new Error("Invalid session ID");
  return `sb:s:${action.id}:${CODES[action.kind]}`;
}

/** Decode only our command buttons. */
export function decodeCommandAction(data: string): CommandAction | undefined {
  if (data === "sb:l") return { kind: "list" };
  const match = /^sb:s:([A-Za-z0-9_-]{1,48}):(d|r|x|xr|p)$/.exec(data);
  if (!match) return undefined;
  return { id: match[1]!, kind: KINDS[match[2] as keyof typeof KINDS] };
}

/** Distinguish command buttons from approval buttons. */
export const isCommandData = (data: string): boolean => decodeCommandAction(data) !== undefined;
const button = (label: string, action: CommandAction) => ({ label, data: encodeCommandAction(action) });
const age = (iso: string, now: number) => `${relative(now - Date.parse(iso))} ago`;
const sessionButtons = (s: SessionState) => isSessionId(s.sessionId);

/** List the first fifteen live sessions and their detail buttons. */
export function renderList(sessions: SessionState[], now = Date.now(), heading?: string): OutMessage {
  const shown = sessions.slice(0, LIST_LIMIT);
  const title = heading ?? (sessions.length ? `📋 Sessions · ${sessions.length} live` : "📋 No live sessions");
  const lines = shown.map((s, i) =>
    `${i + 1}. ${STATUS_EMOJI[s.status]} ${sessionLine(s)} — ${oneLine(cardLine(s), 100)} · ${age(s.updatedAt, now)}`);
  if (sessions.length > LIST_LIMIT) lines.push(`…and ${sessions.length - LIST_LIMIT} more: use status <name>`);
  if (!sessions.length) lines.push("Start a coding-agent session, then try list again.");
  const rows = shown.flatMap((s, i) => sessionButtons(s)
    ? [[button(clip(`${i + 1}. ${sessionLine(s)}`, LABEL_MAX), { kind: "detail", id: s.sessionId })]] : []);
  rows.push([button("↻ Refresh", { kind: "list" })]);
  return buildMessage([{ text: title, bold: true }, ...lines], rows);
}

/** Show the session’s current state and available actions. */
export function renderDetail(s: SessionState, now = Date.now(), home = homedir(), canReply = false): OutMessage {
  const lines: string[] = [];
  if (s.status === "waiting_for_input") lines.push(clip(revealInvisible(readableText(s.lastMessage)) || `${descriptorFor(s).shortLabel} finished its turn.`, 1200));
  else if (s.status === "error") lines.push(clip(revealInvisible(readableText(s.lastMessage)) || "It stopped with an error.", 1200));
  else if (s.status === "needs_approval") {
    lines.push(s.pendingPermission?.summary ?? "A permission request.");
    lines.push("Answer it from its request message while AFK mode is on, on the dashboard, or in the terminal.");
  }
  else lines.push(oneLine(cardLine(s), 300));
  if (s.currentPrompt && (s.customTitle || s.aiTitle || s.title)) lines.push(`You asked: ${oneLine(s.currentPrompt, 200)}`);
  if (s.tasks.length) {
    lines.push(`Tasks ${s.tasks.filter((t) => t.done).length}/${s.tasks.length}`);
    lines.push(...s.tasks.slice(0, 8).map((t) => `${t.done ? "✓" : "○"} ${oneLine(t.subject, 200)}`));
    if (s.tasks.length > 8) lines.push(`…and ${s.tasks.length - 8} more`);
  }
  if (s.backgroundTasks?.length) {
    const more = s.backgroundTasks.length > 1 ? ` (+${s.backgroundTasks.length - 1} more)` : "";
    lines.push(`Background: ${s.backgroundTasks[0]!.label}${more}`);
  }
  lines.push(...contextLines(s, home).filter((line) => line.startsWith("In ")));
  const footer = [
    s.usage?.costUsd !== undefined ? formatCost(s.usage.costUsd) : "",
    s.usage?.contextPct !== undefined ? `context ${Math.round(s.usage.contextPct)}%` : "",
    `started ${age(s.startedAt, now)}`, `updated ${age(s.updatedAt, now)}`,
  ].filter(Boolean);
  lines.push(footer.join(" · "));
  const rows = sessionButtons(s) ? [[
    button("↻ Refresh", { kind: "refresh", id: s.sessionId }),
    button("🖥 Screen", { kind: "screen", id: s.sessionId }), button("📋 List", { kind: "list" }),
  ]] : [[button("📋 List", { kind: "list" })]];
  if (canReply && REPLYABLE.includes(s.status) && sessionButtons(s)) rows.push([button("💬 Reply", { kind: "reply", id: s.sessionId })]);
  return buildMessage([{ text: `${STATUS_EMOJI[s.status]} ${STATUS_DATA[s.status].label} · ${sessionLine(s)}`, bold: true }, ...lines], rows);
}

/** Send only the newest screen lines that fit in a chat message. */
export function renderScreen(s: SessionState, screen: string): OutMessage {
  const header = `🖥 Screen · ${sessionLine(s)}`;
  const clean = screen.replace(/\t/g, " ").replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, "");
  const lines = revealInvisible(clean).split("\n").map((line) => line.trimEnd());
  while (lines.length && !lines.at(-1)) lines.pop();
  let text = lines.join("\n") || "The screen is empty.";
  const max = TEXT_MAX - header.length - 1;
  if (text.length > max) {
    text = text.slice(-(max - 2));
    const newline = text.indexOf("\n");
    if (newline >= 0) text = text.slice(newline + 1);
    text = `…\n${text}`;
  }
  const rows = sessionButtons(s) ? [[
    button("↻ Refresh", { kind: "refreshScreen", id: s.sessionId }), button("Details", { kind: "detail", id: s.sessionId }),
  ]] : [];
  return buildMessage([{ text: header, bold: true }, { text, code: true }], rows);
}

/** Show the app-specific command syntax. */
export function renderHelp(kind: ChannelKind, unknown = false, replies = false): OutMessage {
  const prefix = kind === "slack" ? "/sb " : "/";
  return buildMessage([
    ...(unknown ? ["I didn’t understand that.", ""] : []), { text: "Commands", bold: true },
    ...COMMANDS.filter((command) => command.name !== "reply" || replies)
      .map((command) => `${prefix}${command.name}${command.args} — ${command.help}`),
    "Numbers refer to your latest list for this app (for 15 minutes).",
    ...(!replies ? ["Replying from chat is off: turn it on in Settings → Integrations on your computer (it works while AFK mode is on)."] : []),
  ]);
}

/** Dependencies for command handling and opted-in replies. */
export interface CommandsDeps {
  store: Store;
  channel(kind: ChannelKind): Channel | undefined;
  screen(s: SessionState): { ok: true; text: string } | { ok: false; error: string };
  afk(): { on: boolean; channel: ChannelKind | null };
  setAfk(on: boolean, kind: ChannelKind): string | undefined;
  log(message: string): void;
  afkReplies?(): boolean;
  remember?(kind: ChannelKind, ref: MessageRef, id: string, ts: string): void;
  lookup?(kind: ChannelKind, ref: MessageRef): ReplyTarget | undefined;
  sendReply?(kind: ChannelKind, target: SessionReplyTarget, text: string): Promise<void>;
  textGate(kind: ChannelKind): string | undefined;
  now?: () => number;
  home?: string;
}
/** Route chat commands and buttons, including opted-in session replies. */
export function createCommands(deps: CommandsDeps) {
  const now = deps.now ?? Date.now;
  const sessions = () => liveSessions(deps.store, now());
  const enabled = (kind: ChannelKind) => !deps.textGate(kind);
  const snapshots = new Map<ChannelKind, { at: number; sessions: Array<{ sessionId: string; statusTs: string }> }>();
  const snapshot = (kind: ChannelKind, list: SessionState[]) => snapshots.set(kind, { at: now(), sessions: list.slice(0, LIST_LIMIT).map(({ sessionId, statusTs }) => ({ sessionId, statusTs })) });
  const detail = (s: SessionState, kind: ChannelKind) => renderDetail(s, now(), deps.home, enabled(kind));
  const remember = (kind: ChannelKind, ref: MessageRef, s: SessionState) => deps.remember?.(kind, ref, s.sessionId, s.statusTs);
  const screen = (s: SessionState) => {
    const result = deps.screen(s);
    return result.ok ? renderScreen(s, result.text) : buildMessage([result.error]);
  };

  function sessionReply(command: "status" | "screen", arg: string, kind: ChannelKind): { message: OutMessage; session?: SessionState; listSnapshot?: SessionState[] } {
    const all = sessions();
    const saved = snapshots.get(kind);
    const fresh = saved && now() >= saved.at && now() - saved.at <= 15 * 60_000;
    const item = fresh && /^\d+$/.test(arg) ? saved.sessions[Number(arg) - 1] : undefined;
    const result = fresh && /^\d+$/.test(arg)
      ? (item ? resolveSession(item.sessionId, all, true) : { none: true } as const)
      : resolveSession(arg, all);
    if ("session" in result) return { message: command === "status" ? detail(result.session, kind) : screen(result.session), session: result.session };
    if ("matches" in result) return { message: renderList(result.matches, now(), result.matches.length ? "📋 Which one?" : undefined), listSnapshot: result.matches };
    return { message: buildMessage([`No live session matches “${arg}”.`, "Use list to see live sessions."]) };
  }

  function afkReply(arg: string, kind: ChannelKind): OutMessage | undefined {
    const value = arg.toLowerCase();
    if (value === "on") return buildMessage(["Turn AFK mode on from the dashboard or with `sb afk on` on your computer."]);
    if (value === "off") return buildMessage([deps.setAfk(false, kind) ?? "AFK mode is off."]);
    if (!value) return buildMessage([deps.afk().on ? "🟢 AFK mode is on." : "AFK mode is off."]);
    return renderHelp(kind, true);
  }

  async function handleText(kind: ChannelKind, text: string): Promise<void> {
    try {
      const channel = deps.channel(kind);
      if (!channel) return;
      const { name, arg } = parseCommand(text);
      let message: OutMessage | undefined;
      let session: SessionState | undefined;
      deps.log(`sb: ${kind === "telegram" ? "Telegram" : "Slack"} command: ${name}${name === "afk" && ["on", "off"].includes(arg.toLowerCase()) ? ` ${arg.toLowerCase()}` : ""}`);
      let listSnapshot: SessionState[] | undefined;
      if (name === "list") { listSnapshot = sessions(); message = renderList(listSnapshot, now()); }
      else if (name === "status" || name === "screen") ({ message, session, listSnapshot } = sessionReply(name, arg, kind));
      else if (name === "reply") {
        const match = /^(\S+)\s+([\s\S]+)$/.exec(arg);
        if (!match) message = buildMessage(["Use reply <n|id> <text>."]);
        else {
          const query = match[1]!;
          const all = sessions();
          let target: SessionReplyTarget | undefined;
          if (/^\d+$/.test(query)) {
            const saved = snapshots.get(kind);
            const item = saved && now() - saved.at <= 15 * 60_000 && now() >= saved.at ? saved.sessions[Number(query) - 1] : undefined;
            if (item) target = { type: "session", ...item };
          } else {
            const result = resolveSession(query, all, true);
            if ("session" in result) target = { type: "session", sessionId: result.session.sessionId };
          }
          if (!target) message = buildMessage([/^\d+$/.test(query) ? "Send list first, then reply <n> <text> — or use the Reply button." : "Choose one live session by ID. Use list to see sessions."]);
          else if (!deps.sendReply) message = buildMessage(["Replies are unavailable."]);
          else { await deps.sendReply(kind, target, match[2]!); return; }
        }
      }
      else if (name === "afk") message = afkReply(arg, kind);
      else message = renderHelp(kind, name === "unknown", deps.afkReplies?.() === true);
      if (message) { const ref = await channel.post(message); if (session) remember(kind, ref, session); if (listSnapshot) snapshot(kind, listSnapshot); }
    } catch (e) { deps.log(`sb: command failed: ${errorText(e)}`); }
  }

  async function handlePress(kind: ChannelKind, press: Press): Promise<void> {
    let note: string | undefined;
    try {
      const action = decodeCommandAction(press.data);
      const channel = deps.channel(kind);
      deps.log(`sb: command press ${action?.kind ?? "unknown"} from ${kind}`);
      if (!action || !channel) { note = "That command is unavailable."; return; }
      if (action.kind === "list") { const list = sessions(); await channel.edit(press.ref, renderList(list, now())); snapshot(kind, list); return; }
      const s = sessions().find((item) => item.sessionId === action.id);
      const refresh = action.kind === "refresh" || action.kind === "refreshScreen";
      if (!s) {
        note = "That session has ended.";
        if (refresh) await channel.edit(press.ref, buildMessage(["⏹ That session has ended."]));
        return;
      }
      if (action.kind === "reply") {
        const target = deps.lookup?.(kind, press.ref);
        if (!enabled(kind) || !channel.ask) { note = "Replying from chat is off or unavailable."; return; }
        if (!target || target.type !== "session" || target.sessionId !== s.sessionId || target.statusTs !== s.statusTs) { note = `That message is out of date: ${sessionLine(s)} has moved on. Use status to see it now.`; return; }
        if (!REPLYABLE.includes(s.status)) { note = `${sessionLine(s)} is ${STATUS_DATA[s.status].label} now; reply when it's your turn.`; return; }
        const ref = await channel.ask({ text: `💬 Reply to ${sessionLine(s)}: type your message.`, placeholder: "Type your reply", metadata: encodeReplyTarget(target), trigger: press.trigger });
        if (ref) remember(kind, ref, s);
        return;
      }
      const message = action.kind === "screen" || action.kind === "refreshScreen" ? screen(s) : detail(s, kind);
      if (refresh) { await channel.edit(press.ref, message); remember(kind, press.ref, s); }
      else { const ref = await channel.post(message); remember(kind, ref, s); }
    } catch (e) { note = "Couldn’t complete that command."; deps.log(`sb: command failed: ${errorText(e)}`); }
    finally { press.done(note); }
  }
  return { handleText, handlePress };
}
