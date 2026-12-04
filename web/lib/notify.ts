import type { SessionState, SessionStatus } from "../../src/core/types";
import { ALERT_STATUSES, DEFAULT_NOTIFY_ON, isFreshTransition, notificationText } from "./view";

export interface AlertPrefs {
  enabled: boolean;
  statuses: SessionStatus[];
}

export const PREFS_KEY = "sb.alerts";
export const DEFAULT_PREFS: AlertPrefs = { enabled: false, statuses: DEFAULT_NOTIFY_ON };

interface KeyValueStore {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export function loadPrefs(storage: KeyValueStore | undefined): AlertPrefs {
  try {
    const parsed = JSON.parse(storage?.getItem(PREFS_KEY) ?? "null") as Partial<AlertPrefs> | null;
    if (!parsed) return DEFAULT_PREFS;
    return {
      enabled: parsed.enabled === true,
      statuses: Array.isArray(parsed.statuses) ? parsed.statuses.filter((s) => ALERT_STATUSES.includes(s)) : DEFAULT_NOTIFY_ON,
    };
  } catch {
    return DEFAULT_PREFS;
  }
}

export function savePrefs(storage: KeyValueStore | undefined, prefs: AlertPrefs): void {
  try {
    storage?.setItem(PREFS_KEY, JSON.stringify(prefs));
  } catch {
    // storage unavailable (private mode); preference lasts for this page only
  }
}

export function shouldNotify(prev: SessionStatus | undefined, next: SessionState, prefs: AlertPrefs, nowMs: number): boolean {
  return prefs.enabled && isFreshTransition(prev, next, prefs.statuses, nowMs);
}

export function showNotification(s: SessionState): void {
  if (typeof Notification === "undefined" || Notification.permission !== "granted") return;
  const { title, body } = notificationText(s);
  new Notification(title, { body, tag: s.sessionId });
}
