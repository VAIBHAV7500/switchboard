import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { buildLine, homeOf, MAX_LINE_BYTES, spoolDir, spoolFile, tmuxInfo, truncateStrings } from "../../plugin-marketplace/sb/scripts/sb-hook";
import { fixture, REPO, tmp } from "../helpers";

const SCRIPT = join(REPO, "plugin-marketplace", "sb", "scripts", "sb-hook.ts");

function baseEnv(extra: Record<string, string> = {}): Record<string, string> {
  const env = Object.fromEntries(Object.entries(process.env).filter((e): e is [string, string] => e[1] !== undefined && !e[0].startsWith("TMUX")));
  return { ...env, ...extra };
}

async function runHook(input: string, env: Record<string, string>, args: string[] = []) {
  const proc = Bun.spawn(["bun", SCRIPT, ...args], { stdin: new Blob([input]), stdout: "pipe", stderr: "pipe", env });
  const [stdout, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
  return { stdout, code };
}

function spoolLines(home: string): Array<Record<string, any>> {
  const dir = join(home, "spool");
  if (!existsSync(dir)) return [];
  return readdirSync(dir).flatMap((f) => readFileSync(join(dir, f), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)));
}

describe("sb-hook subprocess", () => {
  test("marks non-Claude harnesses and keeps legacy Claude records unchanged", async () => {
    const home = tmp();
    for (const args of [[], ["--harness", "claude"], ["--harness", "codex"]]) await runHook('{"session_id":"s"}', baseEnv({ SWITCHBOARD_HOME: home }), args);
    expect(spoolLines(home).map((line) => line.harness)).toEqual([undefined, undefined, "codex"]);
  });
  test("valid payload: exit 0, silent stdout, one v1 line in today's UTC spool file", async () => {
    const home = tmp();
    const r = await runHook(JSON.stringify(fixture("SessionStart")), baseEnv({ SWITCHBOARD_HOME: home }));
    expect(r.code).toBe(0);
    expect(r.stdout).toBe("");
    const lines = spoolLines(home);
    expect(lines).toHaveLength(1);
    expect(lines[0]?.v).toBe(1);
    expect(typeof lines[0]?.pid).toBe("number");
    expect(lines[0]?.payload.hook_event_name).toBe("SessionStart");
    expect(readdirSync(join(home, "spool"))).toEqual([`${new Date().toISOString().slice(0, 10)}.jsonl`]);
  });

  test("records tmux socket and pane when running inside tmux", async () => {
    const home = tmp();
    await runHook('{"session_id":"s"}', baseEnv({ SWITCHBOARD_HOME: home, TMUX: "/tmp/tmux-1/default,123,0", TMUX_PANE: "%3" }));
    expect(spoolLines(home)[0]?.tmux).toEqual({ socket: "/tmp/tmux-1/default", pane: "%3" });
  });

  test("omits tmux outside tmux", async () => {
    const home = tmp();
    await runHook('{"session_id":"s"}', baseEnv({ SWITCHBOARD_HOME: home }));
    expect(spoolLines(home)[0]?.tmux).toBeUndefined();
  });

  test("invalid and empty stdin: exit 0, silent, recorded with parseError", async () => {
    const home = tmp();
    for (const input of ["not json", ""]) {
      const r = await runHook(input, baseEnv({ SWITCHBOARD_HOME: home }));
      expect(r.code).toBe(0);
      expect(r.stdout).toBe("");
    }
    const lines = spoolLines(home);
    expect(lines.map((l) => typeof l.parseError)).toEqual(["string", "string"]);
    expect(lines[1]?.parseError).toBe("empty");
  });

  test("unwritable SWITCHBOARD_HOME fails open: exit 0 and silent", async () => {
    const r = await runHook('{"session_id":"s"}', baseEnv({ SWITCHBOARD_HOME: "/dev/null/x" }));
    expect(r.code).toBe(0);
    expect(r.stdout).toBe("");
  });

  test("creates the spool dir 0700 and the file 0600", async () => {
    const home = tmp();
    await runHook('{"session_id":"s"}', baseEnv({ SWITCHBOARD_HOME: home }));
    const dir = join(home, "spool");
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    expect(statSync(join(dir, readdirSync(dir)[0] ?? "")).mode & 0o777).toBe(0o600);
  });

  test("10 concurrent hooks produce 10 parseable lines", async () => {
    const home = tmp();
    const payload = (i: number) => JSON.stringify({ session_id: "s", hook_event_name: "PostToolUse", i, pad: "x".repeat(1500) });
    await Promise.all(Array.from({ length: 10 }, (_, i) => runHook(payload(i), baseEnv({ SWITCHBOARD_HOME: home }))));
    expect(spoolLines(home)).toHaveLength(10);
  });
});

describe("homeOf: where every plugin script writes", () => {
  test("uses SWITCHBOARD_HOME or the default", () => {
    expect(homeOf({ SWITCHBOARD_HOME: "/new" }, "/u")).toBe("/new");
    expect(homeOf({}, "/u")).toBe("/u/.switchboard");
    expect(spoolDir({ SWITCHBOARD_HOME: "/new" })).toBe("/new/spool");
  });
});

describe("sb-hook pure helpers", () => {
  const ctx = { ts: "2026-11-27T10:00:00.000Z", pid: 7, env: {} };

  test("Codex app-server and unreadable parents never supply process or tmux identity", () => {
    const env = { TMUX: "/s,1,0", TMUX_PANE: "%1" };
    for (const readParentCommand of [() => "/path/codex app-server --listen unix://", () => "/path/codex --flag app-server --listen unix://", () => undefined, () => { throw new Error("ps failed"); }]) {
      const line = JSON.parse(buildLine({}, { ...ctx, env, harness: "codex", readParentCommand }));
      expect(line.pid).toBeUndefined();
      expect(line.tmux).toBeUndefined();
    }
    const line = JSON.parse(buildLine({}, { ...ctx, env, harness: "codex", readParentCommand: () => "/path/codex --no-daemon" }));
    expect(line.pid).toBe(7);
    expect(line.tmux).toEqual({ socket: "/s", pane: "%1" });
    expect(JSON.parse(buildLine({}, { ...ctx, env, harness: "claude", readParentCommand: () => undefined })).pid).toBe(7);
  });

  test("strings over 2000 chars are truncated with a marker", () => {
    const line = JSON.parse(buildLine({ session_id: "s", tool_input: { content: "c".repeat(10_000) } }, ctx));
    expect(line.payload.tool_input.content).toBe(`${"c".repeat(2000)}…[+8000 chars]`);
  });

  test("lines over 64 KB fall back to identifying fields only", () => {
    const big: Record<string, string> = { session_id: "keep-me", hook_event_name: "PostToolUse" };
    for (let i = 0; i < 300; i++) big[`f${i}`] = "y".repeat(1000);
    const line = buildLine(big, ctx);
    expect(Buffer.byteLength(line)).toBeLessThan(MAX_LINE_BYTES);
    const parsed = JSON.parse(line);
    expect(parsed.payload).toEqual({ truncated: true, session_id: "keep-me", hook_event_name: "PostToolUse" });
  });

  test("oversized records retain lifecycle identifiers and harness", () => {
    const fields = { tool_use_id: "tool", prompt_id: "prompt", turn_id: "turn", agent_id: "agent", agent_type: "type", transcript_path: "/path", model: "model" };
    const payload = { ...fields, values: Array.from({ length: 100 }, () => "x".repeat(1000)) };
    const record = JSON.parse(buildLine(payload, { ...ctx, harness: "codex" }));
    expect(record.harness).toBe("codex");
    expect(record.payload).toEqual({ truncated: true, ...fields });
  });

  test("truncateStrings walks nested arrays and objects", () => {
    expect(truncateStrings({ a: ["abcdef"], b: { c: "xyz" }, n: 1 }, 3)).toEqual({ a: ["abc…[+3 chars]"], b: { c: "xyz" }, n: 1 });
  });

  test("tmuxInfo needs both TMUX and TMUX_PANE", () => {
    expect(tmuxInfo({ TMUX: "/s,1,0" })).toBeUndefined();
    expect(tmuxInfo({ TMUX_PANE: "%1" })).toBeUndefined();
    expect(tmuxInfo({ TMUX: "/s,1,0", TMUX_PANE: "%1" })).toEqual({ socket: "/s", pane: "%1" });
  });

  test("spool files are named by UTC date", () => {
    expect(spoolFile("/d", new Date("2026-11-27T23:30:00-05:00"))).toBe("/d/2026-11-28.jsonl");
  });
});
