import { describe, expect, test } from "bun:test";
import { verifyChecks } from "../../src/cli/verify-checks";
import type { SessionState } from "../../src/core/types";
import type { TimelineEvent } from "../../src/server/timeline";

const startedAt = "2026-01-01T00:00:00.000Z";
const session = { harness: "demo", startedAt, status: "ended" } as unknown as SessionState;
const event = (id: number, name: string, payload: Record<string, unknown> = {}): TimelineEvent => ({ id, event: name, ts: startedAt, payload });
const events = [
  event(1, "SessionStart"),
  event(2, "UserPromptSubmit", { prompt: "Print abc", prompt_id: "p" }),
  event(3, "PreToolUse", { prompt_id: "p", tool_name: "Bash", tool_use_id: "t" }),
  event(4, "PostToolUse", { prompt_id: "p", tool_name: "Bash", tool_use_id: "t", tool_output: "abc\n" }),
  event(5, "Stop", { prompt_id: "p", last_assistant_message: "abc-DONE" }),
  event(6, "SessionEnd"),
];
const input = { session, events, harness: "demo", startedAt, nonce: "abc", waitingObserved: true };
const result = (overrides: Partial<typeof input>) => Object.fromEntries(verifyChecks({ ...input, ...overrides }).map(({ id, ok }) => [id, ok]));

describe("verification lifecycle checks", () => {
  test("accepts a correlated complete lifecycle", () => {
    expect(Object.values(result({}))).toEqual([true, true, true, true, true]);
  });
  test("requires the selected harness and matching start event", () => {
    expect(result({ harness: "other" }).session).toBe(false);
    expect(result({ startedAt: "different" }).session).toBe(false);
  });
  test("requires same prompt and tool IDs and nonce in output", () => {
    for (const payload of [
      { ...events[3]!.payload, prompt_id: "other" },
      { ...events[3]!.payload, tool_use_id: "other" },
      { ...events[3]!.payload, tool_output: "no marker" },
    ]) expect(result({ events: events.map((e, i) => i === 3 ? { ...e, payload } : e) }).tool).toBe(false);
  });
  test("requires exact reply and observed waiting status", () => {
    expect(result({ waitingObserved: false }).reply).toBe(false);
    expect(result({ events: events.map((e, i) => i === 4 ? { ...e, payload: { ...e.payload, last_assistant_message: "abc-DONE extra" } } : e) }).reply).toBe(false);
  });
  test("does not combine a tool and reply from different nonce prompts", () => {
    const split = [...events.slice(0, 4), event(5, "UserPromptSubmit", { prompt: "Print abc again", prompt_id: "other" }),
      event(6, "Stop", { prompt_id: "other", last_assistant_message: "abc-DONE" }), events[5]!];
    expect(result({ events: split }).tool).toBe(true);
    expect(result({ events: split }).reply).toBe(false);
  });
  test("requires both ended status and SessionEnd", () => {
    expect(result({ events: events.slice(0, -1) }).ended).toBe(false);
    expect(result({ session: { ...session, status: "working" } }).ended).toBe(false);
  });
});
