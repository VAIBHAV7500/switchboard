import type { SessionStatus } from "./types";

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
