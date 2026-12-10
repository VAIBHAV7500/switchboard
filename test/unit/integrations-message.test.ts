import { describe, expect, test } from "bun:test";
import type { Approval, DecidedVia } from "../../src/core/types";
import { decodeAction, encodeAction, INPUT_MAX, LABEL_MAX, renderRequest, renderSettled, startProgress, step, stepOther, TEXT_MAX, type PressAction } from "../../src/server/integrations/message";
import { toolPreview } from "../../src/server/integrations/preview";
import { session } from "../helpers";

const ID = "0123456789abcdef";
const opts = { timeText: () => "14:32" };

const approval = (over: Partial<Approval> = {}): Approval => ({
  id: ID,
  sessionId: "sess-0001",
  toolName: "Bash",
  summary: "Bash: npm test",
  input: { command: "npm test", description: "Run the tests" },
  createdAt: "2026-11-29T10:00:00.000Z",
  waitUntil: "2026-11-29T10:10:00.000Z",
  ...over,
});

const question = (questions: unknown[]): Approval => approval({ toolName: "AskUserQuestion", summary: "AskUserQuestion", input: { questions } });
const single = { question: "Which database?", header: "DB", multiSelect: false, options: [{ label: "Postgres", description: "Relational" }, { label: "SQLite" }] };
const multi = { question: "Which checks?", multiSelect: true, options: [{ label: "Lint" }, { label: "Types" }, { label: "Tests" }] };
const labels = (rows: { label: string }[][]) => rows.map((r) => r.map((b) => b.label));

describe("button data", () => {
  test("every action round-trips and fits Telegram's 64 bytes", () => {
    const actions: PressAction[] = [{ kind: "allow" }, { kind: "deny" }, { kind: "pick", q: 0, o: 3 }, { kind: "pick", q: 12, o: 34 }, { kind: "done", q: 2 }, { kind: "text", q: 1 }, { kind: "suggestion", index: 3 }, { kind: "plan-approve" }, { kind: "plan-accept-edits" }, { kind: "plan-deny" }, { kind: "note" }];
    for (const action of actions) {
      const data = encodeAction(ID, action);
      expect(new TextEncoder().encode(data).length).toBeLessThanOrEqual(64);
      expect(decodeAction(data)).toEqual({ id: ID, action });
    }
  });

  test("anything else is not Switchboard's", () => {
    for (const data of ["", "sb:0123:a", `sb:${ID}:z`, `sb:${ID}:o1`, `xx:${ID}:a`, `sb:${ID.toUpperCase()}:a`, `sb:${ID}:a:extra`]) expect(decodeAction(data)).toBeUndefined();
  });
});

describe("a permission request", () => {
  test("plan reviews show readable plan text without buttons", () => {
    const m = renderRequest(approval({ toolName: "ExitPlanMode", input: { plan: "# Plan\n" + "x".repeat(2000) } }), session({ project: "repo-a" }), undefined, undefined, opts);
    expect(m.text).toContain("📝 Plan review · repo-a");
    expect(m.text).toContain("Plan");
    expect(m.text).toContain("Answer it on the dashboard or in the terminal.");
    expect(m.text.match(/x+/)?.[0].length).toBeLessThanOrEqual(INPUT_MAX);
    expect(m.rows).toEqual([]);
  });
  test("plan reviews retain ordered list numbers", () => {
    const m = renderRequest(approval({ toolName: "ExitPlanMode", caps: ["plan"], input: { plan: "1. Add a guard\n2. [x] Run tests\n- Review" } }), undefined, undefined, undefined, opts);
    expect(m.text).toContain("1. Add a guard\n2. Run tests\n• Review");
  });
  test("capable plan reviews offer controls only when the full plan fits", () => {
    const plan = (text: string) => approval({ toolName: "ExitPlanMode", caps: ["plan", "deny_message"], input: { plan: text } });
    const short = renderRequest(plan("x".repeat(2400)), undefined, undefined, undefined, { ...opts, textAllowed: true });
    expect(short.text).toContain("x".repeat(2400));
    expect(short.rows.flat().map((b) => decodeAction(b.data)?.action.kind)).toEqual(["plan-approve", "plan-accept-edits", "plan-deny", "note"]);
    const long = renderRequest(plan("x".repeat(2401)), undefined, undefined, undefined, opts);
    expect(long.rows.flat().map((b) => decodeAction(b.data)?.action.kind)).toEqual(["plan-deny"]);
    expect(long.text.match(/x+/)?.[0].length).toBeLessThanOrEqual(INPUT_MAX);
  });

  test("permission suggestions are shown in full before offering session rules", () => {
    const a = approval({ caps: ["permissions", "deny_message"], suggestions: [{ type: "addRules", behavior: "allow", destination: "projectSettings", rules: [{ toolName: "Bash", ruleContent: "npm test:*" }] }] });
    const m = renderRequest(a, undefined, undefined, undefined, { ...opts, textAllowed: true });
    expect(m.text).toContain("Bash(npm test:*)");
    expect(m.text.indexOf("Always allow for this session:")).toBeGreaterThan(m.text.indexOf("npm test"));
    expect(m.text.indexOf("Always allow for this session:")).toBeLessThan(m.text.indexOf("Answer by 14:32"));
    expect(m.rows.flat().map((b) => decodeAction(b.data)?.action.kind)).toEqual(["allow", "deny", "suggestion", "note"]);
  });

  test("plan approval is suppressed when its header would truncate it, and dropped plans can be denied", () => {
    const a = approval({ toolName: "ExitPlanMode", caps: ["plan"], input: { plan: "x".repeat(2400) } });
    const m = renderRequest(a, session({ project: "p".repeat(700) }), undefined, undefined, opts);
    expect(m.rows.flat().map((b) => decodeAction(b.data)?.action.kind)).toEqual(["plan-deny"]);
    expect(m.text).toContain("The plan is too long to show in full here");
    const dropped = renderRequest({ ...a, inputDropped: true, input: null }, undefined, undefined, undefined, opts);
    expect(dropped.rows.flat().map((b) => decodeAction(b.data)?.action.kind)).toEqual(["plan-deny"]);
  });

  test("names the session, the tool and its input, the deadline, and offers Approve and Deny", () => {
    const m = renderRequest(approval(), session({ project: "repo-a", customTitle: "Fix login" }), undefined, undefined, opts);
    expect(m.text).toContain("Needs approval · repo-a: Fix login");
    expect(m.text).toContain("Bash: npm test");
    expect(m.text).toContain("npm test");
    expect(m.text).toContain("Answer by 14:32");
    expect(labels(m.rows)).toEqual([["Approve", "Deny"]]);
    expect(m.rows[0]?.map((b) => decodeAction(b.data)?.action.kind)).toEqual(["allow", "deny"]);
  });

  test("a session known only by its folder, or not known at all, still reads well", () => {
    expect(renderRequest(approval(), session({ project: "repo-a" }), undefined, undefined, opts).text).toContain("Needs approval · repo-a\n");
    expect(renderRequest(approval(), undefined, undefined, undefined, opts).text).toContain("Needs approval · a Claude session");
  });

  test("invisible characters are shown, so the command read is the command run", () => {
    const m = renderRequest(approval({ input: { command: "rm -rf ./build‮" } }), undefined, undefined, undefined, opts);
    expect(m.text).toContain("⟨U+202E⟩");
    expect(m.text).not.toContain("‮");
  });

  test("a long input is shortened and says so; the whole message stays within both apps' limits", () => {
    const m = renderRequest(approval({ input: { content: "x".repeat(10_000) } }), undefined, undefined, undefined, opts);
    expect(m.text).toContain("Too long to show here: answer it in the dashboard or the terminal");
    expect(m.rows).toEqual([]);
    expect(m.text.length).toBeLessThanOrEqual(TEXT_MAX);
    expect(m.text.match(/x+/)?.[0].length).toBeLessThanOrEqual(INPUT_MAX);
  });

  test("a request too large to show has no buttons and points to the terminal", () => {
    const m = renderRequest(approval({ inputDropped: true, input: null }), undefined, undefined, undefined, opts);
    expect(m.rows).toEqual([]);
    expect(m.text).toContain("answer it in the terminal");
  });

  test("a note (a press that failed) is added at the end", () => {
    expect(renderRequest(approval(), undefined, undefined, "Couldn’t answer: too late", opts).text).toEndWith("⚠️ Couldn’t answer: too late");
  });
});

describe("tool previews", () => {
  test("specialized tools retain extra fields and mark code", () => {
    expect(toolPreview("Bash", { command: "echo hi", description: "Say hi", timeout: 5 })).toEqual([{ text: "echo hi", code: true }, { text: "Say hi" }, { text: "timeout: 5" }]);
    expect(toolPreview("Write", { file_path: "a", content: "hello\nworld", extra: { x: 1 } })).toEqual([{ text: "a" }, { text: "hello\nworld", code: true }, { text: 'extra: {"x":1}' }]);
    expect(toolPreview("Edit", { file_path: "a", old_string: "one\ntwo", new_string: "three", replace_all: true, extra: 2 })).toEqual([{ text: "a" }, { text: "- one\n- two\n+ three", code: true }, { text: "replace_all: true" }, { text: "extra: 2" }]);
    expect(toolPreview("MultiEdit", { file_path: "a", edits: [{ old_string: "a", new_string: "b" }, { old_string: "c", new_string: "d", replace_all: true }] }).map((l) => l.text)).toEqual(["a", "- a\n+ b", "- c\n+ d", "replace_all: true"]);
  });
  test("malformed specialized fields fall back to generic output and reveal invisible characters", () => {
    expect(toolPreview("Bash", { command: 42, extra: "x‮" })).toEqual([{ text: "command: 42" }, { text: "extra: x⟨U+202E⟩" }]);
    expect(toolPreview("MultiEdit", { edits: [{ old_string: "x" }] })[0]?.text).toContain('edits: [{"old_string":"x"}]');
    expect(toolPreview("Other", { body: "a\nb" })).toEqual([{ text: "body:" }, { text: "a\nb", code: true }]);
  });
  test("unexpected keys and string values remain visible across tools", () => {
    for (const tool of ["Bash", "Edit", "MultiEdit", "Write", "mcp__example"]) {
      const input = { extra_one: "value\u202eone", extra_two: "value two", nested: { child: "nested value" } };
      const text = toolPreview(tool, input).map((line) => line.text).join("\n");
      for (const value of ["extra_one", "extra_two", "nested", "child", "value⟨U+202E⟩one", "value two", "nested value"]) expect(text).toContain(value);
    }
  });
  test("adds narration and an accurately abbreviated working directory", () => {
    const s = session({ cwd: "/home/me/repo", gitBranch: "main", narration: "**Checking** the issue" });
    const m = renderRequest(approval(), s, undefined, undefined, { ...opts, home: "/home/me" });
    expect(m.text).toContain("Why: Checking the issue\nIn ~/repo · main\n\nAnswer by");
    expect(renderRequest(approval(), { ...s, cwd: "/home/me-other" }, undefined, undefined, { ...opts, home: "/home/me" }).text).toContain("In /home/me-other · main");
    expect(m.marks?.some((mark) => mark.kind === "code" && m.text.slice(mark.offset, mark.offset + mark.length) === "npm test")).toBe(true);
  });
});

describe("Claude's questions", () => {
  test("one question: its options as buttons (described in the text), and Decline", () => {
    const m = renderRequest(question([single]), undefined, undefined, undefined, opts);
    expect(m.text).toContain("Claude is asking");
    expect(m.text).toContain("Which database?");
    expect(m.text).toContain("• Postgres — Relational");
    expect(m.text).toContain("Pick one.");
    expect(m.text).not.toContain("Question 1 of");
    expect(labels(m.rows)).toEqual([["Postgres"], ["SQLite"], ["Decline"]]);
    expect(decodeAction(m.rows[1]![0]!.data)?.action).toEqual({ kind: "pick", q: 0, o: 1 });
    expect(decodeAction(m.rows[2]![0]!.data)?.action).toEqual({ kind: "deny" });
  });

  test("Other is available only when text replies are allowed", () => {
    const m = renderRequest(question([single]), undefined, undefined, undefined, { ...opts, textAllowed: true });
    expect(m.rows.flat().map((b) => decodeAction(b.data)?.action)).toContainEqual({ kind: "text", q: 0 });
  });

  test("several questions are asked one at a time, with the answers so far", () => {
    const q = question([single, multi]);
    expect(renderRequest(q, undefined, undefined, undefined, opts).text).toContain("Question 1 of 2 · DB");
    const second = renderRequest(q, undefined, { current: 1, picked: [[0], [2]] }, undefined, opts);
    expect(second.text).toContain("✓ Which database? → Postgres");
    expect(second.text).toContain("Question 2 of 2");
    expect(second.text).toContain("Pick any, then Done.");
    expect(labels(second.rows)).toEqual([["Lint"], ["Types"], ["✓ Tests"], ["Done", "Decline"]]);
  });

  test.each([2, 3])("long inputs with %i questions still offer question buttons", (count) => {
    const questions = Array.from({ length: count }, (_, i) => ({
      question: `Question ${i + 1}?`,
      options: [{ label: "Yes", description: "Details ".repeat(100) }, { label: "No" }],
    }));
    const m = renderRequest(question(questions), undefined, undefined, undefined, opts);
    expect(m.text).toContain(`Question 1 of ${count}`);
    expect(labels(m.rows)).toEqual([["Yes"], ["No"], ["Decline"]]);
  });

  test("long option labels are clipped to Slack's button limit", () => {
    const m = renderRequest(question([{ question: "Q?", multiSelect: false, options: [{ label: "y".repeat(200) }] }]), undefined, undefined, undefined, opts);
    expect(m.rows[0]![0]!.label.length).toBe(LABEL_MAX);
  });

  test("unreadable questions, or two with the same text, go to the terminal", () => {
    for (const q of [question([{ question: "Q?" }]), question([single, single])]) {
      const m = renderRequest(q, undefined, undefined, undefined, opts);
      expect(m.rows).toEqual([]);
      expect(m.text).toContain("answer it in the terminal");
    }
  });
});

describe("stepping through questions", () => {
  const qs = [
    { question: "A?", multiSelect: false, options: [{ label: "a1" }, { label: "a2" }] },
    { question: "B?", multiSelect: true, options: [{ label: "b1" }, { label: "b2" }, { label: "b3" }] },
  ];

  test("a single-choice pick moves on; multi-choice picks toggle until Done, which gives the answers in option order", () => {
    let p = startProgress(qs);
    let r = step(qs, p, { kind: "pick", q: 0, o: 1 });
    expect(r).toEqual({ ok: true, progress: { current: 1, picked: [[1], []] } });
    if (!r.ok) throw new Error();
    p = r.progress;
    for (const o of [2, 0, 1, 1]) {
      r = step(qs, p, { kind: "pick", q: 1, o });
      if (!r.ok) throw new Error();
      p = r.progress;
    }
    expect(p).toEqual({ current: 1, picked: [[1], [2, 0]] });
    expect(step(qs, p, { kind: "done", q: 1 })).toEqual({ ok: true, progress: { current: 2, picked: [[1], [2, 0]] }, answers: ["a2", "b1, b3"] });
  });

  test("the last single-choice question yields the answers at once", () => {
    const one = [qs[0]!];
    expect(step(one, startProgress(one), { kind: "pick", q: 0, o: 0 })).toMatchObject({ ok: true, answers: ["a1"] });
  });

  test("Done with nothing picked, an old or future question, or an unknown option is refused with a reason", () => {
    const p = { current: 1, picked: [[0], []] };
    expect(step(qs, p, { kind: "done", q: 1 })).toEqual({ ok: false, note: "Pick at least one option." });
    expect(step(qs, p, { kind: "pick", q: 0, o: 0 })).toEqual({ ok: false, note: "That question is already answered." });
    expect(step(qs, startProgress(qs), { kind: "pick", q: 1, o: 0 })).toEqual({ ok: false, note: "Answer the earlier question first." });
    expect(step(qs, p, { kind: "pick", q: 1, o: 9 })).toEqual({ ok: false, note: "That option is gone." });
    expect(step(qs, startProgress(qs), { kind: "done", q: 0 })).toEqual({ ok: false, note: "Pick at least one option." });
  });

  test("typed Other preserves earlier answers and respects the combined answer limit", () => {
    const first = stepOther(qs, startProgress(qs), 0, "custom");
    if (!first.ok) throw new Error();
    const picked = step(qs, first.progress, { kind: "pick", q: 1, o: 0 });
    if (!picked.ok) throw new Error();
    expect(stepOther(qs, picked.progress, 1, "extra")).toMatchObject({ ok: true, answers: ["custom", "b1, extra"] });
    expect(stepOther(qs, picked.progress, 1, "x".repeat(1000))).toMatchObject({ ok: false });
    expect(stepOther(qs, picked.progress, 0, "old")).toMatchObject({ ok: false });
  });

  test("the input isn't changed", () => {
    const p = startProgress(qs);
    step(qs, p, { kind: "pick", q: 0, o: 0 });
    expect(p).toEqual({ current: 0, picked: [[], []] });
  });
});

describe("a settled request", () => {
  const cases: [DecidedVia, Approval["outcome"], string][] = [
    ["web", "allow", "✅ Approved on the dashboard."],
    ["web", "deny", "⛔ Denied on the dashboard."],
    ["telegram", "allow", "✅ Approved from Telegram."],
    ["slack", "deny", "⛔ Denied from Slack."],
    ["terminal", undefined, "Answered in the terminal."],
    ["ended", undefined, "The session ended before an answer."],
    ["expired", undefined, "No longer waiting here: answer it in the terminal."],
  ];
  test.each(cases)("settled via %s (%s) says so, without buttons", (via, outcome, line) => {
    const m = renderSettled(approval({ decidedVia: via, ...(outcome ? { outcome } : {}) }), undefined);
    expect(m.text).toContain("Bash: npm test");
    expect(m.text).toEndWith(line);
    expect(m.rows).toEqual([]);
  });

  test("chat decisions describe the specific outcome", () => {
    expect(renderSettled(approval({ decidedVia: "telegram", outcome: "deny", decisionDetail: { message: "no" } }), undefined).text).toEndWith("⛔ Denied from Telegram, with a note.");
    const plan = approval({ toolName: "ExitPlanMode", decidedVia: "slack", outcome: "allow", decisionDetail: { mode: "acceptEdits" } });
    expect(renderSettled(plan, undefined).text).toEndWith("✅ Plan approved from Slack (edits auto-accepted).");
    expect(renderSettled({ ...plan, outcome: "deny" }, undefined).text).toEndWith("↩ Sent back to planning from Slack.");
  });

  test("typed answers reveal invisible characters when echoed", () => {
    const q = question([single, multi]);
    expect(renderRequest(q, undefined, { current: 1, picked: [[], []], others: ["hi\u202e"] }, undefined, opts).text).toContain("hi⟨U+202E⟩");
    expect(renderSettled({ ...q, decidedVia: "telegram", outcome: "answered", decisionDetail: { answers: ["hi\u202e", "Lint"] } }, undefined).text).toContain("hi⟨U+202E⟩");
  });

  test("answered questions list the answers given", () => {
    const m = renderSettled({ ...question([single, multi]), decidedVia: "telegram", outcome: "answered" }, undefined, ["SQLite", "Lint, Tests"]);
    expect(m.text).toContain("✓ Which database? → SQLite");
    expect(m.text).toContain("✓ Which checks? → Lint, Tests");
    expect(m.text).toEndWith("✅ Answered from Telegram.");
  });
});

test("hidden plan characters suppress chat approval and explain where to review", () => {
  const message = renderRequest(approval({ toolName: "ExitPlanMode", caps: ["plan", "deny_message"], input: { plan: "a\u200bb" } }), undefined, undefined, undefined, { textAllowed: true });
  expect(message.text).toContain("It contains hidden characters: review it on the dashboard or in the terminal.");
  expect(message.rows.flat().map((button) => button.label)).toEqual(["Keep planning", "Keep planning with a note…"]);
});
