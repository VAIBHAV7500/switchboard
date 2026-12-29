import lifecycle from "../../fixtures/opencode/2.5.1/lifecycle.json";
import { describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { normalizeOpenCode } from "../../src/harness/opencode/normalize";
import { doctorOpenCode, installOpenCode, uninstallOpenCode } from "../../src/harness/opencode/install";
import { opencodeAdapter } from "../../src/harness/opencode";
import { applyEvent } from "../../src/core/state";
import type { SpoolRecord } from "../../src/core/types";

const record = (type: string, data: object): SpoolRecord => ({ v: 1, ts: "2026-01-01T00:00:00Z", harness: "opencode", payload: { type, data } });

describe("OpenCode adapter", () => {
  test("normalizes v2 lifecycle and paired tool events", () => {
    expect(normalizeOpenCode(record("session.created", { sessionID: "ses_1", location: { directory: "/work" } }))[0]?.payload).toMatchObject({ session_id: "ses_1", hook_event_name: "SessionStart", cwd: "/work" });
    expect(normalizeOpenCode(record("session.prompt", { sessionID: "ses_1", messageID: "msg_1", prompt: { text: "hello" } }))[0]?.payload).toMatchObject({ hook_event_name: "UserPromptSubmit", prompt_id: "msg_1", prompt: "hello" });
    for (const [type, name] of [["tool.execute.before", "PreToolUse"], ["tool.execute.after", "PostToolUse"]]) {
      expect(normalizeOpenCode(record(type!, { sessionID: "ses_1", id: "call_1", tool: "edit", input: { filePath: "a.ts" } }))[0]?.payload).toMatchObject({ hook_event_name: name, tool_name: "Edit", tool_use_id: "call_1", tool_input: { file_path: "a.ts" } });
    }
    expect(normalizeOpenCode(record("session.idle", { sessionID: "ses_1" }))[0]?.payload).toMatchObject({ hook_event_name: "Stop" });
    expect(normalizeOpenCode(record("session.idle", { sessionID: "ses_1", last_assistant_message: "Done" }))[0]?.payload).toMatchObject({ hook_event_name: "Stop", last_assistant_message: "Done" });
    expect(normalizeOpenCode(record("session.archived", { sessionID: "ses_1" }))[0]?.payload).toMatchObject({ hook_event_name: "SessionEnd" });
    expect(normalizeOpenCode(record("tool.execute.before", { sessionID: "ses_1", tool: "bash" }))).toEqual([]);
  });
  test("normalized events drive session state", () => {
    const events: SpoolRecord[] = lifecycle.map((payload, i) => ({
      v: 1, harness: "opencode", ts: new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString(), payload,
    }));
    let state: ReturnType<typeof applyEvent>;
    const statuses: string[] = [];
    for (const event of events) for (const canonical of normalizeOpenCode(event)) {
      state = applyEvent(state, canonical);
      statuses.push(state!.status);
    }
    expect(statuses).toEqual(["idle", "working", "working", "needs_approval", "working", "waiting_for_input", "ended"]);
    const before = normalizeOpenCode(events[2]!)[0]!.payload as Record<string, unknown>;
    const after = normalizeOpenCode(events[4]!)[0]!.payload as Record<string, unknown>;
    expect(before.tool_use_id).toBe("call_1");
    expect(after.tool_use_id).toBe(before.tool_use_id);
  });
  test("preserves native identifiers and extracts tool output and errors", () => {
    const base = { sessionID: "ses_1", messageID: "msg_assistant", turn_id: "msg_user", id: "call_1", tool: "bash", input: {} };
    expect(normalizeOpenCode(record("tool.execute.after", { ...base, status: "completed", result: { content: [{ type: "text", text: "done" }] } }))[0]?.payload).toMatchObject({ prompt_id: "msg_user", tool_response: "done" });
    expect(normalizeOpenCode(record("tool.execute.after", { ...base, status: "error", error: { message: "failed" } }))[0]?.payload).toMatchObject({ hook_event_name: "PostToolUseFailure", error: "failed", tool_response: "failed" });
    expect(normalizeOpenCode(record("session.execution.failed", { sessionID: "ses_1", error: { type: "api", message: "unavailable" } }))[0]?.payload).toMatchObject({ hook_event_name: "StopFailure", error: "unavailable" });
    expect(normalizeOpenCode(record("permission.asked", { sessionID: "ses_1", id: "per_1", action: "bash" }))[0]?.payload).toMatchObject({ request_id: "per_1" });
    expect(opencodeAdapter.launch.sessionIdRe.test("ses_abc-123")).toBe(true);
    expect(opencodeAdapter.launch.sessionIdRe.test("invalid")).toBe(false);
  });
  test("recognizes permission dialog headers without matching ordinary text", () => {
    const dialog = opencodeAdapter.terminal.dialogRe;
    expect(dialog.test("  △ Permission required  \n  Allow once  Reject")).toBe(true);
    expect(dialog.test("  Reject permission  \n  Rejection reason")).toBe(true);
    expect(dialog.test("Permission was denied. Please reject this change.")).toBe(false);
    expect(dialog.test("Use allow once when prompted.")).toBe(false);
  });
  test("normalizes only rejected permission replies by request ID", () => {
    const payload = normalizeOpenCode(record("permission.replied", { sessionID: "ses_1", requestID: "per_1", reply: "reject" }))[0]?.payload;
    expect(payload).toEqual({ session_id: "ses_1", hook_event_name: "PermissionDenied", request_id: "per_1" });
    for (const reply of ["once", "always"]) expect(normalizeOpenCode(record("permission.replied", { sessionID: "ses_1", requestID: "per_1", reply }))).toEqual([]);
    expect(normalizeOpenCode(record("permission.replied", { sessionID: "ses_1", requestID: "per_1", reply: "unknown" }))).toEqual([]);
  });
  test("doctor reports version, service registration, and script launcher", () => {
    const home = mkdtempSync(join(tmpdir(), "sb-opencode-doctor-"));
    try {
      const binary = join(home, "opencode");
      writeFileSync(binary, "#!/usr/bin/env node\n");
      chmodSync(binary, 0o755);
      const state = join(home, "state");
      mkdirSync(join(state, "opencode"), { recursive: true });
      writeFileSync(join(state, "opencode", "service.json"), "{}");
      const env = { HOME: home, PATH: home, XDG_STATE_HOME: state };
      const doctorDeps = { env, repoRoot: process.cwd(), now: 0, fetchHealth: async () => false, run: () => ({ stdout: "2.7.0", stderr: "", code: 0 }) };
      const checks = doctorOpenCode({ env, repoRoot: process.cwd(), doctorDeps });
      expect(checks.find((c) => c.label === "opencode")?.level).toBe("warn");
      expect(checks.find((c) => c.label === "opencode service")?.detail).toContain("Service registration found");
      expect(checks.find((c) => c.label === "opencode launcher")?.detail).toContain("Script/npm launcher");
      doctorDeps.run = () => ({ stdout: "2.6.1", stderr: "", code: 0 });
      expect(doctorOpenCode({ env, repoRoot: process.cwd(), doctorDeps })[0]?.level).toBe("ok");
    } finally { rmSync(home, { recursive: true, force: true }); }
  });
  test("install and uninstall restore the original config bytes", () => {
    const home = mkdtempSync(join(tmpdir(), "sb-opencode-"));
    try {
      const config = join(home, "custom-config");
      const plugin = join(config, "plugins", "switchboard");
      mkdirSync(plugin, { recursive: true });
      writeFileSync(join(plugin, "original.txt"), "original bytes\n");
      const ctx = { repoRoot: process.cwd(), env: { HOME: home, OPENCODE_CONFIG_DIR: config, SWITCHBOARD_HOME: join(home, ".switchboard") } };
      expect(installOpenCode(ctx)[0]?.ok).toBe(true);
      expect(uninstallOpenCode(ctx)[0]?.ok).toBe(true);
      expect(readFileSync(join(plugin, "original.txt"), "utf8")).toBe("original bytes\n");
    } finally { rmSync(home, { recursive: true, force: true }); }
  });
});

test("stop variants use stamped turns and tools never use assistant message IDs", () => {
  const data = { sessionID: "ses_correlation", messageID: "assistant", turn_id: "user" };
  for (const type of ["session.idle", "session.execution.succeeded", "session.execution.interrupted", "session.execution.failed"]) {
    expect(normalizeOpenCode(record(type, data))[0]?.payload).toMatchObject({ prompt_id: "user" });
  }
  expect(normalizeOpenCode(record("session.status", { ...data, status: { type: "idle" } }))[0]?.payload).toMatchObject({ hook_event_name: "Stop", prompt_id: "user" });
  const payload = normalizeOpenCode(record("tool.execute.before", { sessionID: "ses_correlation", messageID: "assistant", id: "call", tool: "bash" }))[0]?.payload as Record<string, unknown>;
  expect(payload.prompt_id).toBeUndefined();
});
