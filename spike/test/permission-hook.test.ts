import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decisionOutput, parseMode, readDecision } from "../plugin/scripts/permission-hook";

const SCRIPT = join(import.meta.dir, "..", "plugin", "scripts", "permission-hook.ts");
const tmp = () => mkdtempSync(join(tmpdir(), "sbs-"));

async function runHook(input: string, mode: string, outDir: string) {
  const proc = Bun.spawn(["bun", SCRIPT], {
    stdin: new Blob([input]),
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, SBSPIKE_PERM_MODE: mode, SBSPIKE_OUT: outDir },
  });
  const start = Date.now();
  const [stdout, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
  return { stdout, code, elapsed: Date.now() - start };
}

describe("decisionOutput", () => {
  test("allow matches the documented PermissionRequest shape exactly", () => {
    expect(decisionOutput("allow")).toEqual({
      hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "allow" } },
    });
  });

  test("deny carries the given message", () => {
    expect(decisionOutput("deny", "m").hookSpecificOutput.decision).toEqual({ behavior: "deny", message: "m" });
  });

  test("deny without a message uses a default", () => {
    expect(decisionOutput("deny").hookSpecificOutput.decision.message).toBeString();
  });
});

describe("parseMode", () => {
  test("recognises every valid mode", () => {
    expect(parseMode("allow")).toEqual({ kind: "allow" });
    expect(parseMode("deny")).toEqual({ kind: "deny" });
    expect(parseMode("wait:2")).toEqual({ kind: "wait", seconds: 2 });
    expect(parseMode("poll:5")).toEqual({ kind: "poll", seconds: 5 });
    expect(parseMode("poll:0.5")).toEqual({ kind: "poll", seconds: 0.5 });
  });

  test("falls back to none for invalid, negative, zero or missing input", () => {
    for (const raw of ["none", "foo", "wait:-1", "wait:0", "poll:", "", undefined]) {
      expect(parseMode(raw)).toEqual({ kind: "none" });
    }
  });
});

describe("readDecision", () => {
  test("consumes a valid file and ignores invalid behaviours", () => {
    const dir = tmp();
    const good = join(dir, "good.json");
    const bad = join(dir, "bad.json");
    writeFileSync(good, '{"behavior":"deny","message":"no"}');
    writeFileSync(bad, '{"behavior":"maybe"}');
    expect(readDecision(good)).toEqual({ behavior: "deny", message: "no" });
    expect(existsSync(good)).toBe(false);
    expect(readDecision(bad)).toBeUndefined();
    expect(readDecision(join(dir, "missing.json"))).toBeUndefined();
  });
});

describe("permission-hook subprocess", () => {
  test("allow prints exactly one allow decision and exits 0", async () => {
    const r = await runHook('{"session_id":"s"}', "allow", tmp());
    expect(r.code).toBe(0);
    expect(r.stdout.trim().split("\n")).toHaveLength(1);
    expect(JSON.parse(r.stdout)).toEqual(decisionOutput("allow"));
  });

  test("none prints nothing", async () => {
    const r = await runHook('{"session_id":"s"}', "none", tmp());
    expect(r.code).toBe(0);
    expect(r.stdout).toBe("");
  });

  test("wait:1 waits about a second and prints nothing", async () => {
    const r = await runHook('{"session_id":"s"}', "wait:1", tmp());
    expect(r.elapsed).toBeGreaterThanOrEqual(1000);
    expect(r.stdout).toBe("");
  });

  test("poll returns the decision written by an external party", async () => {
    const dir = tmp();
    const decisions = join(dir, "decisions");
    mkdirSync(decisions, { recursive: true });
    setTimeout(() => writeFileSync(join(decisions, "s42.json"), '{"behavior":"allow"}'), 300);
    const r = await runHook('{"session_id":"s42"}', "poll:3", dir);
    expect(JSON.parse(r.stdout)).toEqual(decisionOutput("allow"));
    expect(r.elapsed).toBeLessThan(3000);
    expect(existsSync(join(decisions, "s42.json"))).toBe(false);
  });

  test("poll times out silently when no decision arrives", async () => {
    const r = await runHook('{"session_id":"s"}', "poll:1", tmp());
    expect(r.code).toBe(0);
    expect(r.stdout).toBe("");
    expect(r.elapsed).toBeGreaterThanOrEqual(1000);
  });

  test("poll without a session_id returns immediately with no decision", async () => {
    const r = await runHook("{}", "poll:5", tmp());
    expect(r.stdout).toBe("");
    expect(r.elapsed).toBeLessThan(2500);
  });
});
