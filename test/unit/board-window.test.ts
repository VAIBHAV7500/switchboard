import { describe, expect, test } from "bun:test";
import { BOARD_WINDOWS, DAY_MS, DEFAULT_WINDOW_DAYS, MAX_WINDOW_DAYS, WINDOW_KEY, parseWindowDays, readWindowDays, windowMs, windowOf, writeWindowDays } from "../../web/lib/board-window";

describe("board window", () => {
  test("offers the supported windows and defaults safely", () => {
    expect(BOARD_WINDOWS.map((w) => w.days)).toEqual([1, 3, 7]);
    expect(DEFAULT_WINDOW_DAYS).toBe(1);
    expect(MAX_WINDOW_DAYS).toBe(7);
    for (const value of [null, undefined, "3.0", " 3", "4", 4, {}, NaN]) expect(parseWindowDays(value)).toBe(1);
    expect(parseWindowDays("3")).toBe(3);
    expect(parseWindowDays(7)).toBe(7);
    expect(windowOf(3).label).toBe("Last 3 days");
    expect(windowMs(7)).toBe(7 * DAY_MS);
    expect(windowOf(7).phrase).toBe("the last 7 days");
    expect(windowOf(99)).toEqual(BOARD_WINDOWS[0]);
    expect(windowMs(3)).toBe(3 * DAY_MS);
  });
  test("stores a selection and tolerates missing or inaccessible storage", () => {
    const data = new Map<string, string>();
    const storage = { getItem: (key: string) => data.get(key) ?? null, setItem: (key: string, value: string) => { data.set(key, value); } };
    expect(readWindowDays(storage)).toBe(1);
    writeWindowDays(storage, 7);
    expect(data.get(WINDOW_KEY)).toBe("7");
    expect(readWindowDays(storage)).toBe(7);
    expect(readWindowDays(undefined)).toBe(1);
    expect(readWindowDays({ getItem: () => { throw new Error(); } })).toBe(1);
    expect(() => writeWindowDays({ setItem: () => { throw new Error(); } }, 3)).not.toThrow();
  });
});
