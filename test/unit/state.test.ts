import { describe, expect, test } from "bun:test";
import { applyEvent, MESSAGE_MAX, PROMPT_MAX, summarizeTool } from "../../src/core/state";
import type { SessionState, SpoolRecord } from "../../src/core/types";
import { at, fixture, rec } from "../helpers";

const SID = "s-1";
const ev = (event: string, seconds: number, extra: Record<string, unknown> = {}): SpoolRecord =>
  rec({ session_id: SID, hook_event_name: event, cwd: "/work/repo-a", ...extra }, at(seconds));
const fx = (name: string, seconds: number, extra: Partial<SpoolRecord> = {}): SpoolRecord => rec({ ...fixture(name), session_id: SID }, at(seconds), extra);

function run(...records: SpoolRecord[]): SessionState {
  let state: SessionState | undefined;
  for (const r of records) state = applyEvent(state, r);
  if (!state) throw new Error("no state");
  return state;
}

describe("applyEvent — state table", () => {
  test("SessionStart (fixture) → idle with title, model, source, project, pid and tmux", () => {
    const s = run(fx("SessionStart", 0, { pid: 42, tmux: { socket: "/tmp/sock", pane: "%3" } }));
    expect(s.status).toBe("idle");
    expect(s.title).toBe("sbspike-a");
    expect(s.model).toBe("claude-haiku-5-5");
    expect(s.source).toBe("startup");
    expect(s.project).toBe("a");
    expect(s.pid).toBe(42);
    expect(s.tmuxPane).toBe("%3");
    expect(s.tmuxSocket).toBe("/tmp/sock");
  });

  test("UserPromptSubmit → working with the prompt", () => {
    const s = run(ev("SessionStart", 0), ev("UserPromptSubmit", 1, { prompt: "fix the bug" }));
    expect(s.status).toBe("working");
    expect(s.currentPrompt).toBe("fix the bug");
  });

  test("prompts Claude Code injects (background-agent results, agent messages) mark the session working but keep what the user asked", () => {
    for (const injected of ["<task-notification>\n<task-id>bj65</task-id>\n</task-notification>", '  <agent-message from="reviewer">done</agent-message>']) {
      const s = run(ev("SessionStart", 0), ev("UserPromptSubmit", 1, { prompt: "fix the bug" }), ev("Stop", 2), ev("UserPromptSubmit", 3, { prompt: injected }));
      expect(s.status).toBe("working");
      expect(s.currentPrompt).toBe("fix the bug");
    }
    expect(run(ev("UserPromptSubmit", 1, { prompt: "<div> is not rendering" })).currentPrompt).toBe("<div> is not rendering");
  });

  test("PreToolUse (fixture) → working with a tool summary", () => {
    const pre = fixture("PreToolUse");
    const s = run(ev("SessionStart", 0), fx("PreToolUse", 1));
    expect(s.status).toBe("working");
    expect(s.currentActivity).toStartWith(String(pre.tool_name));
  });

  test("PermissionRequest (fixture) → needs_approval with pending permission", () => {
    const pr = fixture("PermissionRequest");
    const s = run(ev("SessionStart", 0), fx("PermissionRequest", 2));
    expect(s.status).toBe("needs_approval");
    expect(s.pendingPermission?.toolName).toBe(String(pr.tool_name));
    expect(s.pendingPermission?.since).toBe(at(2));
  });

  test("Notification permission_prompt → needs_approval; idle_prompt → waiting_for_input; other types → unchanged", () => {
    expect(run(ev("UserPromptSubmit", 1), fx("Notification", 2)).status).toBe("needs_approval");
    expect(run(ev("UserPromptSubmit", 1), ev("Notification", 2, { notification_type: "idle_prompt" })).status).toBe("waiting_for_input");
    expect(run(ev("UserPromptSubmit", 1), ev("Notification", 2, { notification_type: "auth_success" })).status).toBe("working");
  });

  test("PostToolUse / PostToolUseFailure / PermissionDenied clear the pending permission → working", () => {
    for (const event of ["PostToolUse", "PostToolUseFailure", "PermissionDenied"]) {
      const s = run(ev("PermissionRequest", 1, { tool_name: "Bash" }), ev(event, 2, { tool_name: "Bash" }));
      expect(s.status).toBe("working");
      expect(s.pendingPermission).toBeUndefined();
    }
  });

  test("a different tool completion leaves the pending permission intact", () => {
    const s = run(ev("PermissionRequest", 1, { tool_name: "Bash" }), ev("PostToolUse", 2, { tool_name: "Read" }));
    expect(s.status).toBe("needs_approval");
    expect(s.pendingPermission?.toolName).toBe("Bash");
  });

  test("permission denial with a request ID only clears its matching request", () => {
    const request = ev("PermissionRequest", 1, { tool_name: "Bash", request_id: "per_1" });
    const unmatched = run(request, ev("PermissionDenied", 2, { request_id: "per_2" }));
    expect(unmatched.status).toBe("needs_approval");
    expect(unmatched.pendingPermission?.requestId).toBe("per_1");
    const matched = run(request, ev("PermissionDenied", 2, { request_id: "per_1" }));
    expect(matched.status).toBe("working");
    expect(matched.pendingPermission).toBeUndefined();
    expect(run(ev("Stop", 1), ev("PermissionDenied", 2, { request_id: "per_1" })).status).toBe("waiting_for_input");
  });

  test("Stop (fixture) → waiting_for_input with the last assistant message", () => {
    const stop = fixture("Stop");
    const s = run(ev("UserPromptSubmit", 1), ev("PreToolUse", 2, { tool_name: "Bash" }), fx("Stop", 3));
    expect(s.status).toBe("waiting_for_input");
    expect(s.lastMessage).toBe(String(stop.last_assistant_message));
    expect(s.currentActivity).toBeUndefined();
  });

  test("StopFailure → error with the error text", () => {
    const s = run(ev("UserPromptSubmit", 1), ev("StopFailure", 2, { error: "rate limited" }));
    expect(s.status).toBe("error");
    expect(s.lastMessage).toBe("rate limited");
  });

  test("PreCompact → compacting; PostCompact restores the previous status", () => {
    const compacting = run(ev("UserPromptSubmit", 1), ev("PreCompact", 2));
    expect(compacting.status).toBe("compacting");
    expect(run(ev("UserPromptSubmit", 1), ev("PreCompact", 2), ev("PostCompact", 3)).status).toBe("working");
  });

  test("TaskCreated / TaskCompleted maintain the task list", () => {
    const s = run(
      ev("TaskCreated", 1, { task_id: "t1", task_subject: "Write tests" }),
      ev("TaskCreated", 2, { task_id: "t2", task_subject: "Ship" }),
      ev("TaskCompleted", 3, { task_id: "t1" }),
    );
    expect(s.tasks).toEqual([
      { id: "t1", subject: "Write tests", done: true },
      { id: "t2", subject: "Ship", done: false },
    ]);
  });

  test("CwdChanged updates cwd and project", () => {
    const s = run(ev("SessionStart", 0), ev("CwdChanged", 1, { cwd: "/work/repo-b" }));
    expect(s.cwd).toBe("/work/repo-b");
    expect(s.project).toBe("repo-b");
  });

  test("SessionEnd (fixture) → ended with the reason field", () => {
    const s = run(ev("SessionStart", 0), fx("SessionEnd", 5));
    expect(s.status).toBe("ended");
    expect(s.endReason).toBe("prompt_input_exit");
    expect(s.endedAt).toBe(at(5));
  });
});

describe("applyEvent — ordering, lifecycle and edge cases", () => {
  test("an older event arriving late does not change status (async hook ordering)", () => {
    const s = run(ev("Stop", 5, { last_assistant_message: "done" }), ev("PreToolUse", 3, { tool_name: "Bash" }));
    expect(s.status).toBe("waiting_for_input");
    expect(s.currentActivity).toBeUndefined();
    expect(s.eventCount).toBe(2);
  });

  test("ended is sticky for everything except SessionStart", () => {
    expect(run(ev("SessionEnd", 1, { reason: "other" }), ev("PostToolUse", 2)).status).toBe("ended");
  });

  test("SessionStart(resume) revives an ended session", () => {
    const s = run(ev("SessionEnd", 1, { reason: "other" }), ev("SessionStart", 2, { source: "resume" }));
    expect(s.status).toBe("idle");
    expect(s.endedAt).toBeUndefined();
    expect(s.endReason).toBeUndefined();
  });

  test("a resume in a new process takes the new pid and pane and forgets the old process start time", () => {
    let s = applyEvent(undefined, rec({ hook_event_name: "SessionStart", session_id: SID, source: "startup" }, at(0), { pid: 100, tmux: { socket: "/s", pane: "%1" } }))!;
    s = { ...s, pidStartedAt: "Mon 10:00" };
    s = applyEvent(s, ev("SessionEnd", 1, { reason: "other" }))!;
    s = applyEvent(s, rec({ hook_event_name: "SessionStart", session_id: SID, source: "resume" }, at(2), { pid: 200, tmux: { socket: "/s", pane: "%7" } }))!;
    expect(s).toMatchObject({ status: "idle", pid: 200, tmuxPane: "%7" });
    expect(s.pidStartedAt).toBeUndefined();
  });

  test("a resume outside tmux drops the old pane, so the dashboard can't attach to a stale shell", () => {
    let s = applyEvent(undefined, rec({ hook_event_name: "SessionStart", session_id: SID, source: "startup" }, at(0), { pid: 100, tmux: { socket: "/s", pane: "%5" } }))!;
    s = applyEvent(s, ev("SessionEnd", 1, { reason: "other" }))!;
    s = applyEvent(s, rec({ hook_event_name: "SessionStart", session_id: SID, source: "resume" }, at(2), { pid: 200 }))!;
    expect(s).toMatchObject({ status: "idle", pid: 200 });
    expect(s.tmuxPane).toBeUndefined();
    expect(s.tmuxSocket).toBeUndefined();
  });

  test("unattributed events clear an earlier process and terminal binding", () => {
    let s = applyEvent(undefined, rec({ hook_event_name: "SessionStart", session_id: SID }, at(0), { pid: 100, tmux: { socket: "/s", pane: "%5" } }))!;
    s = applyEvent({ ...s, pidStartedAt: "Mon 10:00" }, rec({ hook_event_name: "SessionStart", session_id: SID }, at(1), { identityUnavailable: true }))!;
    expect([s.pid, s.pidStartedAt, s.tmuxPane, s.tmuxSocket]).toEqual([undefined, undefined, undefined, undefined]);
  });

  test("a repeated SessionStart from the same process keeps its known start time", () => {
    let s = applyEvent(undefined, rec({ hook_event_name: "SessionStart", session_id: SID, source: "startup" }, at(0), { pid: 100 }))!;
    s = applyEvent({ ...s, pidStartedAt: "Mon 10:00" }, rec({ hook_event_name: "SessionStart", session_id: SID, source: "clear" }, at(1), { pid: 100 }))!;
    expect(s.pidStartedAt).toBe("Mon 10:00");
  });

  test("a payload without session_id yields undefined", () => {
    expect(applyEvent(undefined, rec({ hook_event_name: "Stop" }, at(1)))).toBeUndefined();
    expect(applyEvent(undefined, rec(null, at(1)))).toBeUndefined();
  });

  test("long prompts and messages are clipped", () => {
    const s = run(ev("UserPromptSubmit", 1, { prompt: "p".repeat(2000) }), ev("Stop", 2, { last_assistant_message: "m".repeat(5000) }));
    expect(s.currentPrompt?.length).toBe(PROMPT_MAX);
    expect(s.lastMessage?.length).toBe(MESSAGE_MAX);
  });

  test("permission_mode is copied when present", () => {
    expect(run(ev("UserPromptSubmit", 1, { permission_mode: "plan" })).permissionMode).toBe("plan");
  });

  test("a session first seen mid-flight (no SessionStart) is created from any event", () => {
    const s = run(ev("PreToolUse", 1, { tool_name: "Read", tool_input: { file_path: "/x/y.ts" } }));
    expect(s.status).toBe("working");
    expect(s.currentActivity).toBe("Read: y.ts");
    expect(s.startedAt).toBe(at(1));
  });

  test("unknown events only touch bookkeeping", () => {
    const s = run(ev("SessionStart", 0), ev("SomethingNew", 1));
    expect(s.status).toBe("idle");
    expect(s.eventCount).toBe(2);
    expect(s.updatedAt).toBe(at(1));
  });
});

describe("summarizeTool", () => {
  test("formats known tools, MCP tools and unknown tools within 100 chars", () => {
    expect(summarizeTool("Bash", { command: "npm   test" })).toBe("Bash: npm test");
    expect(summarizeTool("Edit", { file_path: "/a/b/users.ts" })).toBe("Edit: users.ts");
    expect(summarizeTool("Grep", { pattern: "TODO" })).toBe("Grep: TODO");
    expect(summarizeTool("WebFetch", { url: "https://x.dev" })).toBe("WebFetch: https://x.dev");
    expect(summarizeTool("Task", { description: "review PR" })).toBe("Task: review PR");
    expect(summarizeTool("mcp__github__create_issue", {})).toBe("github:create_issue");
    expect(summarizeTool("Mystery", {})).toBe("Mystery");
    expect(summarizeTool("Bash", { command: "x".repeat(300) }).length).toBeLessThanOrEqual(100);
  });
});

describe("applyEvent — narration", () => {
  test("a new prompt and Stop clear the transcript narration; tool calls keep it", () => {
    const withNarration = { ...run(ev("SessionStart", 0), ev("UserPromptSubmit", 1, { prompt: "a" })), narration: "Checking", narrationTs: at(2) };
    expect(applyEvent(withNarration, ev("PreToolUse", 3, { tool_name: "Read" }))?.narration).toBe("Checking");
    expect(applyEvent(withNarration, ev("UserPromptSubmit", 3, { prompt: "b" }))?.narration).toBeUndefined();
    const stopped = applyEvent(withNarration, ev("Stop", 3));
    expect(stopped?.narration).toBeUndefined();
    expect(stopped?.narrationTs).toBeUndefined();
  });
});
