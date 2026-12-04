import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sleepMs } from "../plugin/scripts/capture-hook";
import type { CapturedEvent } from "../types";

const SCRIPT = join(import.meta.dir, "..", "plugin", "scripts", "capture-hook.ts");

async function runHook(input: string, env: Record<string, string> = {}, args: string[] = []) {
  const proc = Bun.spawn(["bun", SCRIPT, ...args], {
    stdin: new Blob([input]),
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, ...env },
  });
  const [stdout, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
  return { stdout, code };
}

function readRecords(dir: string): CapturedEvent[] {
  const path = join(dir, "events.jsonl");
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l) as CapturedEvent);
}

const tmp = () => mkdtempSync(join(tmpdir(), "sbs-"));

describe("capture-hook", () => {
  test("valid payload: exit 0, silent stdout, one record with event and env", async () => {
    const dir = tmp();
    const r = await runHook('{"hook_event_name":"Stop","session_id":"s1"}', { SBSPIKE_OUT: dir, SBSPIKE_SCENARIO: "t" });
    expect(r.code).toBe(0);
    expect(r.stdout).toBe("");
    const recs = readRecords(dir);
    expect(recs).toHaveLength(1);
    expect(recs[0]?.event).toBe("Stop");
    expect(recs[0]?.source).toBe("command");
    expect(recs[0]?.env.SBSPIKE_SCENARIO).toBe("t");
    expect(recs[0]?.ancestry.length).toBeGreaterThan(0);
  });

  test("invalid JSON: exit 0, silent, record carries parseError", async () => {
    const dir = tmp();
    const r = await runHook("not json", { SBSPIKE_OUT: dir });
    expect(r.code).toBe(0);
    expect(r.stdout).toBe("");
    expect(readRecords(dir)[0]?.parseError).toBeString();
  });

  test("empty stdin: exit 0, silent", async () => {
    const dir = tmp();
    const r = await runHook("", { SBSPIKE_OUT: dir });
    expect(r.code).toBe(0);
    expect(r.stdout).toBe("");
    expect(readRecords(dir)[0]?.parseError).toBe("empty");
  });

  test("unwritable output dir fails open: exit 0, silent", async () => {
    const r = await runHook('{"hook_event_name":"Stop"}', { SBSPIKE_OUT: "/dev/null/x" });
    expect(r.code).toBe(0);
    expect(r.stdout).toBe("");
  });

  test("--sleep delays the hook by at least the given ms", async () => {
    const dir = tmp();
    const start = Date.now();
    await runHook('{"hook_event_name":"PreToolUse"}', { SBSPIKE_OUT: dir }, ["--sleep=200"]);
    expect(Date.now() - start).toBeGreaterThanOrEqual(200);
  });

  test("--no-ancestry records an empty ancestry", async () => {
    const dir = tmp();
    await runHook('{"hook_event_name":"Stop"}', { SBSPIKE_OUT: dir }, ["--no-ancestry"]);
    expect(readRecords(dir)[0]?.ancestry).toEqual([]);
  });

  test("10 concurrent writers produce 10 parseable lines", async () => {
    const dir = tmp();
    const runs = Array.from({ length: 10 }, (_, i) =>
      runHook(JSON.stringify({ hook_event_name: "PostToolUse", i, pad: "x".repeat(6000) }), { SBSPIKE_OUT: dir }),
    );
    await Promise.all(runs);
    expect(readRecords(dir)).toHaveLength(10);
  });
});

describe("sleepMs", () => {
  test("parses valid values and ignores invalid ones", () => {
    expect(sleepMs(["--sleep=150"])).toBe(150);
    expect(sleepMs(["--sleep=-5"])).toBe(0);
    expect(sleepMs(["--sleep=abc"])).toBe(0);
    expect(sleepMs([])).toBe(0);
  });
});
