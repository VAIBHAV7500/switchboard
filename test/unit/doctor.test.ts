import { describe, expect, test } from "bun:test";
import { copyFileSync, mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { compareSemver, countRecentTranscripts, doctor, doctorExitCode, newestFixtureVersion, PLUGIN_FILES, renderChecks, type DoctorDeps } from "../../src/cli/doctor";
import { createStore, migrate, openDb } from "../../src/server/db";
import { REPO, session, tmp } from "../helpers";

function deps(overrides: { version?: string; list?: string; healthy?: boolean } = {}): DoctorDeps {
  const env = { SWITCHBOARD_HOME: tmp("sbhome-"), CLAUDE_CONFIG_DIR: tmp("sbcfg-"), SWITCHBOARD_PORT: "1" };
  return {
    env,
    repoRoot: REPO,
    now: Date.now(),
    run: (cmd) => {
      if (cmd[1] === "--version") return { code: 0, stdout: `${overrides.version ?? "2.1.326"} (Claude Code)`, stderr: "" };
      return { code: 0, stdout: overrides.list ?? "[]", stderr: "" };
    },
    fetchHealth: async () => overrides.healthy ?? true,
  };
}

const find = (checks: Awaited<ReturnType<typeof doctor>>, label: string) => checks.find((c) => c.label === label);

describe("doctor", () => {
  test("a missing plugin and an unreachable server are failures", async () => {
    const checks = await doctor(deps({ healthy: false }));
    expect(find(checks, "plugin")?.level).toBe("fail");
    expect(find(checks, "server")?.level).toBe("fail");
    expect(doctorExitCode(checks)).toBe(1);
  });

  test("counts sessions in an older database", async () => {
    const d = deps();
    const db = openDb(join(d.env.SWITCHBOARD_HOME!, "switchboard.db"));
    migrate(db);
    createStore(db).putSession(session({ sessionId: "old", status: "working", updatedAt: new Date(d.now).toISOString() }));
    db.run("ALTER TABLE session_usage DROP COLUMN has_cost");
    db.run("ALTER TABLE session_usage DROP COLUMN effort");
    db.close();
    const checks = await doctor(d);
    expect(find(checks, "sessions")).toMatchObject({ level: "ok", detail: "1 live" });
    expect(find(checks, "coverage (24h)")?.detail).toContain("1 sessions recorded");
  });

  test("a Claude Code version newer than the fixtures is a warning", async () => {
    expect(find(await doctor(deps({ version: "9.9.9" })), "claude")?.level).toBe("warn");
  });

  /** A plugin cache holding a copy of every plugin file sb runs from it. */
  function cachedPlugin(): string {
    const cache = tmp("sbcache-");
    for (const file of PLUGIN_FILES) {
      mkdirSync(join(cache, dirname(file)), { recursive: true });
      copyFileSync(join(REPO, "plugin-marketplace/sb", file), join(cache, file));
    }
    return cache;
  }

  test("an installed, enabled plugin whose cached files match the repo passes", async () => {
    const list = JSON.stringify([{ id: "sb@switchboard-local", enabled: true, version: "0.2.0", installPath: cachedPlugin() }]);
    const checks = await doctor(deps({ list }));
    expect(find(checks, "plugin")?.level).toBe("ok");
    expect(find(checks, "plugin files")?.level).toBe("ok");
    expect(doctorExitCode(checks)).toBe(0);
  });

  test("a stale hook shim, or a cache missing the approval hook, is a warning naming the files; /sb:share files are no longer required", async () => {
    const stale = cachedPlugin();
    writeFileSync(join(stale, "scripts/sb-hook.ts"), "// old");
    const missing = cachedPlugin();
    rmSync(join(missing, "scripts/sb-approve.ts"));
    const check = async (cache: string) => find(await doctor(deps({ list: JSON.stringify([{ id: "sb@switchboard-local", enabled: true, installPath: cache }]) })), "plugin files");
    expect(await check(stale)).toMatchObject({ level: "warn", detail: expect.stringContaining("scripts/sb-hook.ts") });
    expect(await check(missing)).toMatchObject({ level: "warn", detail: expect.stringContaining("scripts/sb-approve.ts") });
    expect(await check(cachedPlugin())).toMatchObject({ level: "ok" });
  });

  test("web approvals are reported off by default, and on once switched on", async () => {
    const d = deps();
    expect(find(await doctor(d), "web approvals")).toMatchObject({ level: "ok", detail: expect.stringContaining("off") });
    const config = JSON.parse(readFileSync(join(d.env.SWITCHBOARD_HOME!, "config.json"), "utf8")) as Record<string, unknown>;
    writeFileSync(join(d.env.SWITCHBOARD_HOME!, "config.json"), JSON.stringify({ ...config, webApprovals: true }));
    expect(find(await doctor(d), "web approvals")).toMatchObject({ level: "ok", detail: expect.stringContaining("on:") });
  });
});

describe("doctor helpers", () => {
  test("compareSemver and newestFixtureVersion", () => {
    expect(["2.1.10", "2.1.9", "10.0.0"].sort(compareSemver)).toEqual(["2.1.9", "2.1.10", "10.0.0"]);
    expect(newestFixtureVersion(REPO)).toBe("2.1.326");
  });

  test("countRecentTranscripts counts only top-level .jsonl files from the last 24 h", () => {
    const projects = tmp("sbproj-");
    const a = join(projects, "-work-repo-a");
    mkdirSync(join(a, "nested"), { recursive: true });
    writeFileSync(join(a, "s1.jsonl"), "");
    writeFileSync(join(a, "s2.jsonl"), "");
    writeFileSync(join(a, "old.jsonl"), "");
    writeFileSync(join(a, "notes.txt"), "");
    writeFileSync(join(a, "nested", "s3.jsonl"), "");
    const twoDaysAgo = new Date(Date.now() - 2 * 86400_000);
    utimesSync(join(a, "old.jsonl"), twoDaysAgo, twoDaysAgo);
    expect(countRecentTranscripts(projects, Date.now())).toBe(2);
    expect(countRecentTranscripts("/nonexistent", Date.now())).toBe(0);
  });

  test("renderChecks uses ✓ ! ✗", () => {
    const text = renderChecks([
      { level: "ok", label: "a", detail: "fine" },
      { level: "warn", label: "b", detail: "hmm" },
      { level: "fail", label: "c", detail: "bad" },
    ]);
    expect(text.split("\n").map((l) => l[0])).toEqual(["✓", "!", "✗"]);
  });
});
