import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildSettings, CAPTURE_EVENTS, writeSettings, type HookEntry, type SpikeSettings } from "../gen-settings";

const o = { scriptsDir: "/tmp/with @at/and space", sinkPort: 4321, deadPort: 1 };

const allHooks = (s: SpikeSettings): HookEntry[] => Object.values(s.hooks).flatMap((groups) => groups.flatMap((g) => g.hooks));
const httpHooks = (s: SpikeSettings) => allHooks(s).filter((h) => h.type === "http");

describe("buildSettings", () => {
  test("cmd: every capture event has a command hook, plus permission hook and statusLine", () => {
    const s = buildSettings("cmd", o);
    for (const event of CAPTURE_EVENTS) {
      const hook = s.hooks[event]?.[0]?.hooks[0];
      expect(hook?.type).toBe("command");
      expect(hook?.command).toContain("capture-hook.ts");
    }
    expect(s.hooks.PermissionRequest?.[0]?.hooks[0]?.command).toContain("permission-hook.ts");
    expect(s.statusLine?.command).toContain("statusline.ts");
  });

  test("http: SessionStart stays command-only; http hooks forward TMUX_PANE via allowedEnvVars", () => {
    const s = buildSettings("http", o);
    expect(s.hooks.SessionStart?.flatMap((g) => g.hooks).every((h) => h.type === "command")).toBe(true);
    const http = httpHooks(s);
    expect(http.length).toBeGreaterThan(0);
    for (const h of http) {
      expect(h.allowedEnvVars).toContain("TMUX_PANE");
      expect(h.headers?.["X-Tmux-Pane"]).toBe("$TMUX_PANE");
      expect(h.url).toStartWith("http://127.0.0.1:4321/hook/");
    }
  });

  test("http-slow delays only UserPromptSubmit", () => {
    const urls = httpHooks(buildSettings("http-slow", o)).map((h) => h.url ?? "");
    expect(urls.filter((u) => u.includes("/delay/3000/"))).toEqual(["http://127.0.0.1:4321/delay/3000/UserPromptSubmit"]);
  });

  test("perm-timeout sets a 5 s PermissionRequest timeout", () => {
    expect(buildSettings("perm-timeout", o).hooks.PermissionRequest?.[0]?.hooks[0]?.timeout).toBe(5);
  });

  test("http-dead points every http hook at the dead port", () => {
    for (const h of httpHooks(buildSettings("http-dead", o))) expect(h.url).toStartWith("http://127.0.0.1:1/");
  });

  test("script paths are single-quoted absolute paths (home dirs contain @ and spaces)", () => {
    const command = buildSettings("cmd", o).hooks.Stop?.[0]?.hooks[0]?.command;
    expect(command).toBe("bun '/tmp/with @at/and space/capture-hook.ts'");
  });

  test("async-sleep adds an async sleeping PreToolUse hook; sync-sleep does not mark it async", () => {
    const asyncHook = buildSettings("async-sleep", o).hooks.PreToolUse?.[0]?.hooks.find((h) => h.command?.includes("--sleep="));
    const syncHook = buildSettings("sync-sleep", o).hooks.PreToolUse?.[0]?.hooks.find((h) => h.command?.includes("--sleep="));
    expect(asyncHook?.async).toBe(true);
    expect(syncHook).toBeDefined();
    expect(syncHook?.async).toBeUndefined();
  });

  test("http variants without the required port throw", () => {
    expect(() => buildSettings("http", { scriptsDir: "/x" })).toThrow();
    expect(() => buildSettings("http-dead", { scriptsDir: "/x" })).toThrow();
  });
});

describe("writeSettings", () => {
  test("writes parseable JSON identical to buildSettings", () => {
    const dir = mkdtempSync(join(tmpdir(), "sbs-"));
    const path = writeSettings("cmd", o, dir);
    expect(path).toBe(join(dir, "settings.cmd.json"));
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual(buildSettings("cmd", o));
  });
});
