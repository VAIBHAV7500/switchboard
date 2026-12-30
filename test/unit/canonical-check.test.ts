import { describe, expect, test } from "bun:test";
import { canonicalNormalize, checkCanonical } from "../../src/harness/manifest/canonical";

const examples: Record<string, Record<string, unknown>> = {
  SessionStart: { cwd: "/work", source: "startup" },
  UserPromptSubmit: { prompt: "hello" },
  PreToolUse: { tool_name: "Bash", tool_use_id: "t1", tool_input: { command: "ls" } },
  PostToolUse: { tool_name: "Bash", tool_use_id: "t1", tool_response: { stdout: "ok" } },
  PostToolUseFailure: { tool_name: "Bash", tool_use_id: "t1", error: "failed" },
  PermissionRequest: { tool_name: "Bash" },
  PermissionDenied: { tool_use_id: "t1" },
  Stop: { last_assistant_message: "done" },
  StopFailure: { error: "failed" },
  SessionEnd: { reason: "exit" },
  Notification: { notification_type: "idle_prompt" },
  CwdChanged: { cwd: "/work/subdir" },
  PreCompact: {},
  PostCompact: {},
};

describe("canonical v1 validation", () => {
  for (const [event, fields] of Object.entries(examples)) {
    test(`${event} is accepted and normalized`, () => {
      const payload = { session_id: "session-1", hook_event_name: event, ...fields };
      expect(checkCanonical(payload)).toEqual([]);
      expect(canonicalNormalize("acme")({ v: 1, ts: "2026-01-01T00:00:00Z", payload })[0]?.payload)
        .toEqual({ ...payload, session_id: "acme:session-1" });
    });
  }

  test("reports each event's required fields", () => {
    for (const [event, fields] of Object.entries({
      SessionStart: ["cwd"], UserPromptSubmit: ["prompt"], PreToolUse: ["tool_name", "tool_use_id"],
      PostToolUse: ["tool_name", "tool_use_id"], PostToolUseFailure: ["tool_name", "tool_use_id"],
      PermissionRequest: ["tool_name"], Stop: ["last_assistant_message"], StopFailure: ["error"], CwdChanged: ["cwd"],
    })) {
      const errors = checkCanonical({ session_id: "s", hook_event_name: event });
      for (const field of fields) expect(errors.some(error => error.includes(field))).toBe(true);
    }
  });

  test("rejects invalid envelope fields and malformed optional fields", () => {
    expect(checkCanonical(null)).not.toEqual([]);
    expect(checkCanonical({ session_id: "bad id", hook_event_name: "Other" })).toHaveLength(2);
    const errors = checkCanonical({ session_id: "s", hook_event_name: "SessionStart", cwd: "relative", source: "other", tool_input: [], prompt_id: 42 });
    for (const field of ["cwd", "source", "tool_input", "prompt_id"]) expect(errors.some(error => error.includes(field))).toBe(true);
  });
});
