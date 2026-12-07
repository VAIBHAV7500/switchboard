/**
 * SessionEnd is not guaranteed (crash, kill, closed terminal), so live sessions are swept:
 * a dead claude pid → ended("process_exited"); a pid whose start time changed → ended("pid_reused").
 * Dead processes' cost counters are dropped so a reused pid starts fresh, after a grace counted from the
 * newest ingested sample (a stalled ingest never drops one early).
 */
import { stopRunning } from "../core/subagents";
import type { SessionState } from "../core/types";
import type { Store } from "./db";

export interface ProcessProbe {
  alive(pid: number): boolean;
  startTime(pid: number): string | undefined;
}

export const COUNTER_GRACE_MS = 60_000;
export const STALE_MS = 24 * 60 * 60 * 1000;

export const realProbe: ProcessProbe = {
  alive(pid) {
    try {
      process.kill(pid, 0);
      return true;
    } catch (e) {
      return (e as { code?: string }).code === "EPERM";
    }
  },
  startTime(pid) {
    const r = Bun.spawnSync(["ps", "-o", "lstart=", "-p", String(pid)], { stdout: "pipe", stderr: "ignore", timeout: 2000, env: { ...process.env, TZ: "UTC", LC_ALL: "C" } });
    const started = r.exitCode === 0 ? r.stdout.toString().trim() : "";
    const ms = Date.parse(`${started} UTC`);
    return Number.isFinite(ms) ? String(ms) : undefined;
  },
};

export function ended(s: SessionState, ts: string, reason: string): SessionState {
  return { ...stopRunning(s, ts), status: "ended", statusTs: ts, endedAt: ts, endReason: reason, pendingPermission: undefined, currentActivity: undefined };
}

/** Returns the updated state, or undefined when nothing changed. */
export function checkSession(s: SessionState, probe: ProcessProbe, nowIso: string): SessionState | undefined {
  if (s.pid === undefined) {
    return Date.parse(nowIso) - Date.parse(s.updatedAt) > STALE_MS ? ended(s, nowIso, "stale") : undefined;
  }
  if (!probe.alive(s.pid)) return ended(s, nowIso, "process_exited");
  const started = probe.startTime(s.pid);
  if (!started) return undefined;
  if (!s.pidStartedAt) return { ...s, pidStartedAt: started };
  return started === s.pidStartedAt ? undefined : ended(s, nowIso, "pid_reused");
}

export function sweep(store: Store, probe: ProcessProbe, nowIso: string): string[] {
  const changed: string[] = [];
  for (const session of store.liveSessions()) {
    const next = checkSession(session, probe, nowIso);
    if (!next) continue;
    store.putSession(next);
    changed.push(session.sessionId);
  }
  const latest = store.latestCounterTs();
  if (latest) {
    const cutoff = new Date(Date.parse(latest) - COUNTER_GRACE_MS).toISOString();
    for (const pid of store.idleCounterPids(cutoff)) {
      if (pid <= 1 || !probe.alive(pid)) store.deleteCounter(pid);
    }
  }
  return changed;
}
