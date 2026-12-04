import { describe, expect, test } from "bun:test";
import { closeSync, existsSync, symlinkSync, openSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { applyEvent } from "../../src/core/state";
import { loadOrCreateConfig } from "../../src/core/config";
import { envVar } from "../../src/core/env";
import { homeOf } from "../../plugin-marketplace/sb/scripts/sb-hook";
import { realProbe } from "../../src/server/liveness";
import { rotateLog } from "../../src/server/housekeeping";
import { at, session, tmp } from "../helpers";

const event = (name: string, extra: Record<string, unknown> = {}, n = 2) => ({ v: 1 as const, ts: at(n), payload: { session_id: "s", hook_event_name: name, ...extra } });

describe("session state and runtime safety", () => {
  test("unrelated tool events cannot settle an approval", () => {
    const pending = applyEvent(undefined, event("PermissionRequest", { tool_name: "Bash", tool_input: { command: "rm -rf build" }, tool_use_id: "one" }, 1))!;
    for (const name of ["PreToolUse", "PostToolUse", "PostToolUseFailure", "PermissionDenied"]) {
      const next = applyEvent(pending, event(name, { tool_name: "Read", agent_id: "agent", tool_use_id: "other" }))!;
      expect(next.status).toBe("needs_approval");
      expect(next.pendingPermission).toEqual(pending.pendingPermission);
    }
    for (const name of ["PostToolUse", "PostToolUseFailure", "PermissionDenied"]) {
      expect(applyEvent(pending, event(name, { tool_name: "Bash", tool_use_id: "other" }))?.status).toBe("needs_approval");
      expect(applyEvent(pending, event(name, { tool_name: "Bash", tool_use_id: "one" }))?.status).toBe("working");
    }
    expect(applyEvent(pending, event("Stop"))?.pendingPermission).toBeUndefined();
    expect(applyEvent(pending, event("UserPromptSubmit"))?.pendingPermission).toBeUndefined();
    expect(applyEvent(pending, event("SessionEnd"))?.pendingPermission).toBeUndefined();
    expect(applyEvent(pending, event("PreToolUse", { tool_name: "Read" }))?.status).toBe("working");
  });
  test("subagent completion matches by id or name and agent; background stays background", () => {
    const pending = applyEvent(undefined, event("PermissionRequest", { tool_name: "Read", agent_id: "a" }, 1))!;
    expect(applyEvent(pending, event("PostToolUse", { tool_name: "Read", agent_id: "b" }))?.status).toBe("needs_approval");
    expect(applyEvent(pending, event("PostToolUse", { tool_name: "Read", agent_id: "a" }))?.status).toBe("working");
    const bg = session({ sessionId: "s", status: "background", subagents: [{ id: "a", status: "running", startedAt: at(1) }] });
    for (const name of ["PreToolUse", "PostToolUse", "PostToolUseFailure", "PermissionDenied"]) expect(applyEvent(bg, event(name, { tool_name: "Read", agent_id: "a" }))?.status).toBe("background");
  });
  test("real probe ignores local timezone and locale", () => {
    const old = process.env.TZ;
    const locale = process.env.LC_ALL;
    process.env.LC_ALL = "de_DE";
    process.env.TZ = "UTC"; const utc = realProbe.startTime(process.pid);
    process.env.TZ = "Asia/Kolkata"; const india = realProbe.startTime(process.pid);
    if (old === undefined) delete process.env.TZ; else process.env.TZ = old;
    if (locale === undefined) delete process.env.LC_ALL; else process.env.LC_ALL = locale;
    expect(utc).toMatch(/^\d+$/); expect(india).toBe(utc);
  });
  test("invalid config is retained on reload and backed up on recovery", () => {
    const path = join(tmp(), "config.json");
    loadOrCreateConfig(path, {});
    for (const bad of ['{"port": 1,}', '[]']) {
      writeFileSync(path, bad);
      expect(() => loadOrCreateConfig(path, {}, false)).toThrow();
      expect(readFileSync(path, "utf8")).toBe(bad);
      loadOrCreateConfig(path, {});
      expect(readFileSync(`${path}.bad`, "utf8")).toBe(bad);
      expect(statSync(`${path}.bad`).mode & 0o777).toBe(0o600);
      expect(statSync(path).mode & 0o777).toBe(0o600);
    }
  });
  test("rotation preserves a live append descriptor", () => {
    const path = join(tmp(), "server.log");
    const fd = openSync(path, "a");
    writeFileSync(fd, "before");
    expect(rotateLog(path, 2)).toBe(true);
    writeFileSync(fd, "after"); closeSync(fd);
    expect(readFileSync(`${path}.1`, "utf8")).toBe("before");
    expect(readFileSync(path, "utf8")).toBe("after");
  });
  test("empty home overrides fall back", () => {
    expect(envVar({ SWITCHBOARD_HOME: "" }, "HOME")).toBeUndefined();
    expect(homeOf({ SWITCHBOARD_HOME: "" }, "/tmp/user")).toBe("/tmp/user/.switchboard");
  });
});

test("CLI shebang ignores project preload and env through direct and linked paths", () => {
  const dir = tmp("sb-shebang-");
  const marker = join(dir, "preloaded");
  const home = join(dir, "injected-home");
  writeFileSync(join(dir, "bunfig.toml"), 'preload = ["./preload.ts"]\n');
  writeFileSync(join(dir, "preload.ts"), `await Bun.write(${JSON.stringify(marker)}, "loaded");\n`);
  writeFileSync(join(dir, ".env"), `SWITCHBOARD_HOME=${home}\n`);
  const executable = join(import.meta.dir, "../../src/cli/sb.ts");
  const link = join(dir, "sb");
  symlinkSync(executable, link);
  const userHome = join(dir, "user-home");
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: userHome };
  delete env.SWITCHBOARD_HOME;
  for (const path of [executable, link]) {
    const result = Bun.spawnSync([path, "approvals", "on"], { cwd: dir, env });
    expect(result.exitCode).toBe(0);
    expect(existsSync(marker)).toBe(false);
    expect(existsSync(home)).toBe(false);
    expect(JSON.parse(readFileSync(join(userHome, ".switchboard", "config.json"), "utf8")).webApprovals).toBe(true);
  }
  const control = Bun.spawnSync([process.execPath, "--config=/dev/null", executable, "approvals", "on"], { cwd: dir, env });
  expect(control.exitCode).toBe(0);
  expect(existsSync(join(home, "config.json"))).toBe(true);
});
