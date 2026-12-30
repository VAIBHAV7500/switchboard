import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installSkill, uninstallSkill } from "../../src/cli/skill-install";
import { harnessSetup, type HarnessSetupDeps } from "../../src/cli/commands";
import { HARNESS_IDS } from "../../src/core/harnesses";
import { HARNESSES } from "../../src/harness/registry";

const homes: string[] = [];
const repo = join(import.meta.dir, "../..");
function fixture() {
  const home = mkdtempSync(join(tmpdir(), "sb-skill-"));
  homes.push(home);
  const env = { HOME: home, CLAUDE_CONFIG_DIR: join(home, "claude-home"), CODEX_HOME: join(home, "coding-home") };
  const dirs = [join(env.CLAUDE_CONFIG_DIR, "skills"), join(env.CODEX_HOME, "skills"), join(home, ".agents", "skills")];
  return { home, env, dirs };
}
afterEach(() => { for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true }); });

test("installs readable complete copies in existing homes and refreshes managed copies", () => {
  const { home, env, dirs } = fixture();
  mkdirSync(env.CLAUDE_CONFIG_DIR); mkdirSync(env.CODEX_HOME); mkdirSync(join(home, ".config", "opencode"), { recursive: true });
  expect(installSkill(repo, env).ok).toBe(true);
  for (const dir of dirs) {
    const skill = join(dir, "switchboard-onboard");
    expect(readFileSync(join(skill, "SKILL.md"), "utf8")).toContain("Onboard a harness");
    expect(readFileSync(join(skill, "examples", "toy-translate.ts"), "utf8").length).toBeGreaterThan(0);
    expect(readFileSync(join(skill, ".switchboard-managed"), "utf8")).toContain(repo);
    writeFileSync(join(skill, "SKILL.md"), "old");
  }
  expect(installSkill(repo, env).ok).toBe(true);
  for (const dir of dirs) {
    expect(readFileSync(join(dir, "switchboard-onboard", "SKILL.md"), "utf8")).not.toBe("old");
    expect(readdirSync(dir)).toEqual(["switchboard-onboard"]);
  }
  expect(uninstallSkill(env).ok).toBe(true);
  for (const dir of dirs) expect(existsSync(join(dir, "switchboard-onboard"))).toBe(false);
});

test("skips missing homes and preserves unmanaged copies", () => {
  const { env, dirs } = fixture();
  expect(installSkill(repo, env)).toMatchObject({ ok: true, warning: true, detail: "no agent homes found" });
  mkdirSync(join(dirs[0]!, "switchboard-onboard"), { recursive: true });
  writeFileSync(join(dirs[0]!, "switchboard-onboard", "SKILL.md"), "mine");
  const report = installSkill(repo, env);
  expect(report.warning).toBe(true);
  expect(report.detail).toContain("exists and is not managed by Switchboard");
  expect(existsSync(dirs[1]!)).toBe(false);
  expect(uninstallSkill(env).ok).toBe(true);
  expect(readFileSync(join(dirs[0]!, "switchboard-onboard", "SKILL.md"), "utf8")).toBe("mine");
});

test("setup reports the skill once for multiple harnesses", () => {
  const { env } = fixture();
  mkdirSync(env.CLAUDE_CONFIG_DIR);
  const lines: string[] = [];
  const adapters = { ...HARNESSES };
  for (const id of HARNESS_IDS) {
    const adapter = adapters[id];
    adapters[id] = { ...adapter, setup: { ...adapter.setup, detect: () => ({ installed: true }), install: () => [], uninstall: () => [] } };
  }
  const deps: HarnessSetupDeps = { adapters, ctx: { repoRoot: repo, env }, tmux: () => ({ step: "tmux", ok: true, detail: "ok" }), print: line => lines.push(line), error: line => lines.push(line) };
  expect(harnessSetup("install", [], deps)).toBe(0);
  expect(lines.filter(line => line.includes("onboarding skill"))).toHaveLength(1);
});

function setupWithAllHomes() {
  const { home, env, dirs } = fixture();
  mkdirSync(env.CLAUDE_CONFIG_DIR); mkdirSync(env.CODEX_HOME); mkdirSync(join(home, ".config", "opencode"), { recursive: true });
  const lines: string[] = [];
  const uninstalled: string[] = [];
  const adapters = { ...HARNESSES };
  for (const id of HARNESS_IDS) {
    const adapter = adapters[id];
    adapters[id] = { ...adapter, setup: { ...adapter.setup, detect: () => ({ installed: true }), install: () => [], uninstall: () => { uninstalled.push(id); return []; } } };
  }
  const deps: HarnessSetupDeps = { adapters, ctx: { repoRoot: repo, env }, tmux: () => ({ step: "tmux", ok: true, detail: "ok" }), print: line => lines.push(line), error: line => lines.push(line) };
  return { env, dirs, deps, lines, uninstalled };
}

test("uninstall --harness codex keeps installed managed skill copies", () => {
  const { env, dirs, deps, lines, uninstalled } = setupWithAllHomes();
  expect(installSkill(repo, env).ok).toBe(true);
  expect(harnessSetup("uninstall", ["--harness", "codex"], deps)).toBe(0);
  for (const dir of dirs) expect(existsSync(join(dir, "switchboard-onboard", ".switchboard-managed"))).toBe(true);
  expect(lines.filter(line => line.includes("onboarding skill"))).toHaveLength(0);
  expect(uninstalled).toEqual(["codex"]);
});

test("full uninstall without --harness removes all managed skill copies and reports once", () => {
  const { env, dirs, deps, lines } = setupWithAllHomes();
  expect(installSkill(repo, env).ok).toBe(true);
  expect(harnessSetup("uninstall", [], deps)).toBe(0);
  for (const dir of dirs) expect(existsSync(join(dir, "switchboard-onboard"))).toBe(false);
  expect(lines.filter(line => line.includes("onboarding skill"))).toHaveLength(1);
});

test("install --harness codex still installs all managed skill copies", () => {
  const { dirs, deps, lines } = setupWithAllHomes();
  expect(harnessSetup("install", ["--harness", "codex"], deps)).toBe(0);
  for (const dir of dirs) expect(existsSync(join(dir, "switchboard-onboard", ".switchboard-managed"))).toBe(true);
  expect(lines.filter(line => line.includes("onboarding skill"))).toHaveLength(1);
});
