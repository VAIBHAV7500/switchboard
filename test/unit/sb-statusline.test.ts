import { describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { buildStatusLine, compactStatus, formatStatusLine, runWrapped, wrappedCommand } from "../../plugin-marketplace/sb/scripts/sb-statusline";
import { FIXTURES, REPO, tmp } from "../helpers";

const SCRIPT = join(REPO, "plugin-marketplace", "sb", "scripts", "sb-statusline.ts");
const FIXTURE_TEXT = readFileSync(join(FIXTURES, "statusline.json"), "utf8");
const FIXTURE = JSON.parse(FIXTURE_TEXT) as Record<string, unknown>;

function runScript(input: string, env: Record<string, string>): { stdout: string; code: number; ms: number } {
  const started = performance.now();
  const r = Bun.spawnSync(["bun", SCRIPT], { stdin: new TextEncoder().encode(input), stdout: "pipe", stderr: "pipe", env: { ...process.env, ...env } as Record<string, string> });
  return { stdout: r.stdout.toString().trim(), code: r.exitCode ?? -1, ms: performance.now() - started };
}

describe("compactStatus", () => {
  test("keeps only the fields Switchboard uses from a real Claude Code payload", () => {
    expect(compactStatus(FIXTURE)).toEqual({
      session_id: "1511945f-0c87-4e79-b793-4f714bd7b253",
      cwd: "~/Documents/projects/switchboard/spike/sandbox/e",
      version: "2.1.326",
      model: { id: "claude-haiku-5-5", display_name: "Haiku 5.5" },
      effort: { level: "medium" },
      cost: { total_cost_usd: 0.0021628999999999997, total_duration_ms: 16045, total_api_duration_ms: 5906 },
      context_window: { total_input_tokens: 65055, total_output_tokens: 81, context_window_size: 1000000, used_percentage: 7 },
    });
  });

  test("garbage, nulls and wrong types are dropped, not thrown", () => {
    expect(compactStatus("nope")).toEqual({});
    expect(compactStatus(null)).toEqual({});
    expect(compactStatus({ session_id: "s", cost: { total_cost_usd: "1.0" }, context_window: { used_percentage: null } })).toEqual({ session_id: "s" });
    expect(compactStatus({ session_id: "s", context_window: { used_percentage: 140 } })).toEqual({ session_id: "s" });
  });

  test("keeps a bounded effort level and drops invalid values", () => {
    expect(compactStatus({ effort: { level: "high" } })).toEqual({ effort: { level: "high" } });
    expect(compactStatus({ effort: { level: 3 } })).toEqual({});
    expect(compactStatus({ effort: { level: "x".repeat(25) } })).toEqual({ effort: { level: "x".repeat(20) } });
  });

  test("rate limits are kept per window when present", () => {
    const c = compactStatus({ session_id: "s", rate_limits: { five_hour: { used_percentage: 41, resets_at: 1738425600 }, seven_day: { resets_at: 1 } } });
    expect(c.rate_limits).toEqual({ five_hour: { used_percentage: 41, resets_at: 1738425600 } });
  });
});

describe("formatStatusLine", () => {
  test("model · context · cost (· 5h quota), each part only when known", () => {
    expect(formatStatusLine(compactStatus(FIXTURE))).toBe("Haiku 5.5 · ctx 7% · $0.002");
    expect(formatStatusLine({ model: { id: "m" }, cost: { total_cost_usd: 0.42 }, rate_limits: { five_hour: { used_percentage: 41.4 } } })).toBe("m · $0.42 · 5h 41%");
    expect(formatStatusLine({})).toBe("sb");
  });
});

describe("buildStatusLine", () => {
  test("a newline-terminated spool record of kind status with the claude pid and tmux pane", () => {
    const line = buildStatusLine(FIXTURE, { ts: "2026-11-28T10:00:00.000Z", pid: 4242, env: { TMUX: "/tmp/tmux-1/default,99,0", TMUX_PANE: "%3" } });
    expect(line?.endsWith("\n")).toBe(true);
    const rec = JSON.parse(line ?? "{}") as Record<string, unknown>;
    expect(rec).toMatchObject({ v: 1, ts: "2026-11-28T10:00:00.000Z", pid: 4242, kind: "status", tmux: { socket: "/tmp/tmux-1/default", pane: "%3" } });
    expect(Buffer.byteLength(line ?? "")).toBeLessThan(1024);
  });

  test("nothing to write without a session id", () => {
    expect(buildStatusLine({ cost: { total_cost_usd: 1 } }, { ts: "T", pid: 1, env: {} })).toBeUndefined();
  });
});

describe("wrapping your own statusline", () => {
  test("the wrapped command comes from install.json; none when absent or malformed", () => {
    const home = tmp("sbwrap-");
    expect(wrappedCommand({ SWITCHBOARD_HOME: home })).toBeUndefined();
    writeFileSync(join(home, "install.json"), JSON.stringify({ wrappedStatusLine: { type: "command", command: "echo mine" } }));
    expect(wrappedCommand({ SWITCHBOARD_HOME: home })).toBe("echo mine");
    writeFileSync(join(home, "install.json"), "{oops");
    expect(wrappedCommand({ SWITCHBOARD_HOME: home })).toBeUndefined();
  });

  test("runs it with the same input; a hang falls back after the timeout; empty output falls back", () => {
    expect(runWrapped("read x; echo \"got:$x\"", "hello\n", process.env)).toBe("got:hello");
    const started = performance.now();
    expect(runWrapped("sleep 5", "", process.env, 200)).toBeUndefined();
    expect(performance.now() - started).toBeLessThan(2000);
    expect(runWrapped("true", "", process.env)).toBeUndefined();
  });
});

describe("the script, run as Claude Code runs it", () => {
  test("appends one sample to the spool and prints the status line, quickly", () => {
    const home = tmp("sbsl-");
    const r = runScript(FIXTURE_TEXT, { SWITCHBOARD_HOME: home });
    expect(r).toMatchObject({ code: 0, stdout: "Haiku 5.5 · ctx 7% · $0.002" });
    expect(r.ms).toBeLessThan(2000);
    const files = readdirSync(join(home, "spool"));
    const lines = readFileSync(join(home, "spool", files[0] ?? ""), "utf8").trim().split("\n");
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0] ?? "{}")).toMatchObject({ kind: "status", payload: { session_id: "1511945f-0c87-4e79-b793-4f714bd7b253" } });
  });

  test("empty input prints sb and writes nothing; an unwritable spool still prints; wrapped output wins", () => {
    const home = tmp("sbsl-");
    expect(runScript("", { SWITCHBOARD_HOME: home })).toMatchObject({ code: 0, stdout: "sb" });
    expect(() => readdirSync(join(home, "spool"))).toThrow();

    const locked = tmp("sbsl-ro-");
    mkdirSync(join(locked, "spool"));
    chmodSync(join(locked, "spool"), 0o500);
    expect(runScript(FIXTURE_TEXT, { SWITCHBOARD_HOME: locked })).toMatchObject({ code: 0, stdout: "Haiku 5.5 · ctx 7% · $0.002" });
    chmodSync(join(locked, "spool"), 0o700);

    const wrapped = tmp("sbsl-w-");
    writeFileSync(join(wrapped, "install.json"), JSON.stringify({ wrappedStatusLine: { type: "command", command: "echo my-own-statusline" } }));
    expect(runScript(FIXTURE_TEXT, { SWITCHBOARD_HOME: wrapped })).toMatchObject({ code: 0, stdout: "my-own-statusline" });
    expect(readdirSync(join(wrapped, "spool"))).toHaveLength(1);
  });
});
