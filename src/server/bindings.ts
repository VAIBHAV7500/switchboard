import { isRecord } from "../core/json";
import type { SessionState, SpoolRecord } from "../core/types";
import { adapterFor, adapterForRecord } from "../harness/registry";
import type { Store } from "./db";
import type { ProcessProbe } from "./liveness";

type Binding = { sessionId: string; tuiId: string; generation: number; pid?: number; tmux?: { socket: string; pane: string }; active: boolean };
// A server requires a fresh show before granting access; pre-start shows wait for SessionStart.
const bindings = new WeakMap<Store, Map<string, Binding>>();
function bindingMap(store: Store): Map<string, Binding> {
  let map = bindings.get(store);
  if (!map) {
    map = new Map();
    bindings.set(store, map);
  }
  return map;
}

const MAX_BINDINGS = 256;

// Map order tracks the last accepted change, so inactive entries are evicted oldest first.
// Active entries are retained; an evicted TUI's next show is accepted as new.
function rememberBinding(map: Map<string, Binding>, binding: Binding): void {
  map.delete(binding.tuiId);
  map.set(binding.tuiId, binding);
  if (map.size <= MAX_BINDINGS) return;
  for (const [id, entry] of map) {
    if (!entry.active) map.delete(id);
    if (map.size <= MAX_BINDINGS) break;
  }
}

export function invalidateBinding(store: Store, session: SessionState): void {
  const b = session.binding && bindingMap(store).get(session.binding.tuiId);
  if (b && b.generation === session.binding?.generation) rememberBinding(bindingMap(store), { ...b, active: false });
}

export function currentBinding(store: Store, session: SessionState): boolean {
  const b = session.binding && bindingMap(store).get(session.binding.tuiId);
  if (!b || !b.active || b.sessionId !== session.sessionId || !uniquePane(b, [...bindingMap(store).values()])) return false;
  if (b.generation !== session.binding?.generation || b.pid !== session.pid) return false;
  return b.tmux?.socket === session.tmuxSocket && b.tmux?.pane === session.tmuxPane;
}

function uniquePane(candidate: Binding, all: Binding[]): boolean {
  if (!candidate.tmux) return true;
  return all.filter((other) => other.active && other.tmux?.socket === candidate.tmux?.socket && other.tmux?.pane === candidate.tmux?.pane).length === 1;
}

export function refreshBinding(store: Store, id: string, changed: Set<string>): void {
  const s = store.getSession(id);
  if (!s || adapterFor(s).identity !== "binding") return;
  const all = [...bindingMap(store).values()];
  const active = all.filter((b) => b.active && b.sessionId === id && b.pid);
  const candidate = active.length === 1 ? active[0] : undefined;
  const b = candidate && uniquePane(candidate, all) ? candidate : undefined;
  const sameGeneration = b && s.binding?.tuiId === b.tuiId && s.binding.generation === b.generation;
  const next = {
    ...s,
    pid: b?.pid,
    pidStartedAt: sameGeneration ? s.pidStartedAt : undefined,
    tmuxSocket: b?.tmux?.socket,
    tmuxPane: b?.tmux?.pane,
    binding: b ? { tuiId: b.tuiId, generation: b.generation } : undefined,
  };
  if (JSON.stringify(s) !== JSON.stringify(next)) {
    store.putSession(next);
    changed.add(id);
  }
}

function isValidShow(rec: SpoolRecord): boolean {
  if (!Number.isSafeInteger(rec.pid) || (rec.pid ?? 0) <= 1) return false;
  if (rec.tmux === undefined) return true;
  if (!rec.tmux || typeof rec.tmux !== "object") return false;
  return typeof rec.tmux.socket === "string" && typeof rec.tmux.pane === "string";
}

function sameShow(old: Binding, sessionId: string, rec: SpoolRecord): boolean {
  return old.sessionId === sessionId && old.pid === rec.pid && old.tmux?.socket === rec.tmux?.socket && old.tmux?.pane === rec.tmux?.pane;
}

export function applyBinding(store: Store, rec: SpoolRecord, changed: Set<string>, onShow?: (sessionId: string) => void): boolean {
  if (adapterForRecord(rec)?.identity !== "binding" || !isRecord(rec.payload)) return false;
  const { event, session_id: suppliedSessionId, tui_id: tuiId, generation } = rec.payload;
  if (event !== "show" && event !== "detach") return false;
  if (typeof tuiId !== "string" || !tuiId) return false;
  if (typeof generation !== "number" || !Number.isSafeInteger(generation) || generation < 0) return false;
  const map = bindingMap(store);
  const old = map.get(tuiId);
  const sessionId = typeof suppliedSessionId === "string" ? suppliedSessionId : old?.sessionId ?? "";
  if (event === "show" && (!sessionId || !isValidShow(rec))) return false;
  if (old && generation < old.generation) return true;
  if (old && generation === old.generation) {
    if (event === "show") {
      // Equal generations are idempotent only for the same show; a detach is a tombstone.
      if (!old.active || sameShow(old, sessionId, rec)) return true;
      rememberBinding(map, { ...old, active: false });
      refreshBinding(store, old.sessionId, changed);
      return true;
    }
    if (!old.active) return true;
  }
  if (event === "show") onShow?.(sessionId);
  rememberBinding(map, { sessionId, tuiId, generation, pid: rec.pid, tmux: rec.tmux, active: event === "show" });
  const affected = new Set([sessionId]);
  if (old) affected.add(old.sessionId);
  for (const id of affected) refreshBinding(store, id, changed);
  return true;
}

/** Check both the current in-memory binding and the process that owns the target. */
export function bindingProblem(store: Store, session: SessionState | undefined, target: { sock: string; pane: string }, probe?: ProcessProbe, expected?: SessionState["binding"]): { status: number; error: string } | undefined {
  if (!session || adapterFor(session).identity !== "binding") return undefined;
  const problem = { status: 409, error: "the session has no current live terminal binding" };
  if (!probe || !currentBinding(store, session) || !session.pid) return problem;
  if (!probe.alive(session.pid)) return problem;
  if (session.pidStartedAt && probe.startTime(session.pid) !== session.pidStartedAt) return problem;
  if (session.tmuxSocket !== target.sock || session.tmuxPane !== target.pane) return problem;
  if (expected && (session.binding?.tuiId !== expected.tuiId || session.binding.generation !== expected.generation)) return problem;
}
