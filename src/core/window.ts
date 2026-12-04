/** How far back the board shows ended sessions ("Done"); live sessions always show. Shared by the dashboard and the server's /api/sessions?days=. */
export const DAY_MS = 24 * 60 * 60 * 1000;
export interface BoardWindow {
  days: number;
  label: string;
  phrase: string;
}
export const BOARD_WINDOWS: readonly BoardWindow[] = [
  { days: 1, label: "Last 24 hours", phrase: "the last 24 hours" },
  { days: 3, label: "Last 3 days", phrase: "the last 3 days" },
  { days: 7, label: "Last 7 days", phrase: "the last 7 days" },
];
export const DEFAULT_WINDOW_DAYS = 1;
export const MAX_WINDOW_DAYS = 7;
/** A known window's days, else the default: for a query parameter or a stored value. */
export function parseWindowDays(raw: unknown): number {
  if (typeof raw !== "number" && !(typeof raw === "string" && /^\d+$/.test(raw))) return DEFAULT_WINDOW_DAYS;
  const days = Number(raw);
  return BOARD_WINDOWS.some((window) => window.days === days) ? days : DEFAULT_WINDOW_DAYS;
}

export function windowOf(days: number): BoardWindow {
  return BOARD_WINDOWS.find((window) => window.days === days) ?? BOARD_WINDOWS[0]!;
}

export const windowMs = (days: number): number => days * DAY_MS;

