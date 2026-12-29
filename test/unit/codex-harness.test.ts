import { afterEach, expect, test } from "bun:test";
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SessionState } from "../../src/core/types";
import { installCodex, uninstallCodex } from "../../src/harness/codex/install";
import { readCodexUsage } from "../../src/harness/codex/usage";

const dirs: string[] = [];
function temp() { const dir = mkdtempSync(join(tmpdir(), "sb-codex-")); dirs.push(dir); return dir; }
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

test("Codex install is reversible and preserves unrelated edits", () => {
  const home = temp(), file = join(home, "hooks.json");
  const original = '{ "hooks": {}, "custom": true }\n';
  writeFileSync(file, original);
  const ctx = { env: { CODEX_HOME: home, SWITCHBOARD_HOME: join(home, "switchboard"), PATH: process.env.PATH }, repoRoot: "/tmp/space path" };
  expect(installCodex(ctx)[0]?.ok).toBe(true);
  const installed = JSON.parse(readFileSync(file, "utf8"));
  expect(installed.hooks.SessionStart[0].hooks[0].command).toBe("exec bun --no-env-file --config='/tmp/space path/plugin-marketplace/sb/bunfig.toml' '/tmp/space path/plugin-marketplace/sb/scripts/sb-hook.ts' --harness codex");
  expect(installed.hooks.PostModelRequest).toBeUndefined();
  expect(readFileSync(join(home, "switchboard", "backups", "codex-hooks.json"), "utf8")).toContain(original.trim().replaceAll('"', '\\"'));
  expect(installed.hooks.PermissionRequest[0].hooks[1].timeout).toBe(630);
  expect(uninstallCodex(ctx)[0]?.ok).toBe(true);
  expect(readFileSync(file, "utf8")).toBe(original);
  expect(installCodex(ctx)[0]?.ok).toBe(true);
  const current = JSON.parse(readFileSync(file, "utf8"));
  current.other = 42;
  writeFileSync(file, JSON.stringify(current));
  expect(uninstallCodex(ctx)[0]?.ok).toBe(true);
  expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ hooks: {}, custom: true, other: 42 });
});

test("rollout usage waits for complete lines and handles truncation", () => {
  const dir = temp(), file = join(dir, "rollout.jsonl");
  const record = JSON.stringify({ type: "event_msg", payload: { type: "token_count", info: { total_token_usage: { input_tokens: 30, output_tokens: 7 }, last_token_usage: { input_tokens: 20 }, model_context_window: 100 }, rate_limits: { primary: { window_minutes: 300, used_percent: 12, resets_at: 123 } } } });
  writeFileSync(file, record);
  const session = { sessionId: "s", nativeTranscriptPath: file } as SessionState;
  expect(readCodexUsage(session)).toBeUndefined();
  appendFileSync(file, "\n");
  expect(readCodexUsage(session)?.context_window).toEqual({ total_input_tokens: 30, total_output_tokens: 7, context_window_size: 100, used_percentage: 20 });
  expect(readCodexUsage(session)?.rate_limits?.five_hour?.used_percentage).toBe(12);
  writeFileSync(file, "{}\n");
  expect(readCodexUsage(session)).toBeUndefined();
});

test("doctor warns only for a listening Codex daemon socket", async () => {
  const { mkdirSync } = await import("node:fs");
  const { createServer } = await import("node:net");
  const { doctorCodex } = await import("../../src/harness/codex/install");
  const home = temp(), dir = join(home, "app-server-control"), socket = join(dir, "app-server-control.sock");
  mkdirSync(dir);
  const ctx = { env: { CODEX_HOME: home, SWITCHBOARD_HOME: join(home, "switchboard"), PATH: process.env.PATH }, repoRoot: "/tmp" };
  expect((await doctorCodex(ctx)).some((check) => check.label === "codex daemon")).toBe(false);
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(socket, resolve));
  try { expect((await doctorCodex(ctx)).some((check) => check.label === "codex daemon")).toBe(true); }
  finally { await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve())); }
});

test("doctor reports version and fails missing or incomplete hooks", async () => {
  const { doctorCodex } = await import("../../src/harness/codex/install");
  const home = temp();
  const ctx = { env: { CODEX_HOME: home, SWITCHBOARD_HOME: join(home, "switchboard"), PATH: process.env.PATH }, repoRoot: "/tmp/space path", print: () => {} };
  expect((await doctorCodex(ctx)).find((check) => check.label === "codex hooks")?.level).toBe("fail");
  installCodex(ctx);
  expect((await doctorCodex(ctx)).find((check) => check.label === "codex hooks")?.level).toBe("warn");
  const file = join(home, "hooks.json"), data = JSON.parse(readFileSync(file, "utf8"));
  delete data.hooks.Stop;
  writeFileSync(file, JSON.stringify(data));
  expect((await doctorCodex(ctx)).find((check) => check.label === "codex hooks")?.level).toBe("fail");
});

test("reinstall replaces old commands and restores the original hooks byte for byte", () => {
  const home = temp(), file = join(home, "hooks.json");
  const original = '{ "hooks": { "SessionStart": [{ "hooks": [{ "type": "command", "command": "echo hi" }] }] }, "custom": true }\n';
  writeFileSync(file, original);
  const ctx = { env: { CODEX_HOME: home, SWITCHBOARD_HOME: join(home, "switchboard") }, repoRoot: "/tmp/install-a", print: () => {} };
  expect(installCodex(ctx)[0]?.ok).toBe(true);
  expect(installCodex({ ...ctx, repoRoot: "/tmp/install-b" })[0]?.ok).toBe(true);
  const installed = readFileSync(file, "utf8");
  expect(installed).not.toContain("/tmp/install-a");
  expect(installed).toContain("/tmp/install-b");
  expect(uninstallCodex(ctx)[0]?.ok).toBe(true);
  expect(readFileSync(file, "utf8")).toBe(original);
});
