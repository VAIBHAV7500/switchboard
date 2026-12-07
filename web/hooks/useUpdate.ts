import { useCallback, useEffect, useRef, useState } from "react";
import { fetchUpdate, startUpdate, type UpdateInfo } from "../lib/api";
import { followUpdate } from "../lib/update-follow";

const FOCUS_INTERVAL = 5 * 60_000;

/** Keeps update state current and follows an update across a server restart. */
export function useUpdate() {
  const [info, setInfo] = useState<UpdateInfo>();
  const [checking, setChecking] = useState(false);
  const [applying, setApplying] = useState(false);
  const [error, setError] = useState<string>();
  const mounted = useRef(false);
  const lastFocus = useRef(-Infinity);
  const cancelFollow = useRef<(() => void) | undefined>(undefined);
  const applyingRef = useRef(false);

  const follow = useCallback(() => {
    if (cancelFollow.current) return;
    cancelFollow.current = followUpdate({
      fetchInfo: fetchUpdate,
      onInfo: (next) => setInfo((previous) => next.run?.state === "done" || next.run?.state === "failed" || next.run?.state === "running" ? next : { ...next, run: previous?.run }),
      onFinish: () => { cancelFollow.current = undefined; applyingRef.current = false; setApplying(false); },
      onTimeout: () => {
        cancelFollow.current = undefined;
        applyingRef.current = false;
        setApplying(false);
        setInfo((previous) => previous?.run?.state === "running" ? { ...previous, run: { ...previous.run, state: "failed", error: "Timed out waiting for the update." } } : previous);
        setError("Timed out waiting for the update. Check the server and try again.");
      },
    });
  }, []);

  const check = useCallback(async (refresh = false) => {
    setChecking(true);
    setError(undefined);
    try {
      const next = await fetchUpdate(refresh);
      if (mounted.current) {
        setInfo(next);
        if (next.run?.state === "running") { applyingRef.current = true; setApplying(true); follow(); }
      }
    } catch (e) {
      if (mounted.current) setError(`Couldn't check: ${e instanceof Error ? e.message : String(e)}`);
    } finally { if (mounted.current) setChecking(false); }
  }, [follow]);

  const apply = useCallback(async () => {
    if (applyingRef.current) return;
    applyingRef.current = true;
    setApplying(true);
    setError(undefined);
    try {
      const { run } = await startUpdate();
      if (mounted.current) {
        setInfo((previous) => previous ? { ...previous, run } : previous);
        follow();
      }
    } catch (e) {
      applyingRef.current = false;
      if (mounted.current) { setApplying(false); setError(`Couldn't start the update: ${e instanceof Error ? e.message : String(e)}`); }
    }
  }, [follow]);

  useEffect(() => {
    mounted.current = true;
    const refresh = () => {
      if (Date.now() - lastFocus.current < FOCUS_INTERVAL) return;
      lastFocus.current = Date.now();
      void check();
    };
    refresh();
    window.addEventListener("focus", refresh);
    return () => {
      mounted.current = false;
      cancelFollow.current?.();
      cancelFollow.current = undefined;
      applyingRef.current = false;
      window.removeEventListener("focus", refresh);
    };
  }, [check]);

  return { info, checking, applying, error, check, apply };
}
