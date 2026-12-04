import { relative } from "../../src/core/time";
export { relative } from "../../src/core/time";
/**
 * Pure presentation logic for sessions. No React, no DOM: shared by the dashboard and the
 * server's macOS notifier, so the same labels and the same notification rule apply everywhere.
 */
import { STATUS_DATA } from "../../src/core/status";
import type { Approval, RateLimitWindow, SessionState, SessionStatus } from "../../src/core/types";
import { cardLine, endedText, inputText, INVISIBLE_RE, isFreshTransition, LINE_MAX, notificationText, NOTIFY_FRESH_MS, plainText, revealInvisible } from "../../src/core/presentation";
import { oneLine } from "../../src/core/text";
export { cardLine, endedText, inputText, isFreshTransition, LINE_MAX, notificationText, NOTIFY_FRESH_MS, oneLine, plainText, revealInvisible };
export { DEFAULT_NOTIFY_ON } from "../../src/core/status";
import { formatCost } from "../../src/core/usage";

export type Tone = "attention" | "attention-outline" | "attention-soft" | "active" | "active-soft" | "neutral" | "muted";
export type IconName = "shield-alert" | "circle-alert" | "message-square" | "loader" | "hourglass" | "layers" | "circle" | "circle-slash";

export interface StatusMeta {
  label: string;
  tone: Tone;
  icon: IconName;
  needsYou: boolean;
}

export const STATUS_META: Record<SessionStatus, StatusMeta> = {
  needs_approval: { ...STATUS_DATA.needs_approval, tone: "attention", icon: "shield-alert" },
  error: { ...STATUS_DATA.error, tone: "attention-outline", icon: "circle-alert" },
  waiting_for_input: { ...STATUS_DATA.waiting_for_input, tone: "attention-soft", icon: "message-square" },
  working: { ...STATUS_DATA.working, tone: "active", icon: "loader" },
  background: { ...STATUS_DATA.background, tone: "active-soft", icon: "hourglass" },
  compacting: { ...STATUS_DATA.compacting, tone: "active-soft", icon: "layers" },
  idle: { ...STATUS_DATA.idle, tone: "neutral", icon: "circle" },
  ended: { ...STATUS_DATA.ended, tone: "muted", icon: "circle-slash" },
};

const NEEDS_YOU_RANK: Partial<Record<SessionStatus, number>> = { needs_approval: 0, error: 1, waiting_for_input: 2 };
export const ENDED_WINDOW_MS = 24 * 60 * 60 * 1000;
/** Statuses a user can choose to be alerted about, in the order the board ranks them. */
export const ALERT_STATUSES: SessionStatus[] = ["needs_approval", "error", "waiting_for_input", "idle", "ended"];

/** A path with the home folder shown as `~` (macOS `/Users/<name>`, Linux `/home/<name>`). */
export function homeRelative(path: string): string {
  return path.replace(/^\/(?:Users|home)\/[^/]+(?=\/|$)/, "~");
}

/** From this many tool calls on, the card says how old Claude's last sentence is. */
export const STALE_NARRATION_CALLS = 5;

/** The tool call under a working card's narration (with the narration's age once stale); the narration line already shows it when there is none. */
export function cardActivity(s: SessionState): string | undefined {
  if (s.status !== "working" || !s.narration || !s.currentActivity) return undefined;
  const ago = s.narrationToolsAgo ?? 0;
  const age = ago >= STALE_NARRATION_CALLS ? ` · ${ago} tool calls since` : "";
  return oneLine(s.currentActivity, LINE_MAX - age.length) + age;
}

export function needsYouOrder(a: SessionState, b: SessionState): number {
  const rank = (NEEDS_YOU_RANK[a.status] ?? 9) - (NEEDS_YOU_RANK[b.status] ?? 9);
  return rank || a.statusTs.localeCompare(b.statusTs);
}

export interface Groups {
  needsYou: SessionState[];
  working: SessionState[];
  idle: SessionState[];
  ended: SessionState[];
}

const byRecent = (a: SessionState, b: SessionState) => b.updatedAt.localeCompare(a.updatedAt);

export function groupSessions(sessions: SessionState[], nowMs: number): Groups {
  const recentEnd = (s: SessionState) => nowMs - Date.parse(s.endedAt ?? s.statusTs) <= ENDED_WINDOW_MS;
  return {
    needsYou: sessions.filter((s) => STATUS_META[s.status].needsYou).sort(needsYouOrder),
    working: sessions.filter((s) => s.status === "working" || s.status === "background" || s.status === "compacting").sort(byRecent),
    idle: sessions.filter((s) => s.status === "idle").sort(byRecent),
    ended: sessions.filter((s) => s.status === "ended" && recentEnd(s)).sort((a, b) => (b.endedAt ?? "").localeCompare(a.endedAt ?? "")),
  };
}

export function waitingFor(s: SessionState, nowMs: number): string | undefined {
  return STATUS_META[s.status].needsYou ? `waiting ${relative(nowMs - Date.parse(s.statusTs))}` : undefined;
}

export function titleFor(needsYouCount: number): string {
  return needsYouCount > 0 ? `(${needsYouCount}) SwitchBoard` : "SwitchBoard";
}

/** A session page's tab title: the needs-you count still leads, so a background tab shows it. */
export function pageTitle(needsYouCount: number, project: string): string {
  return `${needsYouCount > 0 ? `(${needsYouCount}) ` : ""}${project || "Session"} — SwitchBoard`;
}

const MODE_LABELS: Record<string, string> = {
  plan: "plan mode",
  acceptEdits: "accepting edits",
  bypassPermissions: "bypassing permissions",
  auto: "auto mode",
};

/** The modes offered in the picker, in Claude's Shift+Tab order. */
export const MODE_OPTIONS = ["default", "acceptEdits", "plan", "auto", "bypassPermissions"] as const;

const MODE_SHORT: Record<string, string> = { default: "Default", acceptEdits: "Accept edits", plan: "Plan", auto: "Auto", bypassPermissions: "Bypass" };

/** One or two words per mode, for the picker: a native select is as wide as its longest option. */
export const modeShortLabel = (mode: string): string => MODE_SHORT[mode] ?? mode;

export function permissionModeBadge(mode: string | undefined): { label: string; risky: boolean } | undefined {
  if (!mode || mode === "default") return undefined;
  return { label: MODE_LABELS[mode] ?? mode, risky: mode === "bypassPermissions" };
}

export function taskProgress(s: SessionState): string | undefined {
  if (s.tasks.length === 0) return undefined;
  return `${s.tasks.filter((t) => t.done).length}/${s.tasks.length} tasks`;
}

export const shortId = (id: string) => id.slice(0, 8);

export function accessibleName(s: SessionState): string {
  const running = s.subagents?.filter((a) => a.status === "running").length ?? 0;
  const agents = running ? `, ${running} ${running === 1 ? "subagent" : "subagents"} running` : "";
  const count = s.backgroundTasks?.length ?? 0;
  const jobs = count ? `, ${count} background ${count === 1 ? "job" : "jobs"} running` : "";
  const label = STATUS_META[s.status].label;
  const line = cardLine(s);
  // A line that only repeats the status ("Ended", "Working") isn't read twice.
  // A non-default mode is read too: on the card it is only a badge inside this labelled button.
  const mode = permissionModeBadge(s.permissionMode);
  const base = `${[s.project || "session", label, ...(line && line !== label ? [line] : []), ...(mode ? [mode.label] : [])].join(", ")}${jobs}${agents}`;
  if (!s.usage) return base;
  const ctx = s.usage.contextPct !== undefined ? `, context ${Math.round(s.usage.contextPct)}% full` : "";
  return `${base}, ${formatCost(s.usage.costUsd)} spent${ctx}`;
}

/** What the panel's Terminal section can offer for a session. */
export type TerminalAvailability = "open" | "not-tmux" | "resume" | "none";

export function terminalAvailability(s: SessionState): TerminalAvailability {
  if (s.status === "ended") return s.cwd ? "resume" : "none";
  return s.tmuxPane && s.tmuxSocket ? "open" : "not-tmux";
}

export interface NewSessionErrors {
  name?: string;
  dir?: string;
}

/** Client-side checks for the New session form; the server re-validates (folder exists, name free). */
export function validateNewSession(input: { name: string; dir: string }): NewSessionErrors {
  const errors: NewSessionErrors = {};
  const name = input.name.trim();
  const dir = input.dir.trim();
  // The name is optional (the server picks a random one); a given name needs a letter or digit to survive tmux.
  if (name && !/[A-Za-z0-9]/.test(name)) errors.name = "Use at least one letter or digit, or leave it empty";
  if (!dir) errors.dir = "Enter a folder";
  else if (!(dir === "~" || dir.startsWith("~/") || dir.startsWith("/"))) errors.dir = "Use an absolute path, or one starting with ~/";
  return errors;
}

/**
 * The dashboard session a launch or resume became, once its first hook arrives. Matched by PID as
 * well as pane: `claude -p` runs spawned by hooks (e.g. session summarisers) share the pane, not the PID.
 */
export function findLaunched(sessions: SessionState[], launch: { pane: string; socket: string; pid: number }): SessionState | undefined {
  return sessions.find((s) => s.status !== "ended" && s.pid === launch.pid && s.tmuxPane === launch.pane && s.tmuxSocket === launch.socket);
}

export { formatCost };

/** Context usage at or above this share is flagged. */
export const CONTEXT_HIGH_PCT = 80;

export const contextLabel = (pct: number | undefined): string | undefined => (pct === undefined ? undefined : `ctx ${Math.round(pct)}%`);

/** 950 → "950", 65055 → "65.1k", 1000000 → "1M". */
export function formatTokens(n: number): string {
  if (n < 1000) return String(Math.round(n));
  if (n < 1_000_000) return `${(n / 1000).toFixed(n < 10_000 ? 1 : 0).replace(/\.0$/, "")}k`;
  return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`;
}

const WINDOW_LABELS: Record<RateLimitWindow["window"], { short: string; long: string }> = {
  five_hour: { short: "5h", long: "5-hour quota" },
  seven_day: { short: "7d", long: "7-day quota" },
  spend_limit: { short: "Spend", long: "Spend limit" },
};

export const windowLabel = (w: RateLimitWindow["window"]) => WINDOW_LABELS[w];

/** "resets 15:40" within a day, otherwise "resets Mon 15:40" (local time). */
export function resetLabel(resetsAtSec: number | undefined, nowMs: number): string | undefined {
  if (resetsAtSec === undefined) return undefined;
  const at = new Date(resetsAtSec * 1000);
  const time = at.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  return at.getTime() - nowMs < 24 * 60 * 60 * 1000 ? `resets ${time}` : `resets ${at.toLocaleDateString([], { weekday: "short" })} ${time}`;
}

/** 512 → "512 B", 4200 → "4.1 KB", 1572864 → "1.5 MB". */
export function formatBytes(n: number): string {
  if (n < 1024) return `${Math.round(n)} B`;
  const [value, unit] = n < 1024 * 1024 ? [n / 1024, "KB"] : [n / (1024 * 1024), "MB"];
  return `${value.toFixed(1).replace(/\.0$/, "")} ${unit}`;
}

/** The session's newest permission request still waiting for an answer. */
export function pendingApprovalFor(approvals: Approval[], sessionId: string): Approval | undefined {
  return approvals.filter((a) => a.sessionId === sessionId && !a.decidedVia).sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
}

/** The hook shortens long values ("…[+N chars]"); say so, since that is what the user approves. */
export const isShortened = (text: string): boolean => /…\[\+\d+ chars\]/.test(text);


/** Detect invisible and direction-changing characters. */
export const hasInvisible = (text: string): boolean => new RegExp(INVISIBLE_RE.source, "u").test(text);
