import { describe, expect, test } from "bun:test";
import { applyBackgroundEvent, closeTasks, notificationEnds } from "../../src/core/background";
import { applyEvent } from "../../src/core/state";
import type { SessionState, SpoolRecord } from "../../src/core/types";
import { at, rec } from "../helpers";

const ev = (event: string, time: number, extra: Record<string, unknown> = {}): SpoolRecord => rec({ session_id: "s", hook_event_name: event, ...extra }, at(time));
const launch = (id = "job", extra: Record<string, unknown> = {}) => ev("PostToolUse", 1, { tool_name: "Bash", tool_input: { description: "Run tests" }, tool_response: { backgroundTaskId: id }, ...extra });
function run(...events: SpoolRecord[]): SessionState {
  let state: SessionState | undefined;
  for (const event of events) state = applyEvent(state, event);
  return state!;
}
const notice = (id: string, status: string) => `<task-notification><task-id>${id}</task-id><status>${status}</status></task-notification>`;

describe("background work", () => {
  test("Stop waits for jobs, notifications resume Claude and retain the user prompt", () => {
    const start = [ev("UserPromptSubmit", 0, { prompt: "Fix it" }), launch(), ev("Stop", 2, { last_assistant_message: "Running tests" })];
    const waiting = run(...start);
    expect([waiting.status, waiting.statusTs, waiting.lastMessage]).toEqual(["background", at(2), "Running tests"]);
    expect(run(ev("Stop", 2)).status).toBe("waiting_for_input");
    for (const status of ["completed", "failed", "killed"]) {
      const resumed = run(...start, ev("UserPromptSubmit", 3, { prompt: notice("job", status) }));
      expect([resumed.status, resumed.currentPrompt, resumed.backgroundTasks]).toEqual(["working", "Fix it", undefined]);
    }
    expect(run(...start, ev("UserPromptSubmit", 3, { prompt: `Quoted ${notice("job", "completed")}` })).backgroundTasks).toHaveLength(1);
  });

  test("monitor events, expiry, persistent monitors and workflow labels", () => {
    const monitor = ev("PostToolUse", 1, { tool_name: "Monitor", tool_input: { description: "Watch", timeout_ms: 5000 }, tool_response: { taskId: "m" } });
    const state = run(monitor, ev("UserPromptSubmit", 2, { prompt: "<task-notification><task-id>m</task-id><event>change</event></task-notification>" }), ev("Stop", 3));
    expect(state.status).toBe("background");
    expect(state.backgroundTasks?.[0]?.expiresAt).toBe(at(6));
    const expired = run(monitor, ev("Stop", 7));
    expect(expired.backgroundTasks).toBeUndefined();
    expect(expired.status).toBe("waiting_for_input");
    expect(run(ev("PostToolUse", 1, { tool_name: "Monitor", tool_input: { timeout_ms: 1 }, tool_response: { taskId: "m", persistent: true } })).backgroundTasks?.[0]?.expiresAt).toBeUndefined();
    expect(run(ev("PostToolUse", 1, { tool_name: "Workflow", tool_response: { taskId: "w", summary: "Workflow summary" } })).backgroundTasks?.[0]?.label).toBe("Workflow summary");
    expect(run(ev("PostToolUse", 1, { tool_name: "Workflow", tool_input: { description: "Workflow description" }, tool_response: { taskId: "w", summary: "Workflow summary" } })).backgroundTasks?.[0]?.label).toBe("Workflow description");
  });

  test("stops, subagents, late events, compact and session boundaries", () => {
    for (const [tool, input] of [["TaskStop", { task_id: "job" }], ["KillShell", { shell_id: "job" }]] as const) {
      expect(run(launch(), ev("PostToolUse", 2, { tool_name: tool, tool_input: input })).backgroundTasks).toBeUndefined();
    }
    expect(run(launch("job", { agent_id: "a" })).backgroundTasks).toBeUndefined();
    expect(run(ev("PostToolUse", 1, { tool_name: "Agent", tool_response: { taskId: "a", isAsync: true } })).backgroundTasks).toBeUndefined();
    expect(run(ev("SubagentStart", 1, { agent_id: "a" }), ev("Stop", 2)).status).toBe("background");
    const agents = run(ev("SubagentStart", 1, { agent_id: "a" }), ev("Stop", 2), ev("SubagentStop", 3, { agent_id: "a" }));
    expect([agents.status, agents.statusTs]).toEqual(["waiting_for_input", at(3)]);
    expect(run(ev("Stop", 2), launch()).status).toBe("background");
    expect(run(launch(), ev("Stop", 2), ev("Notification", 3, { notification_type: "idle_prompt" })).status).toBe("background");
    expect(run(launch(), ev("Stop", 2), ev("PreCompact", 3), ev("PostCompact", 4)).status).toBe("background");
    expect(run(launch(), ev("StopFailure", 2)).status).toBe("error");
    expect(run(launch(), ev("SessionEnd", 2), launch()).backgroundTasks).toBeUndefined();
    const withPid = (event: SpoolRecord, pid: number) => ({ ...event, pid });
    expect(run(withPid(ev("SessionStart", 0), 1), launch(), withPid(ev("SessionStart", 2, { source: "compact" }), 1)).backgroundTasks).toHaveLength(1);
    expect(run(withPid(ev("SessionStart", 0), 1), launch(), withPid(ev("SessionStart", 2), 2)).backgroundTasks).toBeUndefined();
  });

  test("bounded, deduplicated jobs and notification parsing", () => {
    let s = run(ev("SessionStart", 0));
    for (let i = 0; i < 52; i++) s = applyBackgroundEvent(s, "PostToolUse", { tool_name: "Bash", tool_input: { description: ` x \n ${"y".repeat(110)}` }, tool_response: { backgroundTaskId: String(i) } }, at(1));
    s = applyBackgroundEvent(s, "PostToolUse", { tool_name: "Bash", tool_response: { taskId: "51" } }, at(1));
    s = applyBackgroundEvent(s, "PostToolUse", { tool_name: "Bash", tool_response: { taskId: "x".repeat(201) } }, at(1));
    expect(s.backgroundTasks).toHaveLength(50);
    expect(s.backgroundTasks?.[0]?.id).toBe("2");
    expect(s.backgroundTasks?.[0]?.label.length).toBe(100);
    expect(s.backgroundTasks?.[0]?.label).toStartWith("x y");
    expect(notificationEnds(`${notice("a", "completed")}<task-notification><task-id>b</task-id><event>x</event></task-notification>${notice("c", "killed")}`)).toEqual([{ id: "a", status: "completed" }, { id: "c", status: "killed" }]);
    expect(notificationEnds(`quoted ${notice("a", "killed")}`)).toEqual([]);
    const agent = run(ev("SubagentStart", 1, { agent_id: "a" }));
    expect(closeTasks(agent, ["a"], at(2)).subagents?.[0]?.status).toBe("stopped");
  });
});
