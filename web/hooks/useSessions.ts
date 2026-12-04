import { useCallback, useEffect, useReducer, useRef } from "react";
import { groupIndex, type GroupIndex } from "../../src/core/groups";
import type { Approval, Group, SessionState } from "../../src/core/types";
import { currentBundle, fetchApprovals, fetchHealth, fetchSettings, fetchSnapshot, fetchUsage, type ServerSettings, isStaleBundle, login, SignedOutError, streamUrl, ticketFromHash, wsProtocols } from "../lib/api";
import { slotOf } from "../lib/board";
import { DEFAULT_WINDOW_DAYS } from "../lib/board-window";
import { connectLive, type LiveHandle } from "../lib/live";
import { browserMotion, createMover } from "../lib/motion";
import { initialState, isOlder, reducer } from "../lib/store";

export const snapshotRetryDelay = (result: boolean | "signed-out", cancelled: boolean): number | undefined => result === false && !cancelled ? 5000 : undefined;

/** Start once on connection, or after three seconds if the socket cannot open. */
export function scheduleInitialSnapshot(refresh: () => void, schedule: typeof setTimeout = setTimeout, cancel: typeof clearTimeout = clearTimeout) {
  let started = false;
  const start = () => {
    if (started) return;
    started = true;
    cancel(timer);
    refresh();
  };
  const timer = schedule(start, 3000);
  return { start, cancel: () => cancel(timer) };
}

/**
 * A live update slides its card when it moves it to another column or lane (a group's included). Not for an
 * update the reducer will drop as older, and not under an open panel (cards would paint over it while they slide).
 */
function movesCard(current: SessionState | undefined, next: SessionState, index: GroupIndex): boolean {
  if (!current || isOlder(next, current) || slotOf(current, index) === slotOf(next, index)) return false;
  return !document.querySelector("[data-panel]");
}

/** Sign in (one-time ticket → sign-in), load a snapshot, then follow the live stream. */
export function useSessions(windowDays: number = DEFAULT_WINDOW_DAYS) {
  const [state, dispatch] = useReducer(reducer, initialState);
  const days = useRef(windowDays);
  const reloadSessions = useRef<(() => void) | undefined>(undefined);
  useEffect(() => {
    if (days.current === windowDays) return;
    days.current = windowDays;
    reloadSessions.current?.();
  }, [windowDays]);
  // What the board shows now, so a live update can tell whether its card changes column or lane.
  const shown = useRef<Record<string, SessionState>>({});
  const lanes = useRef<GroupIndex>(groupIndex([]));
  useEffect(() => {
    shown.current = state.sessions;
  }, [state.sessions]);
  useEffect(() => {
    lanes.current = groupIndex(state.groups);
  }, [state.groups]);

  useEffect(() => {
    let cancelled = false;
    let snapshotSeq = 0;
    let approvalsSeq = 0;
    let retry: ReturnType<typeof setTimeout> | undefined;
    let initialSnapshot: ReturnType<typeof scheduleInitialSnapshot> | undefined;
    const pendingSessions = new Set<{ sessions: SessionState[]; groups?: Group[] }>();
    const pendingApprovals = new Set<Approval[]>();
    const move = createMover(browserMotion());
    let live: LiveHandle | undefined;
    const signedOut = () => dispatch({ type: "connection", connection: "signed-out" });
    /** Is the server back (and are we still signed in)? Plain HTTP, so a down server costs no failed WebSocket. */
    const probe = async (): Promise<boolean | "signed-out"> => {
      try {
        await fetchApprovals();
        return true;
      } catch (e) {
        return e instanceof SignedOutError ? "signed-out" : false;
      }
    };
    // Background tabs run their timers late (Firefox and Chrome both throttle them): coming back retries at once.
    const wake = () => {
      if (document.visibilityState === "visible") live?.wake();
    };
    document.addEventListener("visibilitychange", wake);
    window.addEventListener("focus", wake);
    window.addEventListener("online", wake);
    const loadSessions = async () => {
      const seq = ++snapshotSeq;
      const pending: { sessions: SessionState[]; groups?: Group[] } = { sessions: [] };
      pendingSessions.add(pending);
      try {
        const { sessions, groups } = await fetchSnapshot(days.current);
        if (!cancelled && seq === snapshotSeq) move(() => {
          dispatch({ type: "snapshot", sessions, groups: pending.groups ?? groups });
          for (const session of pending.sessions) dispatch({ type: "upsert", session });
        }, false);
      } catch (error) {
        if (!cancelled && seq === snapshotSeq && !(error instanceof SignedOutError)) dispatch({ type: "snapshot-failed" });
        throw error;
      } finally {
        pendingSessions.delete(pending);
      }
    };
    const loadSnapshot = async () => {
      const approvalsSeqAtStart = ++approvalsSeq;
      const pending: Approval[] = [];
      pendingApprovals.add(pending);
      try {
        await loadSessions();
        // Usage is optional (older servers lack it); never let it block the session snapshot.
        void fetchUsage()
          .then((usage) => !cancelled && dispatch({ type: "usage", usage }))
          .catch(() => undefined);
        void fetchApprovals()
          .then((approvals) => {
            if (!cancelled && approvalsSeqAtStart === approvalsSeq) {
              dispatch({ type: "approvals", approvals });
              for (const approval of pending) dispatch({ type: "approval", approval });
            }
          })
          .catch(() => undefined)
          .finally(() => pendingApprovals.delete(pending));
        // For the AFK toggle; the board works without it.
        void fetchSettings()
          .then((settings) => !cancelled && dispatch({ type: "settings", settings }))
          .catch(() => undefined);
        return true;
      } catch (e) {
        pendingApprovals.delete(pending);
        if (e instanceof SignedOutError) {
          signedOut();
          return "signed-out" as const;
        }
        return false;
      }
    };
    // A window change refetches only the sessions; the latest request wins.
    reloadSessions.current = () =>
      void loadSessions().catch((e) => {
        if (e instanceof SignedOutError) signedOut();
      });
    const start = async () => {
      const ticket = ticketFromHash(window.location.hash);
      if (ticket) {
        // Drop the one-time ticket from the address bar (and history) before using it.
        window.history.replaceState(null, "", window.location.pathname);
        await login(ticket).catch(() => false);
      }
      if (cancelled) return;
      const refresh = async () => {
        if (retry) clearTimeout(retry);
        const result = await loadSnapshot();
        const delay = snapshotRetryDelay(result, cancelled);
        if (delay !== undefined) retry = setTimeout(() => void refresh(), delay);
      };
      initialSnapshot = scheduleInitialSnapshot(() => void refresh());
      live = connectLive({
        url: streamUrl(window.location),
        protocols: () => wsProtocols(),
        probe,
        onSignedOut: signedOut,
        onSession: (session) => {
          for (const pending of pendingSessions) pending.sessions.push(session);
          const current = shown.current[session.sessionId];
          move(() => dispatch({ type: "upsert", session }), movesCard(current, session, lanes.current));
        },
        onGroups: (groups) => {
          for (const pending of pendingSessions) pending.groups = groups;
          dispatch({ type: "groups", groups });
        },
        onUsage: (usage) => dispatch({ type: "usage", usage }),
        onApproval: (approval) => {
          for (const pending of pendingApprovals) pending.push(approval);
          dispatch({ type: "approval", approval });
        },
        onSettings: (settings) => dispatch({ type: "settings", settings }),
        onState: (connection) => {
          dispatch({ type: "connection", connection });
          if (connection === "live") initialSnapshot?.start();
        },
        onReopen: () => {
          void refresh();
          // A reconnect usually means the server restarted, possibly with a rebuilt dashboard.
          void fetchHealth()
            .then((health) => !cancelled && isStaleBundle(currentBundle(), health.ui) && dispatch({ type: "update-available" }))
            .catch(() => undefined);
        },
      });
    };
    void start();
    return () => {
      cancelled = true;
      if (retry) clearTimeout(retry);
      initialSnapshot?.cancel();
      reloadSessions.current = undefined;
      live?.close();
      document.removeEventListener("visibilitychange", wake);
      window.removeEventListener("focus", wake);
      window.removeEventListener("online", wake);
    };
  }, []);

  /** Applies settings the server just answered with (the live feed brings the same, a moment later). */
  const setSettings = useCallback((settings: ServerSettings) => dispatch({ type: "settings", settings }), []);
  /** Applies groups / a session the server just answered with (the live feed brings the same, a moment later). */
  const setGroups = useCallback((groups: Group[]) => dispatch({ type: "groups", groups }), []);
  const upsertSession = useCallback((session: SessionState) => dispatch({ type: "upsert", session }), []);
  return { ...state, setSettings, setGroups, upsertSession };
}
