import { describe, expect, test } from "bun:test";
import type { Transition } from "../../src/server/db";
import { percentile, summarize, waitIntervals } from "../../src/server/metrics";
import { at } from "../helpers";

const t = (sessionId: string, to: Transition["to"], seconds: number, from: Transition["from"] = null): Transition => ({ sessionId, from, to, ts: at(seconds) });
const NOW = at(59);

describe("waitIntervals", () => {
  test("a closed needs_approval wait measures entry → next transition", () => {
    const iv = waitIntervals([t("a", "working", 0), t("a", "needs_approval", 10), t("a", "working", 40)], NOW);
    expect(iv).toEqual([{ sessionId: "a", status: "needs_approval", start: at(10), end: at(40), durationMs: 30_000 }]);
  });

  test("a finished turn followed by the session ending is not a wait", () => {
    expect(waitIntervals([t("a", "waiting_for_input", 0), t("a", "ended", 30)], NOW)).toEqual([]);
  });

  test("an unanswered wait is open and measured to now", () => {
    const [iv] = waitIntervals([t("a", "needs_approval", 9)], NOW);
    expect(iv?.end).toBeUndefined();
    expect(iv?.durationMs).toBe(50_000);
  });

  test("sessions are paired independently and unsorted input is handled", () => {
    const iv = waitIntervals([t("b", "working", 20), t("a", "working", 5), t("b", "needs_approval", 10), t("a", "waiting_for_input", 1)], NOW);
    expect(iv.map((i) => `${i.sessionId}:${i.durationMs}`).sort()).toEqual(["a:4000", "b:10000"]);
  });
});

describe("summarize / percentile", () => {
  test("median, p90, max and long waits per status; open waits counted separately", () => {
    const base = { sessionId: "x", start: at(0) };
    const s = summarize([
      { ...base, status: "needs_approval", end: at(10), durationMs: 10_000 },
      { ...base, status: "needs_approval", end: at(20), durationMs: 20_000 },
      { ...base, status: "needs_approval", end: at(1), durationMs: 400_000 },
      { ...base, status: "needs_approval", durationMs: 5000 },
    ]);
    expect(s.needs_approval).toEqual({ count: 3, medianMs: 20_000, p90Ms: 400_000, maxMs: 400_000, over5m: 1, open: 1 });
    expect(s.waiting_for_input).toEqual({ count: 0, medianMs: null, p90Ms: null, maxMs: null, over5m: 0, open: 0 });
  });

  test("percentile of an empty list is null", () => {
    expect(percentile([], 0.5)).toBeNull();
  });
});
