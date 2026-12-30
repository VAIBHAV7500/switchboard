import { describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { replayVerify } from "../../src/cli/verify-replay";
import { tmp } from "../helpers";

function setup() {
  const home = tmp();
  mkdirSync(join(home, "harnesses"));
  writeFileSync(join(home, "harnesses", "acme.json"), JSON.stringify({ protocol: 1, id: "acme", label: "Acme" }));
  const file = join(home, "fixture.jsonl");
  const events: Array<[string, Record<string, unknown>]> = [
    ["SessionStart", { cwd: "/tmp" }],
    ["UserPromptSubmit", { prompt: "run `echo token`", prompt_id: "p1" }],
    ["PreToolUse", { tool_name: "Bash", tool_use_id: "t1", tool_input: { command: "echo token" } }],
    ["PostToolUse", { tool_name: "Bash", tool_use_id: "t1", tool_response: "token" }],
    ["Stop", { last_assistant_message: "token-DONE" }],
    ["SessionEnd", {}],
  ];
  const fixture = events.map(([event, extra], i) => JSON.stringify({ v: 1, harness: "acme", ts: `2026-01-01T00:00:0${i}.000Z`, payload: { session_id: "s1", hook_event_name: event, ...extra } })).join("\n") + "\n";
  writeFileSync(file, fixture);
  return { home, file, fixture };
}

describe("replayVerify", () => {
  test("replays a complete fixture without modifying the original files", async () => {
    const { home, file, fixture } = setup();
    const output: string[] = [];
    expect(await replayVerify("acme", home, file, line => output.push(line))).toBe(0);
    expect(output.filter(line => line.startsWith("✓"))).toHaveLength(5);
    expect(output.some(line => line.includes("Fixture check"))).toBe(true);
    expect(output.some(line => line.includes("launch, resume, or PID"))).toBe(true);
    expect(output.join("\n").toLowerCase()).not.toContain("onboarded");
    expect(readFileSync(file, "utf8")).toBe(fixture);
  });
  test("checks the verification turn when an unrelated turn follows it", async () => {
    const { home, file, fixture } = setup();
    const lines = fixture.trimEnd().split("\n");
    const extra = (event: string, second: number, payload: Record<string, unknown>) => JSON.stringify({ v: 1, harness: "acme", ts: `2026-01-01T00:00:0${second}.000Z`, payload: { session_id: "s1", hook_event_name: event, ...payload } });
    lines.splice(5, 0,
      extra("UserPromptSubmit", 5, { prompt: "unrelated", prompt_id: "p2" }),
      extra("Stop", 6, { last_assistant_message: "other" }));
    const end = JSON.parse(lines[7]!);
    end.ts = "2026-01-01T00:00:07.000Z";
    lines[7] = JSON.stringify(end);
    writeFileSync(file, lines.join("\n") + "\n");
    expect(await replayVerify("acme", home, file, () => {})).toBe(0);
  });
  test("fails when Stop is missing even if the session ends", async () => {
    const { home, file, fixture } = setup();
    const lines = fixture.trimEnd().split("\n");
    lines.splice(4, 1);
    writeFileSync(file, lines.join("\n") + "\n");
    const output: string[] = [];
    expect(await replayVerify("acme", home, file, line => output.push(line))).toBe(1);
    expect(output.some(line => line.startsWith("✗") && line.includes("Reply"))).toBe(true);
    expect(output.some(line => line.startsWith("✓") && line.includes("Session ended"))).toBe(true);
  });
  test("reports an incomplete lifecycle and invalid fixtures", async () => {
    const { home, file, fixture } = setup();
    writeFileSync(file, fixture.split("\n").slice(0, 5).join("\n") + "\n");
    const output: string[] = [];
    expect(await replayVerify("acme", home, file, line => output.push(line))).toBe(1);
    expect(output.some(line => line.includes("Session ended"))).toBe(true);
    writeFileSync(file, "not json\n");
    expect(await replayVerify("acme", home, file, () => {})).toBe(1);
  });
});
