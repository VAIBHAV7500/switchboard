import { describe, expect, spyOn, test } from "bun:test";
import type { UpdateInfo } from "../../src/core/update";
import { updateCommand } from "../../src/cli/update";

function info(overrides: Partial<UpdateInfo> = {}): UpdateInfo {
  return { enabled: true, current: { version: "1.0.0", commit: "abcdef123" }, status: "available", checkedAt: 1, ahead: 0, behind: 1, latest: { version: "1.1.0", commit: "123456789" }, changes: [], ...overrides };
}

describe("sb update", () => {
  test.each([
    ["up-to-date", "Up to date"],
    ["available", "Update available"],
    ["ahead", "ahead"],
    ["diverged", "diverged"],
    ["unknown", "unknown"],
  ] as const)("--check reports %s without applying", async (status, expected) => {
    const log = spyOn(console, "log").mockImplementation(() => {});
    let applied = false;
    try {
      expect(await updateCommand(["--check"], ".", { check: async () => info({ status }), apply: async () => { applied = true; return info(); } })).toBe(0);
      expect(log.mock.calls[0]?.[0]).toContain(expected);
      expect(applied).toBe(false);
    } finally { log.mockRestore(); }
  });

  test("check reports availability without applying", async () => {
    const log = spyOn(console, "log").mockImplementation(() => {});
    let applied = false;
    try {
      expect(await updateCommand(["--check"], ".", { check: async () => info(), apply: async () => { applied = true; return info(); } })).toBe(0);
      expect(applied).toBe(false);
      expect(log.mock.calls[0]?.[0]).toContain("Update available");
    } finally { log.mockRestore(); }
  });

  test("blocks updates when a preflight blocker is present", async () => {
    const log = spyOn(console, "log").mockImplementation(() => {});
    const error = spyOn(console, "error").mockImplementation(() => {});
    let applied = false;
    try {
      const blocked = info({ blocker: "Tracked files have local changes" });
      const updater = { check: async () => blocked, apply: async () => { applied = true; return blocked; } };
      expect(await updateCommand([], ".", updater)).toBe(1);
      expect(await updateCommand(["--check"], ".", updater)).toBe(0);
      expect(applied).toBe(true);
      expect(log.mock.calls.some((call) => String(call[0]).includes("Blocked: Tracked files have local changes"))).toBe(true);
    } finally { log.mockRestore(); error.mockRestore(); }
  });

  test("--check returns an error exit code when the check fails", async () => {
    const log = spyOn(console, "log").mockImplementation(() => {});
    const error = spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(await updateCommand(["--check"], ".", { check: async () => info({ error: "offline" }), apply: async () => info() })).toBe(1);
    } finally { log.mockRestore(); error.mockRestore(); }
  });

  test("applies directly so the updater records preflight failures", async () => {
    const log = spyOn(console, "log").mockImplementation(() => {});
    const error = spyOn(console, "error").mockImplementation(() => {});
    let checked = false;
    try {
      const result = info({ status: "unknown", blocker: "Detached HEAD", run: { state: "failed", error: "Detached HEAD", from: "abc", startedAt: 1 } });
      expect(await updateCommand([], ".", { check: async () => { checked = true; return result; }, apply: async () => result })).toBe(1);
      expect(checked).toBe(false);
      expect(error.mock.calls[0]?.[0]).toBe("Detached HEAD");
    } finally { log.mockRestore(); error.mockRestore(); }
  });

  test("reports failures from the update run", async () => {
    const log = spyOn(console, "log").mockImplementation(() => {});
    const error = spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(await updateCommand([], ".", { check: async () => info(), apply: async () => info({ run: { state: "failed", error: "install failed", from: "abc", startedAt: 1 } }) })).toBe(1);
      expect(error.mock.calls[0]?.[0]).toBe("install failed");
    } finally { log.mockRestore(); error.mockRestore(); }
  });
});
