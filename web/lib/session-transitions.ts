import type { SessionState, SessionStatus } from "../../src/core/types";

export function transitionSeed(seeded: boolean, snapshotLoaded: boolean, sessions: SessionState[]): { seeded: boolean; statuses?: Map<string, SessionStatus> } {
  if (seeded || !snapshotLoaded) return { seeded };
  return { seeded: true, statuses: new Map(sessions.map((s) => [s.sessionId, s.status])) };
}

