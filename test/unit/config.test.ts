import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DEFAULT_PORT, loadOrCreateConfig, readSettings, setWebApprovals, updateSettings } from "../../src/core/config";
import { tmp } from "../helpers";

test("default coding agent is validated and persists alongside other keys", () => {
  const path = join(tmp(), "config.json");
  expect(readSettings(path, {}).defaultHarness).toBe("claude");
  writeFileSync(path, JSON.stringify({ token: "preserved", updateCheck: false, defaultHarness: "INVALID" }));
  expect(readSettings(path, {}).defaultHarness).toBe("claude");
  expect(updateSettings(path, { defaultHarness: "codex" }, {})).toMatchObject({ defaultHarness: "codex" });
  expect(readSettings(path, {}).defaultHarness).toBe("codex");
  expect(updateSettings(path, { defaultHarness: "INVALID" }, {})).toContain("defaultHarness must be a valid harness id");
  expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ token: "preserved", updateCheck: false, defaultHarness: "codex" });
});

describe("web approvals setting", () => {
  test("off by default; on only when exactly true; toggling keeps the token and port and the 0600 mode", () => {
    const path = join(tmp(), "config.json");
    const first = loadOrCreateConfig(path, {});
    expect(first.webApprovals).toBe(false);
    setWebApprovals(path, true);
    expect(loadOrCreateConfig(path, {})).toMatchObject({ webApprovals: true, token: first.token, port: first.port });
    expect(statSync(path).mode & 0o777).toBe(0o600);
    setWebApprovals(path, false);
    expect(loadOrCreateConfig(path, {}).webApprovals).toBe(false);
    writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, "utf8")), webApprovals: "yes" }));
    expect(loadOrCreateConfig(path, {}).webApprovals).toBe(false);
  });

  test("works on a missing file (creates it) and keeps unrelated keys", () => {
    const path = join(tmp(), "nested", "config.json");
    setWebApprovals(path, true);
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ webApprovals: true });
    writeFileSync(path, JSON.stringify({ notifyOn: ["error"], webApprovals: true }));
    setWebApprovals(path, false);
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ notifyOn: ["error"], webApprovals: false });
  });
});

describe("loadOrCreateConfig", () => {
  test("creates a 0600 file with a 64-hex token and the default port", () => {
    const path = join(tmp(), "config.json");
    const config = loadOrCreateConfig(path, {});
    expect(config.port).toBe(DEFAULT_PORT);
    expect(config.token).toMatch(/^[0-9a-f]{64}$/);
    expect(statSync(path).mode & 0o777).toBe(0o600);
  });

  test("reuses an existing token", () => {
    const path = join(tmp(), "config.json");
    expect(loadOrCreateConfig(path, {}).token).toBe(loadOrCreateConfig(path, {}).token);
  });

  test("ignores unknown config keys and keeps the existing token", () => {
    const path = join(tmp(), "config.json");
    const token = "a".repeat(64);
    writeFileSync(path, JSON.stringify({ port: 8123, token, unexpectedKey: 1 }));
    expect(loadOrCreateConfig(path, {})).toMatchObject({ port: 8123, token });
    expect(JSON.parse(readFileSync(path, "utf8")).unexpectedKey).toBe(1);
  });

  test("SWITCHBOARD_PORT overrides the port without being persisted; invalid values are ignored", () => {
    const path = join(tmp(), "config.json");
    expect(loadOrCreateConfig(path, { SWITCHBOARD_PORT: "9999" }).port).toBe(9999);
    expect(JSON.parse(readFileSync(path, "utf8")).port).toBe(DEFAULT_PORT);
    expect(loadOrCreateConfig(path, { SWITCHBOARD_PORT: "abc" }).port).toBe(DEFAULT_PORT);
  });

  test("notification settings: defaults, valid custom list, invalid entries dropped, SWITCHBOARD_NOTIFY=off", () => {
    const path = join(tmp(), "config.json");
    const defaults = loadOrCreateConfig(path, {});
    expect(defaults.notifyOn).toEqual(["needs_approval", "waiting_for_input", "error"]);
    expect(defaults.macNotifications).toBe(true);
    const stored = JSON.parse(readFileSync(path, "utf8"));
    writeFileSync(path, JSON.stringify({ ...stored, notifyOn: ["needs_approval", "bogus"], macNotifications: false }));
    expect(loadOrCreateConfig(path, {})).toMatchObject({ notifyOn: ["needs_approval"], macNotifications: false });
    writeFileSync(path, JSON.stringify({ ...stored, notifyOn: ["bogus"] }));
    expect(loadOrCreateConfig(path, { SWITCHBOARD_NOTIFY: "off" })).toMatchObject({ notifyOn: ["needs_approval", "waiting_for_input", "error"], macNotifications: false });
  });

  test("background is a notification status but not an AFK status", () => {
    const path = join(tmp(), "config.json");
    loadOrCreateConfig(path, {});
    expect(updateSettings(path, { notifyOn: ["background"] }, {})).toMatchObject({ notifyOn: ["background"] });
    expect(loadOrCreateConfig(path, {}).notifyOn).toEqual(["background"]);
    expect(updateSettings(path, { afkNotifyOn: ["background"] }, {})).toContain("afkNotifyOn must list");
  });

  test("repairs only invalid fields and preserves all other settings", () => {
    const path = join(tmp(), "config.json");
    const settings = { webApprovals: true, afk: true, afkChannel: "slack", notifyOn: ["error"], afkNotifyOn: ["idle"], macNotifications: false };
    writeFileSync(path, JSON.stringify({ ...settings, token: "short", port: 1234 }));
    const repaired = loadOrCreateConfig(path, {});
    expect(repaired.port).toBe(1234);
    expect(JSON.parse(readFileSync(path, "utf8"))).toMatchObject({ ...settings, port: 1234, token: repaired.token });
    expect(existsSync(`${path}.bad`)).toBe(false);
    writeFileSync(path, JSON.stringify({ ...settings, token: repaired.token, port: -1 }));
    expect(loadOrCreateConfig(path, {})).toMatchObject({ token: repaired.token, port: DEFAULT_PORT });
    expect(JSON.parse(readFileSync(path, "utf8"))).toMatchObject({ ...settings, token: repaired.token, port: DEFAULT_PORT });
  });

  test("fills missing fields without discarding preferences", () => {
    const path = join(tmp(), "config.json");
    writeFileSync(path, JSON.stringify({ webApprovals: true, afk: true }));
    const config = loadOrCreateConfig(path, {});
    expect(config.token).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.parse(readFileSync(path, "utf8"))).toMatchObject({ webApprovals: true, afk: true, port: DEFAULT_PORT, token: config.token });
    expect(existsSync(`${path}.bad`)).toBe(false);
  });

  test("strict reload rejects invalid tokens without modifying the config", () => {
    const path = join(tmp(), "config.json");
    const text = JSON.stringify({ token: "short", port: 1234, webApprovals: true });
    writeFileSync(path, text);
    expect(() => loadOrCreateConfig(path, {}, false)).toThrow();
    expect(readFileSync(path, "utf8")).toBe(text);
    expect(existsSync(`${path}.bad`)).toBe(false);
    expect(updateSettings(path, { macNotifications: false }, {})).toMatchObject({ macNotifications: false });
  });

  test("replaces an invalid token or unreadable file", () => {
    const path = join(tmp(), "config.json");
    writeFileSync(path, '{"token":"short","port":1234}');
    const config = loadOrCreateConfig(path, {});
    expect(config.token).toMatch(/^[0-9a-f]{64}$/);
    expect(config.port).toBe(1234);
    writeFileSync(path, "not json");
    expect(loadOrCreateConfig(path, {}).token).toMatch(/^[0-9a-f]{64}$/);
  });
});
