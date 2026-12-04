import { expect, test } from "bun:test";
import { initialState, reducer } from "../../web/lib/store";
import { scheduleInitialSnapshot } from "../../web/hooks/useSessions";
import { at, session } from "../helpers";

test("snapshot retains newer live session values and removes omitted sessions", () => {
  const live = session({ sessionId: "a", updatedAt: at(5), statusTs: at(5), status: "working" });
  const before = reducer(reducer(initialState, { type: "upsert", session: live }), {
    type: "upsert", session: session({ sessionId: "omitted" }),
  });
  const after = reducer(before, { type: "snapshot", sessions: [session({ sessionId: "a", updatedAt: at(1), statusTs: at(1) })] });
  expect(after.sessions).toEqual({ a: live });
  expect(after.snapshotLoaded).toBe(true);
});


test("initial snapshot starts after three seconds without a socket and starts only once", () => {
  let callback: (() => void) | undefined;
  let delay = 0;
  let calls = 0;
  const schedule = ((fn: () => void, ms: number) => { callback = fn; delay = ms; return 1; }) as unknown as typeof setTimeout;
  const cancel = (() => {}) as typeof clearTimeout;
  const pending = scheduleInitialSnapshot(() => calls++, schedule, cancel);
  expect(delay).toBe(3000);
  callback?.();
  pending.start();
  expect(calls).toBe(1);
});

test("snapshot failure is retained until a snapshot succeeds", () => {
  const failed = reducer(initialState, { type: "snapshot-failed" });
  expect(failed.snapshotLoaded).toBe(false);
  expect(failed.snapshotFailed).toBe(true);
  const loaded = reducer(failed, { type: "snapshot", sessions: [] });
  expect(loaded.snapshotLoaded).toBe(true);
  expect(loaded.snapshotFailed).toBe(false);
});
