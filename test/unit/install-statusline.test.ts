import { describe, expect, test } from "bun:test";
import { existsSync, lstatSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { checkStatusLine } from "../../src/cli/doctor";
import { claudeRunner, install, isOurStatusLine, restorePlan, statusLineCommand, statusLineScript, uninstall, withoutStatusLine, withStatusLine, type Runner } from "../../src/cli/install";
import { renderStatus } from "../../src/cli/status";
import { appPaths } from "../../src/core/paths";
import { at, REPO, session, tmp } from "../helpers";

const BUN = process.execPath;
const CMD = statusLineCommand(REPO, BUN);
const MINE = { type: "command" as const, command: "~/.claude/my-status.sh", padding: 2, refreshInterval: 5 };
const INSTALLED = JSON.stringify([{ id: "sb@switchboard-local", enabled: true, version: "0.1.0" }]);
const runner: Runner = (args) => (args[1] === "list" ? { code: 0, stdout: INSTALLED, stderr: "" } : { code: 0, stdout: "", stderr: "" });

function setup(settings: string | null) {
  const env = { SWITCHBOARD_HOME: tmp("sbhome-"), CLAUDE_CONFIG_DIR: tmp("sbcfg-") };
  const file = join(env.CLAUDE_CONFIG_DIR, "settings.json");
  if (settings !== null) writeFileSync(file, settings);
  return { env, file, record: join(env.SWITCHBOARD_HOME, "install.json") };
}
const read = (file: string) => JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;

describe("statusline command", () => {
  test("runs this checkout's script with bun, ignoring the session folder's bunfig and .env; paths single-quoted", () => {
    expect(CMD).toBe(`'${BUN}' --no-env-file '--config=${REPO}/plugin-marketplace/sb/bunfig.toml' '${statusLineScript(REPO)}'`);
    expect(existsSync(statusLineScript(REPO))).toBe(true);
    expect(existsSync(join(REPO, "plugin-marketplace", "sb", "bunfig.toml"))).toBe(true);
    expect(statusLineCommand("/x/it's", BUN)).toBe(
      `'${BUN}' --no-env-file '--config=/x/it'\\''s/plugin-marketplace/sb/bunfig.toml' '/x/it'\\''s/plugin-marketplace/sb/scripts/sb-statusline.ts'`,
    );
    expect(isOurStatusLine({ type: "command", command: CMD })).toBe(true);
    expect(isOurStatusLine(MINE)).toBe(false);
    expect(isOurStatusLine("nope")).toBe(false);
  });
});

describe("withStatusLine (pure)", () => {
  test("adds Switchboard's statusline, keeping every other key and its order", () => {
    const r = withStatusLine('{\n  "theme": "dark",\n  "model": "opus"\n}\n', CMD);
    expect("text" in r && JSON.parse(r.text)).toEqual({ theme: "dark", model: "opus", statusLine: { type: "command", command: CMD } });
    expect("text" in r && Object.keys(JSON.parse(r.text))).toEqual(["theme", "model", "statusLine"]);
    expect("text" in r && r.text.endsWith("}\n")).toBe(true);
  });

  test("wraps an existing statusline: Switchboard's takes its place, padding and refreshInterval carry over", () => {
    const r = withStatusLine(JSON.stringify({ statusLine: MINE }), CMD);
    expect(r).toEqual({ text: expect.any(String), wrapped: MINE });
    expect("text" in r && JSON.parse(r.text).statusLine).toEqual({ type: "command", command: CMD, padding: 2, refreshInterval: 5 });
  });

  test("re-install updates Switchboard's own command and keeps an earlier wrap; missing settings start empty", () => {
    const again = withStatusLine(JSON.stringify({ statusLine: { type: "command", command: "'/old/bun' '/old/sb-statusline.ts'", padding: 2 } }), CMD, MINE);
    expect("text" in again && JSON.parse(again.text).statusLine.command).toBe(CMD);
    expect("wrapped" in again && again.wrapped).toEqual(MINE);
    const empty = withStatusLine(null, CMD);
    expect("text" in empty && JSON.parse(empty.text)).toEqual({ statusLine: { type: "command", command: CMD } });
  });


  test("invalid JSON or a non-command statusline is left untouched", () => {
    expect(withStatusLine("{oops", CMD)).toEqual({ error: expect.stringContaining("not valid JSON") });
    expect(withStatusLine(JSON.stringify({ statusLine: { type: "static", text: "x" } }), CMD)).toEqual({ error: expect.stringContaining("left untouched") });
  });

  test("withoutStatusLine restores the wrapped one or removes Switchboard's; anything else is unchanged", () => {
    expect(withoutStatusLine({ a: 1, statusLine: { type: "command", command: CMD } })).toEqual({ a: 1 });
    expect(withoutStatusLine({ statusLine: { type: "command", command: CMD } }, MINE)).toEqual({ statusLine: MINE });
    expect(withoutStatusLine({ statusLine: MINE })).toEqual({ statusLine: MINE });
  });

  test("restorePlan treats Switchboard's statusline as Switchboard's own entry", () => {
    const snapshot = '{\n  "theme": "dark"\n}\n';
    expect(restorePlan(snapshot, JSON.stringify({ theme: "dark", statusLine: { type: "command", command: CMD } })).action).toBe("write-snapshot");
    expect(restorePlan(JSON.stringify({ statusLine: MINE }), JSON.stringify({ statusLine: { type: "command", command: CMD } }), MINE).action).toBe("write-snapshot");
    expect(restorePlan(snapshot, JSON.stringify({ theme: "light", statusLine: { type: "command", command: CMD } })).action).toBe("keep");
  });
});

describe("install / uninstall (fake claude CLI, temp CLAUDE_CONFIG_DIR)", () => {
  test("install adds Switchboard's statusline; uninstall restores the original bytes", () => {
    const original = '{\n    "theme": "dark"\n}\n';
    const { env, file } = setup(original);
    const steps = install({ repoRoot: REPO, env, runner, bunPath: BUN });
    expect(steps.find((s) => s.step === "statusline")).toEqual({ step: "statusline", ok: true, detail: "sb statusline" });
    expect(read(file).statusLine).toEqual({ type: "command", command: CMD });
    uninstall({ env, runner });
    expect(readFileSync(file, "utf8")).toBe(original);
  });

  test("your own statusline is wrapped, recorded, and put back by uninstall", () => {
    const original = JSON.stringify({ statusLine: MINE }, null, 2);
    const { env, file, record } = setup(original);
    const steps = install({ repoRoot: REPO, env, runner, bunPath: BUN });
    expect(steps.find((s) => s.step === "statusline")?.detail).toContain("wrapping yours");
    expect(read(record).wrappedStatusLine).toEqual(MINE);
    expect(read(file).statusLine).toMatchObject({ command: CMD, padding: 2 });
    install({ repoRoot: REPO, env, runner, bunPath: BUN });
    expect(read(record).wrappedStatusLine).toEqual(MINE);
    uninstall({ env, runner });
    expect(readFileSync(file, "utf8")).toBe(original);
  });

  test("if other settings changed since install, uninstall still takes Switchboard's statusline out and keeps the rest", () => {
    const { env, file } = setup('{\n  "theme": "dark"\n}\n');
    install({ repoRoot: REPO, env, runner, bunPath: BUN });
    writeFileSync(file, JSON.stringify({ ...read(file), theme: "light", newKey: true }, null, 2));
    const restore = uninstall({ env, runner }).find((s) => s.step === "settings restore");
    expect(restore?.detail).toContain("removed Switchboard's statusline");
    expect(read(file)).toEqual({ theme: "light", newKey: true });
  });

  test("no settings.json before install: the file is created, and removed again on uninstall", () => {
    const { env, file } = setup(null);
    install({ repoRoot: REPO, env, runner, bunPath: BUN });
    expect(read(file).statusLine).toMatchObject({ command: CMD });
    uninstall({ env, runner });
    expect(existsSync(file)).toBe(false);
  });
});

describe("doctor: statusline check", () => {
  test("ok for Switchboard's (noting a wrap), warn when missing or different, fail when pointing elsewhere", () => {
    const { env, file, record } = setup(null);
    const paths = appPaths(env);
    expect(checkStatusLine(env, REPO, paths)).toMatchObject({ level: "warn", detail: expect.stringContaining("not configured") });
    writeFileSync(file, JSON.stringify({ statusLine: MINE }));
    expect(checkStatusLine(env, REPO, paths)).toMatchObject({ level: "warn", detail: expect.stringContaining("different statusline") });
    writeFileSync(file, JSON.stringify({ statusLine: { type: "command", command: CMD } }));
    expect(checkStatusLine(env, REPO, paths)).toMatchObject({ level: "ok", detail: "sb statusline" });
    writeFileSync(record, JSON.stringify({ wrappedStatusLine: MINE }));
    expect(checkStatusLine(env, REPO, paths).detail).toContain("wrapping yours");
    writeFileSync(file, JSON.stringify({ statusLine: { type: "command", command: "'/bun' '/elsewhere/sb-statusline.ts'" } }));
    expect(checkStatusLine(env, REPO, paths).level).toBe("fail");
    writeFileSync(file, "{oops");
    expect(checkStatusLine(env, REPO, paths)).toMatchObject({ level: "warn", detail: expect.stringContaining("not valid JSON") });
  });

});

describe("sb status: cost and context columns", () => {
  test("COST and CTX come from usage; '-' when there is none yet", () => {
    const now = Date.parse(at(59));
    const lines = renderStatus(
      [session({ sessionId: "aaaaaaaa1", usage: { costUsd: 0.42, contextPct: 37.4, sampleTs: at(1) } }), session({ sessionId: "bbbbbbbb2", updatedAt: at(2) })],
      now,
    ).split("\n");
    expect(lines[0]).toContain("COST");
    expect(lines[0]).toContain("CTX");
    const withUsage = lines.find((l) => l.includes("aaaaaaaa")) ?? "";
    const without = lines.find((l) => l.includes("bbbbbbbb")) ?? "";
    expect(withUsage).toContain("$0.42");
    expect(withUsage).toContain("37%");
    expect(without).toMatch(/ - +- +bbbbbbbb/);
  });
});

describe("robustness", () => {
  test("a symlinked settings.json is written through to its target; the link stays", () => {
    const { env, file } = setup(null);
    const real = join(tmp("sbdotfiles-"), "settings.json");
    writeFileSync(real, '{"theme":"dark"}');
    symlinkSync(real, file);
    install({ repoRoot: REPO, env, runner, bunPath: BUN });
    expect(lstatSync(file).isSymbolicLink()).toBe(true);
    expect(read(real).statusLine).toEqual({ type: "command", command: CMD });
    uninstall({ env, runner });
    expect(lstatSync(file).isSymbolicLink()).toBe(true);
    expect(readFileSync(real, "utf8")).toBe('{"theme":"dark"}');
  });

  test("a missing claude binary is a failed command, not a crash", () => {
    const r = claudeRunner({ PATH: "/nonexistent" })(["--version"]);
    expect(r.code).not.toBe(0);
  });
});
