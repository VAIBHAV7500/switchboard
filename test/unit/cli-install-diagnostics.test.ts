import { describe, expect, spyOn, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { checkStatusLine, countRecentTranscripts } from "../../src/cli/doctor";
import { claudeConfigDir, claudeRunner, install, PLATFORM_WARNING, statusLineCommand, uninstall, type Runner } from "../../src/cli/install";
import { openDashboard, type OpenDeps } from "../../src/cli/open";
import { appPaths } from "../../src/core/paths";
import { migrate, openDb } from "../../src/server/db";
import { REPO, tmp } from "../helpers";

const runner: Runner = (args) => ({ code: 0, stdout: args.includes("list") ? JSON.stringify([{ id: "sb@switchboard-local", enabled: true }]) : "", stderr: "" });
const setup = () => {
  const env = { SWITCHBOARD_HOME: tmp(), CLAUDE_CONFIG_DIR: tmp() };
  return { env, settings: join(env.CLAUDE_CONFIG_DIR, "settings.json"), record: join(env.SWITCHBOARD_HOME, "install.json") };
};

describe("CLI installation and diagnostics", () => {
  test("reinstall records and restores the newly selected statusline", () => {
    const { env, settings, record } = setup();
    const a = { type: "command", command: "status-a" };
    const b = { type: "command", command: "status-b", padding: 3 };
    writeFileSync(settings, JSON.stringify({ statusLine: a }));
    install({ repoRoot: REPO, env, runner, platform: "darwin" });
    writeFileSync(settings, JSON.stringify({ statusLine: b }));
    install({ repoRoot: REPO, env, runner, platform: "darwin" });
    expect(JSON.parse(readFileSync(record, "utf8")).wrappedStatusLine).toEqual(b);
    uninstall({ env, runner });
    expect(JSON.parse(readFileSync(settings, "utf8")).statusLine).toEqual(b);
  });

  test("uses the PATH bun and diagnoses a missing executable", () => {
    const which = spyOn(Bun, "which").mockReturnValue("/stable/bin/bun");
    try {
      expect(statusLineCommand(REPO)).toBe(statusLineCommand(REPO, "/stable/bin/bun"));
      which.mockReturnValue(null);
      expect(statusLineCommand(REPO)).toBe(statusLineCommand(REPO, process.execPath));
    } finally {
      which.mockRestore();
    }
    const { env, settings } = setup();
    writeFileSync(settings, JSON.stringify({ statusLine: { type: "command", command: statusLineCommand(REPO, "/missing/bun") } }));
    expect(checkStatusLine(env, REPO, appPaths(env))).toMatchObject({ level: "fail", detail: expect.stringContaining("sb install") });
    writeFileSync(settings, JSON.stringify({ statusLine: { type: "command", command: statusLineCommand(REPO, process.execPath) } }));
    expect(checkStatusLine(env, REPO, appPaths(env)).level).toBe("ok");
  });

  test("invalid settings retain the record for a later restore", () => {
    const { env, settings, record } = setup();
    const original = { type: "command", command: "my-status" };
    writeFileSync(settings, JSON.stringify({ statusLine: original }));
    install({ repoRoot: REPO, env, runner, platform: "darwin" });
    const installed = readFileSync(settings, "utf8");
    writeFileSync(settings, "{invalid");
    expect(uninstall({ env, runner }).at(-1)?.ok).toBe(false);
    expect(existsSync(record)).toBe(true);
    writeFileSync(settings, installed);
    uninstall({ env, runner });
    expect(JSON.parse(readFileSync(settings, "utf8")).statusLine).toEqual(original);
    expect(existsSync(record)).toBe(false);
  });

  test("dangling project and transcript entries do not stop counting", () => {
    const projects = tmp();
    const project = join(projects, "project");
    mkdirSync(project);
    symlinkSync(join(projects, "missing"), join(projects, "dangling"));
    symlinkSync(join(projects, "missing"), join(project, "dangling.jsonl"));
    writeFileSync(join(project, "valid.jsonl"), "");
    expect(countRecentTranscripts(projects, Date.now())).toBe(1);
  });

  test("a hung fake claude command times out with a useful error", () => {
    const bin = tmp();
    const fake = join(bin, "claude");
    writeFileSync(fake, "#!/bin/sh\nexec /bin/sleep 5\n");
    chmodSync(fake, 0o755);
    const result = claudeRunner({ PATH: bin }, 50)(["plugin", "list"]);
    expect(result.code).not.toBe(0);
    expect(result.stderr).toContain("timed out");
  });

  test("empty config directory uses the normal default", () => {
    expect(claudeConfigDir({ CLAUDE_CONFIG_DIR: "" })).toBe(join(homedir(), ".claude"));
  });

  test("missing open prints the ticket and the platform hint", async () => {
    const home = tmp();
    const db = openDb(join(home, "switchboard.db"));
    migrate(db);
    db.close();
    const lines: string[] = [];
    const deps: OpenDeps = { env: { SWITCHBOARD_HOME: home }, platform: "linux", fetchHealth: async () => true, openUrl: () => { throw new Error("missing open"); }, print: (line) => lines.push(line) };
    expect(await openDashboard(deps)).toBe(0);
    expect(lines[0]).toBe(PLATFORM_WARNING);
    expect(lines[1]).toContain("manually");
    expect(lines[2]).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/#ticket=/);
  });

  test("install warns only on non-macOS and continues", () => {
    const { env } = setup();
    const lines: string[] = [];
    expect(install({ repoRoot: REPO, env, runner, platform: "linux", print: (line) => lines.push(line) }).every((s) => s.ok)).toBe(true);
    expect(lines).toEqual([PLATFORM_WARNING]);
    install({ repoRoot: REPO, env, runner, platform: "darwin", print: (line) => lines.push(line) });
    expect(lines).toEqual([PLATFORM_WARNING]);
  });
});
