import { relative } from "../core/time";
/** `sb status`: a plain-text table of sessions, most urgent first. */
import { existsSync } from "node:fs";
import type { Env } from "../core/env";
import { appPaths } from "../core/paths";
import { oneLine } from "../core/text";
import type { SessionState, SessionStatus } from "../core/types";
import { formatCost } from "../core/usage";
import { createStore, openDb } from "../server/db";

export const ACTIVITY_WIDTH = 60;
const DAY_MS = 24 * 60 * 60 * 1000;
const STATUS_ORDER: Record<SessionStatus, number> = {
  needs_approval: 0,
  error: 1,
  waiting_for_input: 2,
  working: 3,
  background: 4,
  compacting: 5,
  idle: 6,
  ended: 7,
};

export function relativeTime(fromIso: string, now: number): string {
  const elapsed = now - Date.parse(fromIso);
  return Number.isFinite(elapsed) ? relative(elapsed) : "?";
}

export function activityText(s: SessionState): string {
  switch (s.status) {
    case "needs_approval":
      return s.pendingPermission ? `approve? ${s.pendingPermission.summary}` : "approval needed";
    case "working":
      return s.currentActivity ?? (s.currentPrompt ? `"${s.currentPrompt}"` : "");
    case "background": {
      const jobs = s.backgroundTasks ?? [];
      if (jobs.length) return `${jobs[0]!.label}${jobs.length > 1 ? ` (+${jobs.length - 1} more)` : ""}`;
      return s.lastMessage ? `"${s.lastMessage}"` : "running in background";
    }
    case "waiting_for_input":
      return s.lastMessage ? `"${s.lastMessage}"` : "waiting for input";
    case "error":
      return s.lastMessage ? `error: ${s.lastMessage}` : "error";
    case "compacting":
      return "compacting context";
    case "ended":
      return `ended (${s.endReason ?? "unknown"})`;
    default:
      return s.title ?? "";
  }
}

export function sortForStatus(sessions: SessionState[]): SessionState[] {
  return [...sessions].sort((a, b) => STATUS_ORDER[a.status] - STATUS_ORDER[b.status] || b.updatedAt.localeCompare(a.updatedAt));
}

/** Session-derived text (folder names, messages) can't send escape sequences to your terminal. */
export const terminalSafe = (text: string): string => text.replace(/[\u0000-\u001f\u007f-\u009f]/g, "");

export function renderStatus(sessions: SessionState[], now: number): string {
  if (sessions.length === 0) return "No sessions yet. Start a Claude Code session after `sb install`.";
  const header = ["STATUS", "PROJECT", "BRANCH", "PANE", "ACTIVITY / PROMPT", "UPDATED", "COST", "CTX", "SESSION"];
  const rows = sortForStatus(sessions).map((s) => [
    s.status,
    terminalSafe(s.project || "-"),
    terminalSafe(s.gitBranch ?? "-"),
    terminalSafe(s.tmuxPane ?? "-"),
    oneLine(terminalSafe(activityText(s)), ACTIVITY_WIDTH) ?? "",
    relativeTime(s.updatedAt, now),
    s.usage ? formatCost(s.usage.costUsd) : "-",
    s.usage?.contextPct !== undefined ? `${Math.round(s.usage.contextPct)}%` : "-",
    s.sessionId.slice(0, 8),
  ]);
  const widths = header.map((h, i) => Math.max(h.length, ...rows.map((r) => (r[i] ?? "").length)));
  const format = (cells: string[]) => cells.map((c, i) => (i === cells.length - 1 ? c : c.padEnd(widths[i] ?? 0))).join("  ");
  return [header, ...rows].map(format).join("\n");
}

export function statusText(env: Env = process.env, now = Date.now(), opts: { all?: boolean } = {}): { text: string; code: number } {
  const paths = appPaths(env);
  if (!existsSync(paths.db)) return { text: "No database yet. Run `sb install` and `sb start` first.", code: 1 };
  const db = openDb(paths.db);
  try {
    const store = createStore(db);
    const sessions = store.listSessions(opts.all ? { all: true } : { endedSinceIso: new Date(now - DAY_MS).toISOString() });
    return { text: renderStatus(sessions, now), code: 0 };
  } catch (e) {
    return { text: `Could not read ${paths.db}: ${e}`, code: 1 };
  } finally {
    db.close();
  }
}
