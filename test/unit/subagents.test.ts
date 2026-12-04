import { describe, expect, test } from "bun:test";
import { applyEvent } from "../../src/core/state";
import { AGENT_CALLS_MAX, SUBAGENT_ID_MAX, SUBAGENT_TEXT_MAX, SUBAGENT_TYPE_MAX, SUBAGENTS_MAX, stopRunning } from "../../src/core/subagents";
import type { SessionState, SpoolRecord } from "../../src/core/types";
import { at, rec } from "../helpers";

const SID = "s-1";
const ev = (event: string, seconds: number, extra: Record<string, unknown> = {}): SpoolRecord =>
  rec({ session_id: SID, hook_event_name: event, cwd: "/work/repo-a", ...extra }, at(seconds));
const call = (seconds: number, type: string | undefined, description: string, tool = "Agent") =>
  ev("PreToolUse", seconds, { tool_name: tool, tool_input: { description, prompt: "…", ...(type ? { subagent_type: type } : {}) } });
const start = (seconds: number, id: string, type = "") => ev("SubagentStart", seconds, { agent_id: id, agent_type: type });
const stop = (seconds: number, id: string, message = "", type = "") =>
  ev("SubagentStop", seconds, { agent_id: id, agent_type: type, last_assistant_message: message });
const toolBy = (seconds: number, id: string, command: string) =>
  ev("PreToolUse", seconds, { tool_name: "Bash", tool_input: { command }, agent_id: id, agent_type: "x" });

function run(...records: SpoolRecord[]): SessionState {
  let state: SessionState | undefined;
  for (const r of records) state = applyEvent(state, r);
  if (!state) throw new Error("no state");
  return state;
}

describe("subagents become a session's tasks", () => {
  test("Agent call → start → stop: one task with type and description, running then done with its final message", () => {
    const running = run(ev("SessionStart", 0), call(1, "Explore", "Find the auth code"), start(2, "a1", "Explore"));
    expect(running.subagents).toEqual([{ id: "a1", type: "Explore", description: "Find the auth code", status: "running", startedAt: at(2) }]);
    expect(running.agentCalls).toEqual([]);
    const done = run(ev("SessionStart", 0), call(1, "Explore", "Find the auth code"), start(2, "a1", "Explore"), stop(9, "a1", "Found it in src/auth.ts", "Explore"));
    expect(done.subagents?.[0]).toMatchObject({ status: "done", endedAt: at(9), lastMessage: "Found it in src/auth.ts" });
  });

  test("hooks in reverse order (start before its Agent call) still get the description", () => {
    const s = run(ev("SessionStart", 0), start(1, "a1", "Explore"), call(2, "Explore", "Find the auth code"));
    expect(s.subagents?.[0]).toMatchObject({ id: "a1", description: "Find the auth code" });
    expect(s.agentCalls ?? []).toEqual([]);
  });

  test("parallel agents of different types are matched by type, whatever order they start and stop in", () => {
    const s = run(
      ev("SessionStart", 0),
      call(1, "ecc:security-reviewer", "Security review"),
      call(2, "ecc:react-reviewer", "React review"),
      start(3, "r", "ecc:react-reviewer"),
      start(4, "s", "ecc:security-reviewer"),
      stop(5, "s", "no findings", "ecc:security-reviewer"),
    );
    expect(s.subagents?.map((a) => [a.id, a.description, a.status])).toEqual([
      ["r", "React review", "running"],
      ["s", "Security review", "done"],
    ]);
  });

  test("parallel agents of one type take descriptions first-in-first-out", () => {
    const s = run(ev("SessionStart", 0), call(1, "general-purpose", "first"), call(2, "general-purpose", "second"), start(3, "a", "general-purpose"), start(4, "b", "general-purpose"));
    expect(s.subagents?.map((a) => a.description)).toEqual(["first", "second"]);
  });

  test("an empty agent_type is unknown: it takes the type and description of the next call; a call without a type matches any agent", () => {
    expect(run(call(1, "Plan", "Plan it"), start(2, "a", "")).subagents?.[0]).toMatchObject({ type: "Plan", description: "Plan it" });
    expect(run(call(1, undefined, "Default agent"), start(2, "a", "general-purpose")).subagents?.[0]).toMatchObject({ type: "general-purpose", description: "Default agent" });
  });

  test("a stop for an agent that never started (Claude Code's internal agents) is ignored", () => {
    const s = run(ev("SessionStart", 0), stop(1, "internal", "summary", ""));
    expect(s.subagents ?? []).toEqual([]);
  });

  test("SendMessage resumes an agent under the same id: running again, and no queued call is used up", () => {
    const s = run(
      ev("SessionStart", 0),
      call(1, "x", "review"),
      start(2, "a", "x"),
      stop(3, "a", "first pass", "x"),
      call(4, "x", "a different agent"),
      start(5, "a", "x"),
    );
    expect(s.subagents).toHaveLength(1);
    expect(s.subagents?.[0]).toMatchObject({ id: "a", description: "review", status: "running", lastMessage: "first pass" });
    expect(s.subagents?.[0]?.endedAt).toBeUndefined();
    expect(s.agentCalls?.map((c) => c.description)).toEqual(["a different agent"]);
  });

  test("a repeated stop keeps the task done; a later message replaces the earlier one, an empty one doesn't", () => {
    const s = run(start(1, "a", "x"), stop(2, "a", "draft", "x"), stop(3, "a", "final", "x"), stop(4, "a", "", "x"));
    expect(s.subagents?.[0]).toMatchObject({ status: "done", lastMessage: "final", endedAt: at(4) });
  });

  test("a running agent's own tool calls are its activity line; cleared when it stops; the parent's own calls don't touch it", () => {
    const running = run(start(1, "a", "x"), toolBy(2, "a", "npm test"), ev("PreToolUse", 3, { tool_name: "Read", tool_input: { file_path: "/w/b.ts" } }));
    expect(running.subagents?.[0]?.activity).toBe("Bash: npm test");
    expect(run(start(1, "a", "x"), toolBy(2, "a", "npm test"), stop(3, "a", "ok")).subagents?.[0]?.activity).toBeUndefined();
    expect(run(start(1, "a", "x"), toolBy(2, "zzz", "npm test")).subagents?.[0]?.activity).toBeUndefined();
  });

  test("SessionEnd stops running agents; finished ones keep their state", () => {
    const s = run(start(1, "a", "x"), start(2, "b", "y"), stop(3, "b", "done"), ev("SessionEnd", 4, { reason: "other" }));
    expect(s.subagents?.map((a) => [a.id, a.status, a.endedAt])).toEqual([
      ["a", "stopped", at(4)],
      ["b", "done", at(3)],
    ]);
  });

  test("bookkeeping ignores freshness: a stop after the session ended, or older than the last status change, still lands", () => {
    const afterEnd = run(start(1, "a", "x"), ev("SessionEnd", 2), stop(3, "a", "late"));
    expect(afterEnd.subagents?.[0]).toMatchObject({ status: "done", lastMessage: "late" });
    expect(afterEnd.status).toBe("ended");
    const older = run(start(1, "a", "x"), ev("Stop", 5), stop(3, "a", "ok"));
    expect(older.subagents?.[0]?.status).toBe("done");
    expect(older.status).toBe("waiting_for_input");
  });

  test("only Agent/Task tool calls are queued; the parent's status and activity line behave as before", () => {
    const s = run(ev("SessionStart", 0), ev("PreToolUse", 1, { tool_name: "Bash", tool_input: { command: "ls" } }), call(2, "x", "Check it", "Task"));
    expect(s.agentCalls?.map((c) => c.description)).toEqual(["Check it"]);
    expect(s.status).toBe("working");
    expect(s.currentActivity).toBe("Task: Check it");
    expect(run(ev("SessionStart", 0), start(1, "a", "x")).status).toBe("idle");
  });

  test("caps: the newest 50 agents and 20 unmatched calls are kept; long descriptions are clipped on one line", () => {
    const starts = Array.from({ length: SUBAGENTS_MAX + 10 }, (_, i) => start(i, `a${i}`, "x"));
    const s = run(...starts);
    expect(s.subagents).toHaveLength(SUBAGENTS_MAX);
    expect(s.subagents?.[0]?.id).toBe("a10");
    const calls = Array.from({ length: AGENT_CALLS_MAX + 5 }, (_, i) => call(i, "x", `c${i}`));
    expect(run(...calls).agentCalls).toHaveLength(AGENT_CALLS_MAX);
    const long = run(call(1, "x", `line one\n${"y".repeat(400)}`), start(2, "a", "x")).subagents?.[0]?.description ?? "";
    expect(long).toHaveLength(SUBAGENT_TEXT_MAX);
    expect(long).toStartWith("line one y");
    expect(long.endsWith("…")).toBe(true);
  });

  test("a late Agent call attaches only to a running agent that started moments ago, never to a finished or old one", () => {
    const finished = run(start(1, "old", "x"), stop(2, "old", "ok"), call(3, "x", "new work"), start(4, "new", "x"));
    expect(finished.subagents?.map((a) => [a.id, a.description])).toEqual([
      ["old", undefined],
      ["new", "new work"],
    ]);
    const long = run(start(1, "a", "x"), ev("Notification", 40, { notification_type: "auth_success" }), call(45, "x", "late"));
    expect(long.subagents?.[0]?.description).toBeUndefined();
    expect(long.agentCalls?.map((c) => c.description)).toEqual(["late"]);
    expect(run(start(1, "a", "x"), call(2, "x", "reverse", "Task")).subagents?.[0]?.description).toBe("reverse");
  });

  test("an exact type wins over an untyped call ahead of it in the queue", () => {
    const s = run(call(1, undefined, "generic"), call(2, "Explore", "explore it"), start(3, "e", "Explore"), start(4, "g", "general-purpose"));
    expect(s.subagents?.map((a) => [a.id, a.description])).toEqual([
      ["e", "explore it"],
      ["g", "generic"],
    ]);
  });

  test("a denied or failed Agent call is forgotten, so the next agent of that type gets its own description", () => {
    for (const event of ["PermissionDenied", "PostToolUseFailure"]) {
      const s = run(
        call(1, "x", "denied one"),
        ev(event, 2, { tool_name: "Agent", tool_input: { subagent_type: "x", description: "denied one" } }),
        call(3, "x", "second"),
        start(4, "a", "x"),
      );
      expect(s.subagents?.[0]?.description).toBe("second");
      expect(s.agentCalls).toEqual([]);
    }
    const other = run(call(1, "x", "keep"), ev("PostToolUseFailure", 2, { tool_name: "Bash", tool_input: { command: "x" } }));
    expect(other.agentCalls?.map((c) => c.description)).toEqual(["keep"]);
  });

  test("calls that never started an agent go stale after 10 minutes; SessionEnd clears the queue", () => {
    const stale = run(call(0, "x", "interrupted"), start(11 * 60, "a", "x"));
    expect(stale.subagents?.[0]?.description).toBeUndefined();
    expect(stale.agentCalls).toEqual([]);
    expect(run(call(1, "x", "never"), ev("SessionEnd", 2)).agentCalls).toBeUndefined();
  });

  test("a start that arrives after its session ended is recorded as stopped; a resume of an ended session's agent is ignored", () => {
    const s = run(start(1, "a", "x"), ev("SessionEnd", 2), start(3, "late", "x"), start(4, "a", "x"));
    expect(s.subagents?.map((a) => [a.id, a.status])).toEqual([
      ["a", "stopped"],
      ["late", "stopped"],
    ]);
    expect(s.subagents?.[1]?.endedAt).toBe(at(2));
  });

  test("a repeated start for a running agent keeps one task, still running", () => {
    const s = run(call(1, "x", "once"), start(2, "a", "x"), start(3, "a", "x"));
    expect(s.subagents).toHaveLength(1);
    expect(s.subagents?.[0]).toMatchObject({ status: "running", description: "once", startedAt: at(2) });
  });

  test("an id too long to be real is ignored; long types are clipped", () => {
    expect(run(start(1, "x".repeat(SUBAGENT_ID_MAX + 1), "t")).subagents ?? []).toEqual([]);
    expect(run(start(1, "a", "t".repeat(500))).subagents?.[0]?.type).toHaveLength(SUBAGENT_TYPE_MAX);
  });

  test("stopRunning (process gone, superseded): running agents stop, calls clear, others untouched; nothing running → same state", () => {
    const s = run(call(1, "y", "queued"), start(2, "a", "x"), start(3, "b", "x"), stop(4, "b", "ok"));
    const stopped = stopRunning(s, at(9));
    expect(stopped.subagents?.map((a) => [a.status, a.endedAt])).toEqual([
      ["stopped", at(9)],
      ["done", at(4)],
    ]);
    expect(stopped.agentCalls).toBeUndefined();
    const job = { id: "j", tool: "Bash", label: "Tests", startedAt: at(1) };
    expect(stopRunning({ ...s, backgroundTasks: [job] }, at(9)).backgroundTasks).toBeUndefined();
    const jobsOnly = { ...run(ev("SessionStart", 0)), backgroundTasks: [job] };
    expect(stopRunning(jobsOnly, at(9)).backgroundTasks).toBeUndefined();
    const quiet = run(start(1, "a", "x"), stop(2, "a"));
    expect(stopRunning(quiet, at(9))).toBe(quiet);
  });
});
