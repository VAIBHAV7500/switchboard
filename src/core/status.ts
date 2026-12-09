import type { SessionState, SessionStatus } from "./types";

export const DEFAULT_NOTIFY_ON: SessionStatus[] = ["needs_approval", "waiting_for_input", "error"];

export const STATUS_DATA: Record<SessionStatus, { label: string; needsYou: boolean }> = {
  needs_approval: { label: "Needs approval", needsYou: true },
  error: { label: "Error", needsYou: true },
  waiting_for_input: { label: "Your turn", needsYou: true },
  working: { label: "Working", needsYou: false },
  background: { label: "Running in background", needsYou: false },
  compacting: { label: "Compacting", needsYou: false },
  idle: { label: "Idle", needsYou: false },
  ended: { label: "Ended", needsYou: false },
};

export const STATUS_ORDER: Record<SessionStatus, number> = {
  needs_approval: 0, error: 1, waiting_for_input: 2, working: 3, background: 4, compacting: 5, idle: 6, ended: 7,
};

export function sortForStatus(sessions: SessionState[]): SessionState[] {
  return [...sessions].sort((a, b) => STATUS_ORDER[a.status] - STATUS_ORDER[b.status] || b.updatedAt.localeCompare(a.updatedAt));
}
