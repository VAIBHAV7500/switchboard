/**
 * SessionEnd is not guaranteed (crash, kill, closed terminal), so live sessions are swept:
 * a dead claude pid → ended("process_exited"); a pid whose start time changed → ended("pid_reused").
 * A dead pid's cost counter is dropped once ingest applies a sample written after it was seen dead,
 * so none of its samples are still waiting and a reused pid starts fresh.
 */
import { stopRunning } from "../core/subagents";
import type { SessionState } from "../core/types";
import type { Store } from "./db";
import { invalidateBinding } from "./bindings";
import { adapterFor } from "../harness/registry";

export interface ProcessProbe {
  alive(pid: number): boolean;
  startTime(pid: number): string | undefined;
}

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
  if (adapterFor(s).identity === "binding") return checkBoundSession(s, probe, nowIso);
  if (s.pid === undefined) {
    return Date.parse(nowIso) - Date.parse(s.updatedAt) > STALE_MS ? ended(s, nowIso, "stale") : undefined;
  }
  if (!probe.alive(s.pid)) return ended(s, nowIso, "process_exited");
  const started = probe.startTime(s.pid);
  if (!started) return undefined;
  if (!s.pidStartedAt) return { ...s, pidStartedAt: started };
  return started === s.pidStartedAt ? undefined : ended(s, nowIso, "pid_reused");
}

function checkBoundSession(s: SessionState, probe: ProcessProbe, nowIso: string): SessionState | undefined {
  if (s.pid === undefined) return Date.parse(nowIso) - Date.parse(s.updatedAt) > STALE_MS ? ended(s, nowIso, "stale") : undefined;
  if (!probe.alive(s.pid)) return unbind(s);
  const started = probe.startTime(s.pid);
  if (s.pidStartedAt && started && started !== s.pidStartedAt) return unbind(s);
  if (!s.pidStartedAt && started) return { ...s, pidStartedAt: started };
  return undefined;
}

function unbind(s: SessionState): SessionState {
  return { ...s, pid: undefined, pidStartedAt: undefined, tmuxSocket: undefined, tmuxPane: undefined, binding: undefined };
}

export function sweep(store: Store, probe: ProcessProbe, nowIso: string): string[] {
  const changed: string[] = [];
  for (const session of store.liveSessions()) {
    const next = checkSession(session, probe, nowIso);
    if (!next) continue;
    if (adapterFor(session).identity === "binding" && session.binding && !next.binding) invalidateBinding(store, session);
    store.putSession(next);
    changed.push(session.sessionId);
  }
  return changed;
}

/** Pruning waits for a newer ingested sample: an exact sequential-pid reuse resuming the same session at a lower total is booked as a reset.
 * This negligible residual needs the process start time in each sample for a full fix. */
export function pruneCounters(store: Store, probe: ProcessProbe, deadSince: Map<number, string>, nowIso: string): void {
  const latest = store.latestCounterTs(nowIso);
  for (const pid of store.counterPids()) {
    if (pid <= 1) {
      store.deleteCounter(pid);
      deadSince.delete(pid);
      continue;
    }
    if (probe.alive(pid)) {
      deadSince.delete(pid);
      continue;
    }
    const since = deadSince.get(pid) ?? nowIso;
    deadSince.set(pid, since);
    if (latest !== undefined && latest > since) {
      store.deleteCounter(pid);
      deadSince.delete(pid);
    }
  }
}
