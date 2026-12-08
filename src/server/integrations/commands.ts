/** Read-only, pull-only chat commands: they never type into a session. */
import { homedir } from "node:os";
import { cardLine, readableText, revealInvisible } from "../../core/presentation";
import { sortForStatus, STATUS_DATA } from "../../core/status";
import { clip, oneLine } from "../../core/text";
import { relative } from "../../core/time";
import type { ChannelKind, SessionState, SessionStatus } from "../../core/types";
import { formatCost } from "../../core/usage";
import type { Store } from "../db";
import { buildMessage, errorText, TEXT_MAX, type Channel, type OutMessage, type Press } from "./channel";
import { contextLines, LABEL_MAX, sessionLine } from "./message";

/** Commands understood by both chat apps. */
export type CommandName = "list" | "status" | "screen" | "afk" | "help" | "unknown";
/** Normalize a chat command without interpreting its argument. */
export function parseCommand(text: string): { name: CommandName; arg: string } {
  const [, first = "", rest = ""] = /^(\S*)(?:\s+([\s\S]*))?$/.exec(text.trim()) ?? [];
  const name = first.replace(/^\//, "").replace(/@[^@\s]+$/, "").toLowerCase();
  const names: Record<string, CommandName> = {
    "": "help", start: "help", help: "help", list: "list", ls: "list", sessions: "list",
    status: "status", s: "status", screen: "screen", peek: "screen", afk: "afk",
  };
  return { name: name === "start" && rest.trim() ? "unknown" : names[name] ?? "unknown", arg: rest.trim() };
}
/** List live parent sessions in the same order as the status display. */
export function liveSessions(store: Store, nowMs: number): SessionState[] {
  const sessions = store.listSessions({ endedSinceIso: new Date(nowMs).toISOString() });
  return sortForStatus(sessions.filter((s) => s.status !== "ended" && !s.parentSessionId));
}

/** Resolve a number, ID, or name without guessing between matches. */
export function resolveSession(arg: string, sessions: SessionState[]): { session: SessionState } | { matches: SessionState[] } | { none: true } {
  const query = arg.trim().toLowerCase();
  let matches: SessionState[];
  if (!query) matches = sessions;
  else if (/^\d+$/.test(query)) matches = sessions[Number(query) - 1] ? [sessions[Number(query) - 1]!] : [];
  else {
    matches = sessions.filter((s) => s.sessionId.toLowerCase() === query);
    if (!matches.length && query.length >= 4) matches = sessions.filter((s) => s.sessionId.toLowerCase().startsWith(query));
    if (!matches.length) matches = sessions.filter((s) => sessionLine(s).toLowerCase().includes(query));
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

const ID_RE = /^[A-Za-z0-9_-]{1,48}$/;
/** Actions carried by command buttons. */
export type CommandAction = { kind: "list" } | { kind: "detail" | "refresh" | "screen" | "refreshScreen"; id: string };
const CODES = { detail: "d", refresh: "r", screen: "x", refreshScreen: "xr" } as const;
const KINDS = { d: "detail", r: "refresh", x: "screen", xr: "refreshScreen" } as const;

/** Keep button data within Telegram’s limit and separate from approvals. */
export function encodeCommandAction(action: CommandAction): string {
  if (action.kind === "list") return "sb:l";
  if (!ID_RE.test(action.id)) throw new Error("Invalid session ID");
  return `sb:s:${action.id}:${CODES[action.kind]}`;
}

/** Decode only our command buttons. */
export function decodeCommandAction(data: string): CommandAction | undefined {
  if (data === "sb:l") return { kind: "list" };
  const match = /^sb:s:([A-Za-z0-9_-]{1,48}):(d|r|x|xr)$/.exec(data);
  if (!match) return undefined;
  return { id: match[1]!, kind: KINDS[match[2] as keyof typeof KINDS] };
}

/** Distinguish command buttons from approval buttons. */
export const isCommandData = (data: string): boolean => decodeCommandAction(data) !== undefined;
const button = (label: string, action: CommandAction) => ({ label, data: encodeCommandAction(action) });
const age = (iso: string, now: number) => `${relative(now - Date.parse(iso))} ago`;
const sessionButtons = (s: SessionState) => ID_RE.test(s.sessionId);

/** List the first fifteen live sessions and their detail buttons. */
export function renderList(sessions: SessionState[], now = Date.now(), heading?: string): OutMessage {
  const shown = sessions.slice(0, 15);
  const title = heading ?? (sessions.length ? `📋 Sessions · ${sessions.length} live` : "📋 No live sessions");
  const lines = shown.map((s, i) =>
    `${i + 1}. ${STATUS_EMOJI[s.status]} ${sessionLine(s)} — ${oneLine(cardLine(s), 100)} · ${age(s.updatedAt, now)}`);
  if (sessions.length > 15) lines.push(`…and ${sessions.length - 15} more: use status <name>`);
  if (!sessions.length) lines.push("Start a Claude session, then try list again.");
  const rows = shown.flatMap((s, i) => sessionButtons(s)
    ? [[button(clip(`${i + 1}. ${sessionLine(s)}`, LABEL_MAX), { kind: "detail", id: s.sessionId })]] : []);
  rows.push([button("↻ Refresh", { kind: "list" })]);
  return buildMessage([{ text: title, bold: true }, ...lines], rows);
}

/** Show the session’s current state without offering terminal input. */
export function renderDetail(s: SessionState, now = Date.now(), home = homedir()): OutMessage {
  const lines: string[] = [];
  if (s.status === "waiting_for_input") lines.push(clip(readableText(s.lastMessage) || "Claude finished its turn.", 1200));
  else if (s.status === "error") lines.push(clip(readableText(s.lastMessage) || "It stopped with an error.", 1200));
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
    s.usage ? formatCost(s.usage.costUsd) : "",
    s.usage?.contextPct !== undefined ? `context ${Math.round(s.usage.contextPct)}%` : "",
    `started ${age(s.startedAt, now)}`, `updated ${age(s.updatedAt, now)}`,
  ].filter(Boolean);
  lines.push(footer.join(" · "));
  const rows = sessionButtons(s) ? [[
    button("↻ Refresh", { kind: "refresh", id: s.sessionId }),
    button("🖥 Screen", { kind: "screen", id: s.sessionId }), button("📋 List", { kind: "list" }),
  ]] : [[button("📋 List", { kind: "list" })]];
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
export function renderHelp(kind: ChannelKind, unknown = false): OutMessage {
  const prefix = kind === "slack" ? "/sb " : "/";
  return buildMessage([
    ...(unknown ? ["I didn’t understand that.", ""] : []), { text: "Commands", bold: true },
    `${prefix}list — live sessions`, `${prefix}status <n|name> — session details`,
    `${prefix}screen <n|name> — terminal screen`, `${prefix}afk on|off — change AFK mode`,
    `${prefix}help — this help`, "Replying to a session from here isn't available yet: use its terminal or the dashboard.",
  ]);
}

/** Dependencies for read-only command handling. */
export interface CommandsDeps {
  store: Store;
  channel(kind: ChannelKind): Channel | undefined;
  screen(s: SessionState): { ok: true; text: string } | { ok: false; error: string };
  afk(): { on: boolean; channel: ChannelKind | null };
  setAfk(on: boolean, kind: ChannelKind): string | undefined;
  log(message: string): void;
  now?: () => number;
  home?: string;
}
/** Route chat commands and buttons without ever sending input to a session. */
export function createCommands(deps: CommandsDeps) {
  const now = deps.now ?? Date.now;
  const sessions = () => liveSessions(deps.store, now());
  const detail = (s: SessionState) => renderDetail(s, now(), deps.home);
  const screen = (s: SessionState) => {
    const result = deps.screen(s);
    return result.ok ? renderScreen(s, result.text) : buildMessage([result.error]);
  };

  function sessionReply(command: "status" | "screen", arg: string): OutMessage {
    const result = resolveSession(arg, sessions());
    if ("session" in result) return command === "status" ? detail(result.session) : screen(result.session);
    if ("matches" in result) return renderList(result.matches, now(), result.matches.length ? "📋 Which one?" : undefined);
    return buildMessage([`No live session matches “${arg}”.`, "Use list to see live sessions."]);
  }

  function afkReply(arg: string, kind: ChannelKind): OutMessage | undefined {
    const value = arg.toLowerCase();
    if (value === "on") {
      const state = deps.afk();
      if (state.on && state.channel === kind) return buildMessage(["🟢 AFK mode is already on here."]);
      const error = deps.setAfk(true, kind);
      return error ? buildMessage([error]) : undefined;
    }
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
      if (name === "list") message = renderList(sessions(), now());
      else if (name === "status" || name === "screen") message = sessionReply(name, arg);
      else if (name === "afk") message = afkReply(arg, kind);
      else message = renderHelp(kind, name === "unknown");
      if (message) await channel.post(message);
    } catch (e) { deps.log(`sb: command failed: ${errorText(e)}`); }
  }

  async function handlePress(kind: ChannelKind, press: Press): Promise<void> {
    let note: string | undefined;
    try {
      const action = decodeCommandAction(press.data);
      const channel = deps.channel(kind);
      if (!action || !channel) { note = "That command is unavailable."; return; }
      if (action.kind === "list") { await channel.edit(press.ref, renderList(sessions(), now())); return; }
      const s = sessions().find((item) => item.sessionId === action.id);
      const refresh = action.kind === "refresh" || action.kind === "refreshScreen";
      if (!s) {
        note = "That session has ended.";
        if (refresh) await channel.edit(press.ref, buildMessage(["⏹ That session has ended."]));
        return;
      }
      const message = action.kind === "screen" || action.kind === "refreshScreen" ? screen(s) : detail(s);
      if (refresh) await channel.edit(press.ref, message);
      else await channel.post(message);
    } catch (e) { note = "Couldn’t complete that command."; deps.log(`sb: command failed: ${errorText(e)}`); }
    finally { press.done(note); }
  }
  return { handleText, handlePress };
}
