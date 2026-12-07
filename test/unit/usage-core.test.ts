import { describe, expect, test } from "bun:test";
import { money } from "../../plugin-marketplace/sb/scripts/sb-statusline";
import { costDelta, formatCost, liveWindows, localDay, parseRateLimits, recentDays } from "../../src/core/usage";

describe("costDelta (per-process cumulative counter that may reset)", () => {
  const prev = { sessionId: "A", lastCost: 1.0, lastTs: "2026-11-28T10:00:00.000Z" };

  test("the first sample of a process books zero: its cost is a pre-existing lifetime total, not today's spend", () => {
    expect(costDelta(undefined, 0.42, "2026-11-28T10:00:00.000Z", "A")).toEqual({ delta: 0, stale: false });
    expect(costDelta(undefined, 747.55, "2026-11-28T10:00:00.000Z", "A")).toEqual({ delta: 0, stale: false });
  });

  test("an increase is the difference; no change is zero", () => {
    expect(costDelta(prev, 1.25, "2026-11-28T10:01:00.000Z", "A").delta).toBeCloseTo(0.25, 10);
    expect(costDelta(prev, 1.0, "2026-11-28T10:01:00.000Z", "A")).toEqual({ delta: 0, stale: false });
  });

  test("a drop means the counter reset, so the whole new value is new spend", () => {
    expect(costDelta(prev, 0.1, "2026-11-28T10:02:00.000Z", "A")).toEqual({ delta: 0.1, stale: false });
  });

  test("a different session on the same pid starts a baseline even when the total drops", () => {
    expect(costDelta(prev, 21.12, "2026-11-28T10:01:00.000Z", "B")).toEqual({ delta: 0, stale: false });
    expect(costDelta(prev, 0.1, "2026-11-28T10:01:00.000Z", "B")).toEqual({ delta: 0, stale: false });
  });

  test("an older sample is stale even from another session", () => {
    expect(costDelta(prev, 5, "2026-11-28T09:59:59.000Z", "B")).toEqual({ delta: 0, stale: true });
  });

  test("a sample older than the last one is stale and must not look like a reset", () => {
    expect(costDelta(prev, 0.5, "2026-11-28T09:59:59.000Z", "A")).toEqual({ delta: 0, stale: true });
  });
});

describe("days", () => {
  test("localDay uses the given offset (crossing midnight) and defaults to this machine's", () => {
    expect(localDay("2026-11-28T23:30:00.000Z", 330)).toBe("2026-11-29");
    expect(localDay("2026-11-28T02:00:00.000Z", -300)).toBe("2026-11-27");
    expect(localDay("2026-11-28T12:00:00.000Z", 0)).toBe("2026-11-28");
    const iso = "2026-07-01T12:00:00.000Z";
    expect(localDay(iso)).toBe(localDay(iso, -new Date(iso).getTimezoneOffset()));
  });

  test("recentDays lists the last N days, oldest first, across a month boundary", () => {
    expect(recentDays("2026-12-02", 4)).toEqual(["2026-11-29", "2026-11-30", "2026-12-01", "2026-12-02"]);
    expect(recentDays("2026-12-02", 1)).toEqual(["2026-12-02"]);
  });
});

describe("rate limits (subscriber / gateway accounts only)", () => {
  const docsExample = {
    five_hour: { used_percentage: 23.5, resets_at: 1738425600 },
    seven_day: { used_percentage: 41.2, resets_at: 1738857600 },
    spend_limit: { used_percentage: 62.8, resets_at: 1740787200, used_usd: 62.8, limit_usd: 100, period: "monthly" },
  };

  test("parses every window that is present", () => {
    const windows = parseRateLimits(docsExample, "T");
    expect(windows.map((w) => w.window)).toEqual(["five_hour", "seven_day", "spend_limit"]);
    expect(windows[2]).toEqual({ window: "spend_limit", usedPct: 62.8, resetsAt: 1740787200, usedUsd: 62.8, limitUsd: 100, period: "monthly", sampleTs: "T" });
  });

  test("absent, partial or malformed windows are skipped", () => {
    expect(parseRateLimits(undefined, "T")).toEqual([]);
    expect(parseRateLimits({ seven_day: { used_percentage: 12 } }, "T")).toEqual([{ window: "seven_day", usedPct: 12, sampleTs: "T" }]);
    expect(parseRateLimits({ five_hour: { resets_at: 1 } } as never, "T")).toEqual([]);
    expect(parseRateLimits({ five_hour: { used_percentage: -1 } }, "T")).toEqual([]);
  });

  test("windows past their reset time are dropped", () => {
    const windows = parseRateLimits(docsExample, "T");
    expect(liveWindows(windows, 1738425600 * 1000 + 1).map((w) => w.window)).toEqual(["seven_day", "spend_limit"]);
    expect(liveWindows([{ window: "five_hour", usedPct: 5, sampleTs: "T" }], Date.now())).toHaveLength(1);
  });
});

describe("formatCost", () => {
  test("cents under a cent, otherwise two decimals; the statusline script uses the same rule", () => {
    for (const [usd, text] of [[0, "$0.00"], [0.004, "$0.004"], [0.0021629, "$0.002"], [0.42, "$0.42"], [12.3, "$12.30"], [-1, "$0.00"], [Number.NaN, "$0.00"]] as const) {
      expect(formatCost(usd)).toBe(text);
      expect(money(usd)).toBe(text);
    }
  });
});
