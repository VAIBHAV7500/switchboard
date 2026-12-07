import { useEffect, useRef, useState } from "react";
import type { SessionStatus } from "../../src/core/types";
import { fetchSuggestion } from "../lib/api";

/** Delay before the first read, allowing Claude to draw its suggestion. */
export const SUGGESTION_FIRST_MS = 1500;
/** Interval between subsequent reads. */
export const SUGGESTION_POLL_MS = 4000;

/** Whether the session can currently show a suggestion. */
export const suggestionWanted = (enabled: boolean, status: SessionStatus): boolean => enabled && status === "waiting_for_input";

/** Polls the waiting session without retaining results across session or status changes. */
export function useSuggestion(sessionId: string, status: SessionStatus, enabled: boolean, load = fetchSuggestion): string | undefined {
  const [value, setValue] = useState<{ generation: number; suggestion: string | undefined }>();
  const identity = useRef({ sessionId, status, enabled, generation: 0 });
  if (identity.current.sessionId !== sessionId || identity.current.status !== status || identity.current.enabled !== enabled) {
    identity.current = { sessionId, status, enabled, generation: identity.current.generation + 1 };
  }
  const generation = identity.current.generation;
  useEffect(() => {
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    if (suggestionWanted(enabled, status)) {
      const poll = async () => {
        try {
          const suggestion = await load(sessionId);
          if (!stopped) setValue({ generation, suggestion });
        } catch { /* Keep the last suggestion on transient errors. */ }
        if (!stopped) timer = setTimeout(poll, SUGGESTION_POLL_MS);
      };
      timer = setTimeout(poll, SUGGESTION_FIRST_MS);
    }
    return () => { stopped = true; clearTimeout(timer); };
  }, [sessionId, status, enabled, load, generation]);
  return suggestionWanted(enabled, status) && value?.generation === generation ? value.suggestion : undefined;
}
