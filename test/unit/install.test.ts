import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { install, normalizeAfterUninstall, pluginStatus, restorePlan, uninstall, type Runner } from "../../src/cli/install";
import { REPO, tmp } from "../helpers";

const INSTALLED = JSON.stringify([{ id: "other@x", enabled: true }, { id: "sb@switchboard-local", enabled: true, version: "0.1.0", installPath: "/cache/sb" }]);
const ORIGINAL = '{\n  "theme": "dark",\n  "enabledPlugins": { "ecc@ecc": true }\n}\n';

function fakeRunner(listJson = INSTALLED) {
  const calls: string[][] = [];
  const runner: Runner = (args) => {
    calls.push(args);
    return args[1] === "list" ? { code: 0, stdout: listJson, stderr: "" } : { code: 0, stdout: "✔ done", stderr: "" };
  };
  return { calls, runner };
}

function setup(settings: string | null = ORIGINAL) {
  const env = { SWITCHBOARD_HOME: tmp("sbhome-"), CLAUDE_CONFIG_DIR: tmp("sbcfg-") };
  const settingsFile = join(env.CLAUDE_CONFIG_DIR, "settings.json");
  if (settings !== null) writeFileSync(settingsFile, settings);
  return { env, settingsFile, record: join(env.SWITCHBOARD_HOME, "install.json") };
}

describe("install (fake claude CLI)", () => {
  test("runs the official plugin commands in order and verifies the result", () => {
    const { env } = setup();
    const { calls, runner } = fakeRunner();
    const steps = install({ repoRoot: REPO, env, runner });
    expect(calls).toEqual([
      ["plugin", "uninstall", "sb@switchboard-local", "--scope", "user"],
      ["plugin", "marketplace", "remove", "switchboard-local"],
      ["plugin", "marketplace", "add", join(REPO, "plugin-marketplace")],
      ["plugin", "install", "sb@switchboard-local", "--scope", "user"],
      ["plugin", "list", "--json"],
    ]);
    expect(steps.every((s) => s.ok)).toBe(true);
  });

  test("snapshots settings.json once; a reinstall keeps the first snapshot", () => {
    const { env, settingsFile, record } = setup();
    install({ repoRoot: REPO, env, runner: fakeRunner().runner });
    const first = JSON.parse(readFileSync(record, "utf8"));
    writeFileSync(settingsFile, '{"changed":true}');
    install({ repoRoot: REPO, env, runner: fakeRunner().runner });
    const second = JSON.parse(readFileSync(record, "utf8"));
    expect(second.snapshotPath).toBe(first.snapshotPath);
    expect(readFileSync(first.snapshotPath, "utf8")).toBe(ORIGINAL);
  });

  test("records that settings.json was absent before install", () => {
    const { env, record } = setup(null);
    install({ repoRoot: REPO, env, runner: fakeRunner().runner });
    expect(JSON.parse(readFileSync(record, "utf8")).snapshotAbsent).toBe(true);
  });

  test("the verify step fails when the plugin is not listed", () => {
    const { env } = setup();
    const steps = install({ repoRoot: REPO, env, runner: fakeRunner("[]").runner });
    expect(steps.find((s) => s.step === "verify")).toMatchObject({ step: "verify", ok: false });
  });
});

describe("uninstall (fake claude CLI)", () => {
  test("restores the original bytes when only Switchboard's entries changed", () => {
    const { env, settingsFile, record } = setup();
    install({ repoRoot: REPO, env, runner: fakeRunner().runner });
    writeFileSync(settingsFile, JSON.stringify({ enabledPlugins: { "ecc@ecc": true }, extraKnownMarketplaces: {}, theme: "dark" }, null, 2));
    const steps = uninstall({ env, runner: fakeRunner().runner });
    expect(readFileSync(settingsFile, "utf8")).toBe(ORIGINAL);
    expect(steps.at(-1)?.detail).toStartWith("write-snapshot");
    expect(existsSync(record)).toBe(false);
  });

  test("leaves settings.json alone when the user changed something else", () => {
    const { env, settingsFile } = setup();
    install({ repoRoot: REPO, env, runner: fakeRunner().runner });
    const edited = JSON.stringify({ theme: "light", enabledPlugins: { "ecc@ecc": true } });
    writeFileSync(settingsFile, edited);
    const steps = uninstall({ env, runner: fakeRunner().runner });
    expect(readFileSync(settingsFile, "utf8")).toBe(edited);
    expect(steps.at(-1)?.detail).toContain("theme");
  });

  test("without an install record there is nothing to restore", () => {
    const { env } = setup();
    expect(uninstall({ env, runner: fakeRunner().runner }).at(-1)?.detail).toContain("nothing to restore");
  });

});

describe("restorePlan", () => {
  test("restores when only Switchboard entries and empty containers differ", () => {
    const current = JSON.stringify({ theme: "dark", enabledPlugins: { "sb@switchboard-local": true }, extraKnownMarketplaces: { "switchboard-local": {} } });
    expect(restorePlan('{"theme":"dark"}', current).action).toBe("write-snapshot");
  });

  test("keeps when another key changed, naming it", () => {
    const plan = restorePlan('{"theme":"dark"}', '{"theme":"light"}');
    expect(plan).toMatchObject({ action: "keep" });
    expect(plan.reason).toContain("theme");
  });

  test("deletes when settings.json did not exist before and is empty after normalising", () => {
    expect(restorePlan(null, '{"enabledPlugins":{},"extraKnownMarketplaces":{}}').action).toBe("delete");
  });

  test("keeps on invalid JSON, a missing current file, or identical bytes", () => {
    expect(restorePlan("{}", "not json").action).toBe("keep");
    expect(restorePlan("{}", null).action).toBe("keep");
    expect(restorePlan('{"a":1}', '{"a":1}')).toMatchObject({ action: "keep", reason: expect.stringContaining("identical") });
  });

  test("normalizeAfterUninstall keeps other plugins' entries", () => {
    const out = normalizeAfterUninstall({ enabledPlugins: { "sb@switchboard-local": true, "ecc@ecc": true } }, { enabledPlugins: { "ecc@ecc": true } });
    expect(out).toEqual({ enabledPlugins: { "ecc@ecc": true } });
  });
});

describe("pluginStatus", () => {
  test("parses claude plugin list --json", () => {
    expect(pluginStatus(INSTALLED)).toEqual({ installed: true, enabled: true, installPath: "/cache/sb", version: "0.1.0" });
    expect(pluginStatus("[]")).toEqual({ installed: false, enabled: false });
    expect(pluginStatus("garbage mentioning sb@switchboard-local")).toEqual({ installed: true, enabled: false });
  });

});
