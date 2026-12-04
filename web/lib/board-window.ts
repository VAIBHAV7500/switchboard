import { DEFAULT_WINDOW_DAYS, parseWindowDays } from "../../src/core/window";

export * from "../../src/core/window";

/** Stored per tab (like the filter): a reload keeps the window, a new tab starts at 24 hours. */
export const WINDOW_KEY = "sb.boardWindow";

export function readWindowDays(storage: Pick<Storage, "getItem"> | undefined): number {
  try {
    return parseWindowDays(storage?.getItem(WINDOW_KEY));
  } catch {
    return DEFAULT_WINDOW_DAYS;
  }
}

export function writeWindowDays(storage: Pick<Storage, "setItem"> | undefined, days: number): void {
  try {
    storage?.setItem(WINDOW_KEY, String(days));
  } catch {
    /* Storage may be disabled or full. */
  }
}
