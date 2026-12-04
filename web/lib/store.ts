import type { Approval, Group, SessionState, UsageSummary } from "../../src/core/types";
import type { ServerSettings } from "./api";

export type Connection = "connecting" | "live" | "reconnecting" | "signed-out";

export interface State {
  sessions: Record<string, SessionState>;
  snapshotLoaded: boolean;
  snapshotFailed?: boolean;
  connection: Connection;
  usage?: UsageSummary;
  /** Permission requests waiting for an answer, by id (settled ones are dropped). */
  approvals: Record<string, Approval>;
  /** The server now serves a newer dashboard than this tab runs. */
  updateAvailable?: boolean;
  /** The server's settings, for the board's AFK toggle; kept current by the live feed. */
  settings?: ServerSettings;
  /** Session groups (board lanes across repositories); kept current by the live feed. */
  groups: Group[];
}

export type Action =
  | { type: "snapshot"; sessions: SessionState[]; groups?: Group[] }
  | { type: "snapshot-failed" }
  | { type: "groups"; groups: Group[] }
  | { type: "upsert"; session: SessionState }
  | { type: "connection"; connection: Connection }
  | { type: "usage"; usage: UsageSummary }
  | { type: "approvals"; approvals: Approval[] }
  | { type: "approval"; approval: Approval }
  | { type: "update-available" }
  | { type: "settings"; settings: ServerSettings };

export const initialState: State = { sessions: {}, snapshotLoaded: false, connection: "connecting", approvals: {}, groups: [] };

const freshness = (s: SessionState) => (s.updatedAt > s.statusTs ? s.updatedAt : s.statusTs);

/** The reducer keeps `current` over an older `next` (live updates can arrive out of order). */
export const isOlder = (next: SessionState, current: SessionState): boolean => freshness(current) > freshness(next);

export function reducer(state: State, action: Action): State {
  switch (action.type) {
    case "snapshot":
      return { ...state, snapshotLoaded: true, snapshotFailed: false, sessions: Object.fromEntries(action.sessions.map((s) => {
        const current = state.sessions[s.sessionId];
        return [s.sessionId, current && isOlder(s, current) ? current : s];
      })), groups: action.groups ?? state.groups };
    case "snapshot-failed":
      return { ...state, snapshotFailed: true };
    case "groups":
      return { ...state, groups: action.groups };
    case "upsert": {
      const current = state.sessions[action.session.sessionId];
      if (current && isOlder(action.session, current)) return state;
      return { ...state, sessions: { ...state.sessions, [action.session.sessionId]: action.session } };
    }
    case "connection":
      return state.connection === action.connection ? state : { ...state, connection: action.connection };
    case "usage":
      return { ...state, usage: action.usage };
    case "update-available":
      return state.updateAvailable ? state : { ...state, updateAvailable: true };
    case "approvals":
      return { ...state, approvals: Object.fromEntries(action.approvals.filter((a) => !a.decidedVia).map((a) => [a.id, a])) };
    case "settings":
      return { ...state, settings: action.settings };
    case "approval": {
      const { [action.approval.id]: _old, ...rest } = state.approvals;
      return { ...state, approvals: action.approval.decidedVia ? rest : { ...rest, [action.approval.id]: action.approval } };
    }
  }
}
