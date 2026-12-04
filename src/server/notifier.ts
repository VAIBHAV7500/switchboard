/**
 * Native macOS notifications for sessions that need the user, used only when no dashboard is
 * connected (the browser notifies otherwise). The rule is shared with the dashboard via
 * core/presentation.ts. osascript runs with an argv array (no shell) and escaped text.
 */
import type { SessionState, SessionStatus } from "../core/types";
import { isFreshTransition, notificationText } from "../core/presentation";

export const RATE_LIMIT_MS = 10_000;
const BODY_MAX = 200;

type Spawn = (cmd: string[]) => unknown;

export function notifyDecision(prev: SessionStatus | undefined, next: SessionState, notifyOn: SessionStatus[], nowMs: number): boolean {
  return isFreshTransition(prev, next, notifyOn, nowMs);
}

function escapeAppleScript(text: string): string {
  return text.replace(/[\r\n]+/g, " ").replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

export function osascriptArgs(title: string, body: string): string[] {
  const script = `display notification "${escapeAppleScript(body.slice(0, BODY_MAX))}" with title "${escapeAppleScript(title)}"`;
  return ["osascript", "-e", script];
}

export interface MacNotifier {
  notify(state: SessionState): boolean;
}

export function createMacNotifier(opts: { enabled: boolean; spawn?: Spawn; now?: () => number }): MacNotifier {
  const spawn: Spawn = opts.spawn ?? ((cmd) => Bun.spawn(cmd, { stdout: "ignore", stderr: "ignore" }));
  const now = opts.now ?? Date.now;
  const seen = new Set<string>();
  const lastSent = new Map<string, number>();
  let warned = false;
  return {
    notify(s) {
      if (!opts.enabled) return false;
      const key = `${s.sessionId}|${s.status}|${s.statusTs}`;
      const last = lastSent.get(s.sessionId) ?? -Infinity;
      if (seen.has(key) || now() - last < RATE_LIMIT_MS) return false;
      seen.add(key);
      lastSent.set(s.sessionId, now());
      const { title, body } = notificationText(s);
      try {
        spawn(osascriptArgs(title, body));
      } catch (e) {
        if (!warned) console.error(`sb: macOS notification failed: ${e}`);
        warned = true;
      }
      return true;
    },
  };
}
