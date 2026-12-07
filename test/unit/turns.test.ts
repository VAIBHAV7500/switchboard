import { describe, expect, test } from "bun:test";
import { fetchTurnDetails, type EventItem } from "../../web/lib/api";
import { truncateStrings } from "../../plugin-marketplace/sb/scripts/sb-hook";
import { buildTurns, callCount, duration, fullReply, kindCounts, stepSummary, toolKind, toolName, turnReply, turnTimeline, withToolErrors, type Entry, type Step } from "../../web/lib/turns";

let nextId = 0;
const ts = (s: number) => new Date(Date.UTC(2026, 10, 29, 10, 0, s)).toISOString();
const ev = (event: string, s: number, payload: Record<string, unknown>): EventItem => ({ id: ++nextId, sessionId: "x", ts: ts(s), event, payload: { hook_event_name: event, ...payload } });
const prompt = (pid: string, s: number, text: string) => ev("UserPromptSubmit", s, { prompt_id: pid, prompt: text });
const pre = (pid: string, s: number, tool: string, input: unknown, id: string) => ev("PreToolUse", s, { prompt_id: pid, tool_name: tool, tool_input: input, tool_use_id: id });
const post = (pid: string, s: number, tool: string, id: string, extra: Record<string, unknown> = {}) => ev("PostToolUse", s, { prompt_id: pid, tool_name: tool, tool_use_id: id, ...extra });
const stop = (pid: string, s: number) => ev("Stop", s, { prompt_id: pid });

describe("buildTurns", () => {
  test("maps prompt origin flags and report sender", () => {
    const events = [ev("UserPromptSubmit", 0, { prompt_id: "a", prompt: "/help", command: true }), ev("UserPromptSubmit", 1, { prompt_id: "b", prompt: "notice", notification: true }), ev("UserPromptSubmit", 2, { prompt_id: "c", prompt: "report", report: true, report_from: "Researcher" }), prompt("d", 3, "hello")];
    expect(buildTurns(events, false).map((t) => [t.origin, t.reportFrom])).toEqual([[undefined, undefined], ["report", "Researcher"], ["notification", undefined], ["command", undefined]]);
  });
  test("no events: no turns", () => {
    expect(buildTurns([], true)).toEqual([]);
  });

  test("groups by prompt id, newest turn first, whatever order the events arrive in; events with no prompt are skipped", () => {
    const events = [prompt("p1", 0, "first"), stop("p1", 5), ev("SessionStart", 0, { source: "startup" }), prompt("p2", 10, "second"), stop("p2", 12)];
    const turns = buildTurns(events.reverse(), true);
    expect(turns.map((t) => [t.id, t.prompt, t.status])).toEqual([
      ["p2", "second", "done"],
      ["p1", "first", "done"],
    ]);
    expect(duration(turns[1]!.startedAt, turns[1]!.endedAt)).toBe("5 s");
  });

  test("the reply comes from Stop's last_assistant_message when it has one", () => {
    const [turn] = buildTurns([prompt("p", 0, "go"), ev("Stop", 1, { prompt_id: "p", last_assistant_message: "All fixed." })], true);
    expect(turn!.reply).toBe("All fixed.");
    expect(buildTurns([prompt("q", 0, "go"), stop("q", 1)], true)[0]!.reply).toBeUndefined();
  });

  test("pairs a tool call's start with its result: input, output, timing", () => {
    const [turn] = buildTurns([prompt("p", 0, "go"), pre("p", 1, "Bash", { command: "ls -la\n  src" }, "t1"), post("p", 3, "Bash", "t1", { tool_output: "a\nb" }), stop("p", 4)], true);
    expect(turn!.steps).toHaveLength(1);
    expect(turn!.steps[0]).toMatchObject({ kind: "shell", name: "Bash", summary: "ls -la src", input: "ls -la\n  src", output: "a\nb", status: "ok" });
    expect(duration(turn!.steps[0]!.startedAt, turn!.steps[0]!.endedAt)).toBe("2 s");
  });

  test("a call keeps its input as given, for its tool's view: the result's copy once it ran (answers added there), else the call's", () => {
    const asked = { questions: [{ question: "Q?", options: [{ label: "A" }] }] };
    const answered = { ...asked, answers: { "Q?": "A" } };
    const events = [prompt("p", 0, "go"), pre("p", 1, "AskUserQuestion", asked, "t1"), post("p", 2, "AskUserQuestion", "t1", { tool_input: answered }), pre("p", 3, "Bash", { command: "ls" }, "t2"), post("p", 4, "Bash", "t2", { tool_output: "a" }), pre("p", 5, "Read", { file_path: "/a" }, "t3")];
    expect(buildTurns(events, true)[0]!.steps.map((s) => s.args)).toEqual([answered, { command: "ls" }, { file_path: "/a" }]);
  });

  test("a failed call keeps its error; a result without a recorded start still shows up", () => {
    const [turn] = buildTurns([prompt("p", 0, "go"), pre("p", 1, "Read", { file_path: "/a" }, "t1"), ev("PostToolUseFailure", 2, { prompt_id: "p", tool_name: "Read", tool_use_id: "t1", error: "ENOENT" }), post("p", 3, "Grep", "t2")], true);
    expect(turn!.steps.map((s) => [s.name, s.status, s.error])).toEqual([
      ["Read", "failed", "ENOENT"],
      ["Grep", "ok", undefined],
    ]);
  });

  test("a Bash summary drops a leading cd into a folder; the command shown in full keeps it", () => {
    const [turn] = buildTurns([prompt("p", 0, "go"), pre("p", 1, "Bash", { command: 'cd "/a b/c" && grep -rn x src' }, "t1"), pre("p", 2, "Bash", { command: "cd /x&&ls" }, "t2"), pre("p", 3, "Bash", { command: "cd /x; ls" }, "t3")], true);
    expect(turn!.steps.map((s) => s.summary)).toEqual(["grep -rn x src", "ls", "cd /x; ls"]);
    expect(turn!.steps[0]!.input).toBe('cd "/a b/c" && grep -rn x src');
  });

  test("a file edit carries its change: what it asked for while running, its patch (with line numbers) once it ran", () => {
    const input = { file_path: "/a.ts", old_string: "<p>\nkeep\n</p>", new_string: "<b>\nkeep\n</b>" };
    const running = buildTurns([prompt("p", 0, "go"), pre("p", 1, "Edit", input, "t1")], true)[0]!.steps[0]!;
    expect(running.status).toBe("running");
    expect(running.diff!.hunks[0]!.map((l) => [l.type, l.text, l.line])).toEqual([
      ["del", "<p>", undefined],
      ["add", "<b>", undefined],
      ["ctx", "keep", undefined],
      ["del", "</p>", undefined],
      ["add", "</b>", undefined],
    ]);
    const done = buildTurns([prompt("p", 0, "go"), pre("p", 1, "Edit", input, "t1"), post("p", 2, "Edit", "t1", { tool_input: input, tool_output: "@@ -9,3 +9,3 @@\n-<p>\n+<b>\n keep" })], true)[0]!.steps[0]!;
    expect(done.status).toBe("ok");
    expect(done.diff!.hunks[0]!.map((l) => [l.type, l.line])).toEqual([
      ["del", undefined],
      ["add", 9],
      ["ctx", 10],
    ]);
  });

  test("an edit whose output isn't a patch (stored before patches were kept), that failed, or has no recorded start, still shows its change", () => {
    const input = { file_path: "/a.ts", old_string: "a", new_string: "b" };
    const asked = [
      ["del", "a"],
      ["add", "b"],
    ];
    const lines = (s: Step) => s.diff?.hunks[0]!.map((l) => [l.type, l.text]);
    const [turn] = buildTurns(
      [
        prompt("p", 0, "go"),
        pre("p", 1, "Edit", input, "t1"),
        post("p", 2, "Edit", "t1", { tool_input: input, tool_output: '{\n  "filePath": "/a.ts",\n  "originalFile": "…' }),
        pre("p", 3, "Edit", input, "t2"),
        ev("PostToolUseFailure", 4, { prompt_id: "p", tool_name: "Edit", tool_use_id: "t2", tool_input: input, error: "String not found" }),
        post("p", 5, "Edit", "t3", { tool_input: input, tool_output: "@@ -1 +1 @@\n-a\n+b" }),
      ],
      true,
    );
    expect(lines(turn!.steps[0]!)).toEqual(asked);
    expect(turn!.steps[1]).toMatchObject({ status: "failed", error: "String not found" });
    expect(lines(turn!.steps[1]!)).toEqual(asked);
    expect(turn!.steps[2]!.diff!.hunks[0]!.map((l) => l.line)).toEqual([undefined, 1]);
  });

  test("Write shows a diff only from its patch; other tools never do, even when their output looks like one", () => {
    const [turn] = buildTurns(
      [
        prompt("p", 0, "go"),
        pre("p", 1, "Write", { file_path: "/n.ts", content: "x" }, "t1"),
        pre("p", 2, "Write", { file_path: "/m.ts", content: "y" }, "t2"),
        post("p", 3, "Write", "t2", { tool_output: "@@ -0,0 +1,1 @@\n+y" }),
        pre("p", 4, "Bash", { command: "cat x.patch" }, "t3"),
        post("p", 5, "Bash", "t3", { tool_output: "@@ -1 +1 @@\n-a\n+b" }),
      ],
      true,
    );
    expect(turn!.steps.map((s) => [s.name, s.diff?.hunks[0]!.map((l) => `${l.line}${l.text}`)])).toEqual([
      ["Write", undefined],
      ["Write", ["1y"]],
      ["Bash", undefined],
    ]);
  });

  test("MCP calls read as server · tool with JSON input", () => {
    const [turn] = buildTurns([prompt("p", 0, "go"), pre("p", 1, "mcp__github__create_issue", { title: "Bug" }, "t1")], true);
    expect(turn!.steps[0]).toMatchObject({ kind: "mcp", name: "github · create_issue", summary: "Bug", input: '{\n  "title": "Bug"\n}', status: "running" });
  });

  test("the newest turn without Stop is running while the session is live; older ones didn't finish and their open calls have no result", () => {
    const events = [prompt("old", 0, "a"), pre("old", 1, "Bash", { command: "sleep 9" }, "t1"), prompt("new", 10, "b"), pre("new", 11, "Bash", { command: "make" }, "t2")];
    const [newest, older] = buildTurns(events, true);
    expect([newest!.status, newest!.steps[0]!.status]).toEqual(["running", "running"]);
    expect([older!.status, older!.steps[0]!.status]).toEqual(["interrupted", "unfinished"]);
    expect(buildTurns(events, false)[0]!.status).toBe("interrupted");
  });

  test("a notification without Stop is done once a newer turn starts, but runs while newest in a live session", () => {
    const notice = ev("UserPromptSubmit", 0, { prompt_id: "notice", prompt: "Background task finished", notification: true });
    expect(buildTurns([notice], true)[0]).toMatchObject({ origin: "notification", status: "running" });
    expect(buildTurns([notice, prompt("next", 1, "go")], true)[1]).toMatchObject({ origin: "notification", status: "done" });
  });

  test("permission requests and notifications are notes between the steps, not counted as tool calls", () => {
    const [turn] = buildTurns([prompt("p", 0, "go"), ev("PermissionRequest", 1, { prompt_id: "p", tool_name: "mcp__slack__send" }), pre("p", 2, "WebFetch", { url: "https://x.test" }, "t1")], true);
    expect(turn!.steps.map((s) => [s.status, s.summary])).toEqual([
      ["note", "Asked permission for slack · send"],
      ["running", "https://x.test"],
    ]);
    expect(kindCounts(turn!.steps)).toEqual([["web", 1]]);
  });
});

describe("subagent calls", () => {
  test("a subagent's own calls name the agent that made them; Claude's own don't", () => {
    const sub = ev("PreToolUse", 1, { prompt_id: "p", tool_name: "Grep", tool_input: { pattern: "x" }, tool_use_id: "t1", agent_id: "a1", agent_type: "Explore" });
    const [turn] = buildTurns([prompt("p", 0, "go"), sub, pre("p", 2, "Read", { file_path: "/a" }, "t2")], true);
    expect(turn!.steps.map((s) => [s.key, s.agentId, s.agentType])).toEqual([
      ["t1", "a1", "Explore"],
      ["t2", undefined, undefined],
    ]);
  });
});

describe("withToolErrors", () => {
  test("a call with no result takes the transcript's reason, blocked or failed; a call with a result keeps it", () => {
    const events = [prompt("p", 0, "go"), pre("p", 1, "Edit", { file_path: "/a" }, "t1"), pre("p", 2, "Bash", { command: "x" }, "t2"), pre("p", 3, "Read", { file_path: "/b" }, "t3"), post("p", 4, "Read", "t3"), stop("p", 5)];
    const errors = { t1: { text: "hook said no", blocked: true }, t2: { text: "Exit code 1", blocked: false }, t3: { text: "ignored", blocked: true } };
    const [turn] = withToolErrors(buildTurns(events, true), errors);
    expect(turn!.steps.map((s) => [s.key, s.status, s.error])).toEqual([
      ["t1", "blocked", "hook said no"],
      ["t2", "failed", "Exit code 1"],
      ["t3", "ok", undefined],
    ]);
  });

  test("in a running turn a blocked call stops spinning; with no errors nothing changes", () => {
    const turns = buildTurns([prompt("p", 0, "go"), pre("p", 1, "Edit", { file_path: "/a" }, "t1"), pre("p", 2, "Read", { file_path: "/b" }, "t2")], true);
    const [turn] = withToolErrors(turns, { t1: { text: "no", blocked: true } });
    expect([turn!.status, ...turn!.steps.map((s) => s.status)]).toEqual(["running", "blocked", "running"]);
    expect(withToolErrors(turns, {})[0]!.steps.map((s) => s.status)).toEqual(["running", "running"]);
  });
});

describe("turnTimeline", () => {
  const step = (key: string, s: number, extra: Partial<Step> = {}): Step => ({ key, kind: "files", name: "Read", summary: key, status: "ok", startedAt: ts(s), ...extra });
  const shape = (entries: Entry[]): unknown[] =>
    entries.map((e) => (e.type === "said" ? `said: ${e.text}` : e.type === "agent" ? { group: e.name, entries: shape(e.entries) } : e.agent ? { [e.step.key]: shape(e.agent) } : e.step.key));

  test("Claude's text sits before the call it led into; text with no call after it goes last; the reply isn't repeated", () => {
    const said = [{ text: "First.", before: "t1" }, { text: "Then.", before: "t2" }, { text: "Also.", before: "t2" }, { text: "Wrapping up." }, { text: "Final answer." }];
    expect(shape(turnTimeline([step("t1", 1), step("t2", 2)], said, {}, "Final answer."))).toEqual(["said: First.", "t1", "said: Then.", "said: Also.", "t2", "said: Wrapping up."]);
  });

  test("a reply cut short is still the reply; text tied to a call that isn't loaded is left out", () => {
    const long = "x".repeat(300);
    expect(shape(turnTimeline([step("t1", 1)], [{ text: `${long.slice(0, 250)}…` }, { text: "Before an older call.", before: "gone" }], {}, long))).toEqual(["t1"]);
  });

  test("a subagent's calls sit inside the Agent call that started it, not beside Claude's own", () => {
    const steps = [step("call", 1, { kind: "agents", name: "Agent" }), step("s1", 2, { agentId: "a1", agentType: "Explore" }), step("t2", 3), step("s2", 4, { agentId: "a1", agentType: "Explore" })];
    const entries = turnTimeline(steps, [{ text: "Let me look around.", before: "call" }], { a1: "call" });
    expect(shape(entries)).toEqual(["said: Let me look around.", { call: ["s1", "s2"] }, "t2"]);
    expect(callCount(entries)).toBe(4);
  });

  test("a subagent started by a subagent nests inside that one", () => {
    const steps = [step("c1", 1, { kind: "agents" }), step("c2", 2, { kind: "agents", agentId: "a1" }), step("s", 3, { agentId: "a2" })];
    expect(shape(turnTimeline(steps, [], { a1: "c1", a2: "c2" }))).toEqual([{ c1: [{ c2: ["s"] }] }]);
  });

  test("a subagent whose Agent call isn't known is a group of its own, where it started, named by its type", () => {
    const steps = [step("t1", 1), step("s1", 2, { agentId: "a1", agentType: "Explore" }), step("t2", 3), step("s2", 4, { agentId: "a9" })];
    expect(shape(turnTimeline(steps))).toEqual(["t1", { group: "Explore", entries: ["s1"] }, "t2", { group: "Subagent", entries: ["s2"] }]);
  });

  test("notes and text aren't counted as calls; no steps and no text: nothing", () => {
    expect(callCount(turnTimeline([step("n", 1, { status: "note" }), step("t1", 2)], [{ text: "Hi.", before: "t1" }]))).toBe(1);
    expect(turnTimeline([])).toEqual([]);
  });
});

describe("fullReply: the reply Read more shows in full", () => {
  const whole = `${"The plan, step by step. ".repeat(200)}Next steps: ship it.`;
  /** What the hook writes for Stop's last_assistant_message: the first MAX_STRING chars and "…[+N chars]". */
  const cut = truncateStrings(whole) as string;

  test("the hook's copy was cut and the transcript has the same reply: the transcript's, whole", () => {
    expect(cut.length).toBeLessThan(whole.length);
    expect(fullReply(cut, whole)).toBe(whole);
  });

  test("the hook's copy is complete: it stands, whatever the transcript holds", () => {
    expect(fullReply("All fixed.", "All fixed.")).toBe("All fixed.");
    expect(fullReply("All fixed.", "An earlier text.")).toBe("All fixed.");
  });

  test("the hook's copy was cut but the transcript doesn't reach the turn, or holds another text: the cut copy", () => {
    expect(fullReply(cut, undefined)).toBe(cut);
    expect(fullReply(cut, `${"Something else entirely. ".repeat(200)}`)).toBe(cut);
  });

  test("no Stop (interrupted, or older events): the transcript's; neither: none", () => {
    expect(fullReply(undefined, whole)).toBe(whole);
    expect(fullReply(undefined, undefined)).toBeUndefined();
  });
});

test("turnReply chooses the turn's reply before the newest running turn's live message", () => {
  const turn = buildTurns([prompt("p", 0, "go")], true)[0]!;
  const whole = "A detailed reply. ".repeat(500);
  const cut = truncateStrings(whole) as string;
  expect(turnReply({ ...turn, reply: "Hook reply" }, { p: "Transcript" }, "Live", true)).toBe("Hook reply");
  expect(turnReply({ ...turn, reply: cut }, { p: whole }, "Live", true)).toBe(whole);
  expect(turnReply(turn, {}, "Live", true)).toBe("Live");
  expect(turnReply(turn, {}, "Live", false)).toBeUndefined();
  expect(turnReply({ ...turn, status: "done" }, {}, "Live", true)).toBeUndefined();
  expect(turnReply(turn, {}, undefined, true)).toBeUndefined();
});

describe("api: fetchTurnDetails", () => {
  test("reads the session's /replies; fields an older server leaves out are empty", async () => {
    const urls: string[] = [];
    const old = async (url: string) => (urls.push(url), new Response(JSON.stringify({ replies: { p: "hi" } }), { status: 200 }));
    expect(await fetchTurnDetails("a/b", old)).toEqual({ replies: { p: "hi" }, said: {}, errors: {}, agents: {} });
    expect(urls).toEqual(["/api/sessions/a%2Fb/replies"]);
  });
});

describe("tool helpers", () => {
  test("kinds", () => {
    expect(["Bash", "mcp__a__b", "Edit", "Grep", "WebSearch", "Task", "Skill", "TodoWrite"].map(toolKind)).toEqual(["shell", "mcp", "files", "files", "web", "agents", "agents", "other"]);
  });
  test("names and summaries", () => {
    expect(toolName("Read")).toBe("Read");
    expect(toolName("mcp__plugin_x__do_it")).toBe("plugin_x · do_it");
    expect(stepSummary({ file_path: "/a/b.ts", content: "x" })).toBe("/a/b.ts");
    expect(stepSummary({ other: "  first  value " })).toBe("first value");
    expect(stepSummary(undefined)).toBe("");
    expect(stepSummary({ n: 1 })).toBe("");
  });
  test("durations", () => {
    expect(duration(ts(0), undefined)).toBeUndefined();
    expect(duration(ts(5), ts(0))).toBeUndefined();
    expect(duration(ts(0), new Date(Date.parse(ts(0)) + 850).toISOString())).toBe("850 ms");
    expect(duration(ts(0), ts(59))).toBe("59 s");
    expect(duration("2026-11-29T10:00:00.000Z", "2026-11-29T10:03:04.000Z")).toBe("3 min 4 s");
    expect(duration("2026-11-29T10:00:00.000Z", "2026-11-29T10:02:00.000Z")).toBe("2 min");
  });
});

test("commands, notes and blocked transcript failures form completed turns", () => {
  const events = [
    ev("UserPromptSubmit", 0, { prompt_id: "cmd", prompt: "/model", command: true }),
    ev("LocalCommandOutput", 1, { prompt_id: "cmd", output: "Changed" }),
    ev("UserPromptSubmit", 2, { prompt_id: "pending", prompt: "/effort", command: true }),
    prompt("next", 3, "go"),
    ev("Recap", 4, { prompt_id: "next", message: "A recap" }),
    ev("Note", 5, { prompt_id: "next", message: "Interrupted" }),
    pre("next", 6, "Bash", {}, "blocked"),
    ev("PostToolUseFailure", 7, { prompt_id: "next", tool_use_id: "blocked", blocked: true, error: "Denied" }),
  ];
  const [next, pending, cmd] = buildTurns(events, true);
  expect(cmd).toMatchObject({ status: "done", reply: "Changed", endedAt: ts(1) });
  expect(pending!.status).toBe("done");
  expect(next!.steps.map((s) => [s.status, s.summary, s.error])).toEqual([
    ["note", "While you were away: A recap", undefined],
    ["note", "Interrupted", undefined],
    ["blocked", "", "Denied"],
  ]);
});
