import { useSyncExternalStore } from "react";
import { harnessOf, isBuiltinHarness, setRuntimeDescriptors, type HarnessId } from "../../src/core/harnesses";
import { fetchHarnesses, type HarnessInfo } from "./api";

let snapshot: HarnessInfo[] = [];
const listeners = new Set<() => void>();
let lastUnknownReload = -Infinity;
let pending: Promise<void> | undefined;

export function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function getSnapshot(): HarnessInfo[] { return snapshot; }

export function useHarnesses(): HarnessInfo[] {
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

export function canResume(session: { harness?: HarnessId }, items: HarnessInfo[]): boolean {
  const id = harnessOf(session);
  return items.find((item) => item.id === id)?.resume ?? isBuiltinHarness(id);
}

type Fetch = (input: string, init?: RequestInit) => Promise<Response>;

export function loadHarnesses(fetchImpl?: Fetch): Promise<void> {
  if (pending) return pending;
  pending = fetchHarnesses(fetchImpl).then((items) => {
    snapshot = items;
    setRuntimeDescriptors(items.filter((item) => !isBuiltinHarness(item.id)));
    listeners.forEach((listener) => listener());
  }).finally(() => { pending = undefined; });
  return pending;
}

/** Refresh when a session references a descriptor we haven't received, at most once every ten seconds. */
export function reloadUnknownHarnesses(ids: readonly string[], fetchImpl?: Fetch): void {
  if (!ids.some((id) => !isBuiltinHarness(id) && !snapshot.some((item) => item.id === id))) return;
  const now = Date.now();
  if (now - lastUnknownReload < 10_000) return;
  lastUnknownReload = now;
  void loadHarnesses(fetchImpl).catch(() => undefined);
}
