import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const home = mkdtempSync(join(tmpdir(), "sb-setup-test-"));
afterAll(() => rmSync(home, { recursive: true, force: true }));
import { harnessSetup, type HarnessSetupDeps } from "../../src/cli/commands";
import { HARNESS_IDS, type HarnessId } from "../../src/core/harnesses";
import { HARNESSES } from "../../src/harness/registry";

function fixture(detected: HarnessId[] = []) {
  const calls: string[] = [];
  const errors: string[] = [];
  const adapters = { ...HARNESSES };
  for (const id of HARNESS_IDS) {
    const adapter = HARNESSES[id];
    adapters[id] = { ...adapter, setup: { ...adapter.setup,
      detect: () => ({ installed: detected.includes(id) }),
      install: () => { calls.push(`install:${id}`); return []; },
      uninstall: () => { calls.push(`uninstall:${id}`); return []; },
    } };
  }
  const deps: HarnessSetupDeps = { adapters, ctx: { repoRoot: "/repo", env: { PATH: "", HOME: home, CLAUDE_CONFIG_DIR: join(home, "claude"), CODEX_HOME: join(home, "coding") } },
    tmux: () => ({ step: "tmux", ok: true, detail: "ok" }), print: () => {}, error: (line) => errors.push(line) };
  return { calls, errors, deps };
}

test("default uninstall runs every adapter even with an empty PATH", () => {
  const { calls, deps } = fixture();
  expect(harnessSetup("uninstall", [], deps)).toBe(0);
  expect(calls).toEqual(HARNESS_IDS.map((id) => `uninstall:${id}`));
});

test("default install includes Claude and detected adapters", () => {
  const { calls, deps } = fixture(["codex"]);
  expect(harnessSetup("install", [], deps)).toBe(0);
  expect(calls).toEqual(["install:claude", "install:codex"]);
});

test("explicit harness selects only that adapter", () => {
  const { calls, deps } = fixture();
  expect(harnessSetup("install", ["--harness", "codex"], deps)).toBe(0);
  expect(calls).toEqual(["install:codex"]);
});

test("unknown harness returns usage error without executing setup", () => {
  const { calls, deps, errors } = fixture();
  expect(harnessSetup("uninstall", ["--harness", "unknown"], deps)).toBe(2);
  expect(calls).toEqual([]);
  expect(errors).toEqual(["Unknown harness"]);
});
