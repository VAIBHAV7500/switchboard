import { describe, expect, test } from "bun:test";
import { createMacNotifier, notifyDecision, osascriptArgs } from "../../src/server/notifier";
import { session } from "../helpers";

const NOW = Date.parse("2026-11-27T10:01:00.000Z");
const ON = ["needs_approval", "waiting_for_input", "error"] as const;
const fresh = (over = {}) => session({ status: "needs_approval", statusTs: "2026-11-27T10:00:30.000Z", project: "repo-a", pendingPermission: { toolName: "Bash", summary: "Bash: npm test", since: "x" }, ...over });

describe("notifyDecision", () => {
  test("a fresh transition into a watched status notifies", () => {
    expect(notifyDecision("working", fresh(), [...ON], NOW)).toBe(true);
  });

  test("stale backfill, unchanged status, and unwatched statuses do not", () => {
    expect(notifyDecision("working", fresh({ statusTs: "2026-11-27T09:50:00.000Z" }), [...ON], NOW)).toBe(false);
    expect(notifyDecision("needs_approval", fresh(), [...ON], NOW)).toBe(false);
    expect(notifyDecision("working", fresh({ status: "idle" }), [...ON], NOW)).toBe(false);
  });
});

describe("osascriptArgs", () => {
  test("is an argv array with escaped, single-line AppleScript (no shell)", () => {
    const [cmd, flag, script] = osascriptArgs('repo "a"', 'say "hi"\\ and\nrun `x`');
    expect([cmd, flag]).toEqual(["osascript", "-e"]);
    expect(script).toBe('display notification "say \\"hi\\"\\\\ and run `x`" with title "repo \\"a\\""');
    expect(script).not.toContain("\n");
  });
});

describe("createMacNotifier", () => {
  test("dedupes the same transition and rate-limits per session", () => {
    const calls: string[][] = [];
    let now = NOW;
    const n = createMacNotifier({ enabled: true, spawn: (c) => calls.push(c), now: () => now });
    expect(n.notify(fresh())).toBe(true);
    expect(n.notify(fresh())).toBe(false);
    now += 2000;
    expect(n.notify(fresh({ status: "waiting_for_input", statusTs: "2026-11-27T10:00:50.000Z" }))).toBe(false);
    now += 10_000;
    expect(n.notify(fresh({ status: "error", statusTs: "2026-11-27T10:00:55.000Z" }))).toBe(true);
    expect(calls).toHaveLength(2);
    expect(calls[0]?.[2]).toContain("repo-a · Needs approval");
  });

  test("does nothing when disabled; spawn failures are swallowed", () => {
    const calls: string[][] = [];
    expect(createMacNotifier({ enabled: false, spawn: (c) => calls.push(c) }).notify(fresh())).toBe(false);
    expect(calls).toHaveLength(0);
    const failing = createMacNotifier({ enabled: true, spawn: () => { throw new Error("no osascript"); } });
    expect(() => failing.notify(fresh())).not.toThrow();
  });
});
