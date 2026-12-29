import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { truncateStrings } from "../../plugin-marketplace/sb/scripts/sb-hook";
import type { SaidText } from "../../src/core/types";
import { canRetryTurns, DETAILS_REFRESH_MS, detailsPoll, refetchDelay } from "../../web/components/session/ActivitySection";
import { replyToggleLabel, retryMessage, TurnsBlock, TurnSteps } from "../../web/components/session/TurnsBlock";
import { parsePatch } from "../../web/lib/diff";
import { retryText, type Step, type Turn } from "../../web/lib/turns";

const turn = (over: Partial<Turn> = {}): Turn => ({ id: "t1", prompt: "fix it", startedAt: "2026-11-29T10:00:00.000Z", endedAt: "2026-11-29T10:01:00.000Z", status: "done", steps: [], ...over }) as Turn;
const render = (turns: Turn[], replies: Record<string, string> = {}, liveMessage?: string, said: Record<string, SaidText[]> = {}, agents: Record<string, string> = {}) =>
  renderToStaticMarkup(<TurnsBlock turns={turns} details={{ replies, said, agents }} liveMessage={liveMessage} canLoadMore={false} />);
const step = (key: string, extra: Partial<Step> = {}): Step => ({ key, kind: "files", name: "Read", summary: `/src/${key}.ts`, status: "ok", startedAt: "2026-11-29T10:00:01.000Z", ...extra });
/** True when every snippet is in the markup, in this order. */
const inOrder = (html: string, ...snippets: string[]) => snippets.map((s) => html.indexOf(s)).every((i, n, all) => i >= 0 && (n === 0 || i > all[n - 1]!));
const afterAccordion = (html: string) => html.slice(html.indexOf("</details>"));

test("turns appear oldest first, with only the newest initially open and Show older before them", () => {
  const html = renderToStaticMarkup(<TurnsBlock turns={[turn({ id: "new", prompt: "Newest" }), turn({ id: "old", prompt: "Oldest" })]} details={{ replies: {}, said: {}, agents: {} }} canLoadMore onMore={() => {}} />);
  expect(inOrder(html, "data-more-events", 'data-turn="old"', 'data-turn="new"')).toBe(true);
  expect(html).toMatch(/data-turn="old"[^>]*><details class="group">/);
  expect(html).toMatch(/data-turn="new"[^>]*><details class="group" open="">/);
});

describe("turn output is visible without opening the turn", () => {
  test("reply headings use the harness label for completed and running turns", () => {
    for (const [label, status, expected] of [["Claude", "done", "Claude replied"], ["Codex", "done", "Codex replied"], ["Claude", "running", "Claude, so far"], ["Codex", "running", "Codex, so far"]] as const) {
      const html = renderToStaticMarkup(<TurnsBlock label={label} turns={[turn({ status })]} details={{ replies: { t1: "Result" }, said: {}, agents: {} }} canLoadMore={false} />);
      expect(html).toContain(expected);
    }
  });

  test("slash-command output is labeled Output for completed and running turns", () => {
    for (const status of ["done", "running"] as const) {
      const html = render([turn({ origin: "command", status })], { t1: "Command result" });
      expect(html).toContain(">Output</h4>");
      expect(html).toContain("Command result");
      expect(html).not.toContain("Claude replied");
      expect(html).not.toContain("Claude, so far");
    }
  });
  test("the reply renders outside the collapsed accordion, clamped", () => {
    const html = render([turn({ id: "new" }), turn()], { t1: "All **fixed**." });
    expect(afterAccordion(html)).toContain("data-turn-reply");
    expect(afterAccordion(html)).toContain("<strong>fixed</strong>");
    expect(html).toMatch(/data-turn-reply="true" class="max-h-24 overflow-hidden/);
    expect(html).toContain("Claude replied");
  });

  test("a running turn shows Claude's live message as its output so far", () => {
    const html = render([turn({ status: "running", endedAt: undefined })], {}, "Reading files…");
    expect(afterAccordion(html)).toContain("Reading files…");
    expect(html).toContain("Claude, so far");
  });

  test("a reply carried on the turn wins over the fetched one", () => {
    expect(render([turn({ reply: "from turn" } as Partial<Turn>)], { t1: "fetched" })).toContain("from turn");
  });

  test("a reply the hook cut shows whole from the transcript, so Read more reveals all of it", () => {
    const whole = `${"Why not one gateway. ".repeat(150)}Next steps: review the spec.`;
    const html = render([turn({ reply: truncateStrings(whole) as string } as Partial<Turn>)], { t1: whole });
    expect(html).toContain("Next steps: review the spec.");
    expect(html).not.toMatch(/…\[\+\d+ chars\]/);
  });

  test("no reply section when the turn has no output", () => {
    expect(render([turn()])).not.toContain("data-turn-reply");
  });
});

describe("Read more on a faded reply", () => {
  test("offered when a collapsed turn's reply is cut off", () => {
    expect(replyToggleLabel(false, false, true)).toBe("Read more");
  });
  test("becomes Show less once the reply is expanded", () => {
    expect(replyToggleLabel(false, true, false)).toBe("Show less");
    expect(replyToggleLabel(false, true, true)).toBe("Show less");
  });
  test("hidden when a short reply fits, or when the turn is open (the reply is already in full)", () => {
    expect(replyToggleLabel(false, false, false)).toBeUndefined();
    expect(replyToggleLabel(true, false, true)).toBeUndefined();
    expect(replyToggleLabel(true, true, true)).toBeUndefined();
  });
  test("before the reply is measured, no button and the reply starts faded", () => {
    const html = render([turn({ id: "new" }), turn()], { t1: "a\n\nb\n\nc\n\nd\n\ne\n\nf" });
    expect(html).not.toContain("data-reply-toggle");
    expect(html).toContain("max-h-24 overflow-hidden");
  });
});

describe("an opened turn reads as it happened", () => {
  test("screen-reader narration names the harness for timeline text", () => {
    for (const label of ["Claude", "Codex"]) {
      const html = renderToStaticMarkup(<TurnSteps label={label} steps={[step("a")]} filtered={false} agents={{}} said={[{ text: "Checking files.", before: "a" }]} />);
      expect(html).toContain(`${label} wrote:`);
    }
  });

  test("Claude's text sits between the calls it led into, as prose, cut to a few lines; the reply shows once, under the turn", () => {
    const said = { t1: [{ text: "Checking the **config** first.", before: "a" }, { text: "Now the fix.", before: "b" }, { text: "All fixed." }] };
    const html = render([turn({ steps: [step("a"), step("b")] })], { t1: "All fixed." }, undefined, said);
    expect(inOrder(html, "Checking the <strong>config</strong> first.", "/src/a.ts", "Now the fix.", "/src/b.ts")).toBe(true);
    expect(html.match(/All fixed\./g)).toHaveLength(1);
    expect(html).toMatch(/data-said="true"/);
    expect(html).toContain("max-h-16 overflow-hidden");
    // Inside the turn's accordion (the last </details>), so a closed turn looks as before; the reply comes after it.
    expect(html.indexOf("Now the fix.")).toBeLessThan(html.lastIndexOf("</details>"));
    expect(html.indexOf("All fixed.")).toBeGreaterThan(html.lastIndexOf("</details>"));
  });

  test("an Agent call holds its subagent's calls and says how many", () => {
    const steps = [step("call", { kind: "agents", name: "Agent", summary: "Find the config" }), step("s1", { agentId: "a1", agentType: "Explore" }), step("s2", { agentId: "a1", agentType: "Explore" })];
    const html = render([turn({ steps })], {}, undefined, {}, { a1: "call" });
    expect(html).toContain("2 steps ·");
    expect(inOrder(html, "Find the config", "Subagent steps (2)", "/src/s1.ts", "/src/s2.ts")).toBe(true);
  });

  test("an inner row's arrow turns only with its own row, not with the Agent call around it", () => {
    const html = render([turn({ steps: [step("a")] })]);
    expect(html).toContain("[details[open]&gt;summary_&amp;]:rotate-90");
    expect(html).not.toContain("group-open/step");
  });

  test("a blocked call says so and why, without alarm colours, and the turn counts it", () => {
    const html = render([turn({ steps: [step("a", { status: "blocked", error: "PreToolUse:Edit hook error: read the file first", input: '{ "file_path": "/a" }' })] })]);
    expect(html).toContain('data-step-status="blocked"');
    expect(html).toContain(">Blocked<");
    // The reason comes before the (often long) input: the call never ran.
    expect(inOrder(html, "Why it was blocked", "PreToolUse:Edit hook error: read the file first", ">Input<")).toBe(true);
    expect(html).toContain("1 blocked");
    expect(html).not.toContain("bg-attention-soft");
  });

  test("a call that failed with no hook result shows the error as an error", () => {
    const html = render([turn({ steps: [step("a", { status: "failed", error: "Exit code 1", input: "make" })] })]);
    expect(inOrder(html, ">Input<", ">Error<", "Exit code 1")).toBe(true);
    expect(html).toContain("1 failed");
  });
});

describe("a file edit shows its change as a diff", () => {
  const patch = parsePatch("@@ -139,3 +139,3 @@\n   </Choices>\n-  <p>\n+  <ErrorText>\n@@ -1200,1 +1200,2 @@\n x\n+y\n… (cut at 4000 characters)")!;
  const edit = (extra: Partial<Step> = {}) => step("e", { name: "Edit", summary: "/src/GroupDialog.tsx", input: '{\n  "old_string": "  <p>"\n}', output: "@@ -139,3 …", diff: patch, ...extra });

  test("once it ran: Changes, lines marked removed or added in words and signs, numbered in the edited file; no JSON input or output", () => {
    const html = render([turn({ steps: [edit()] })]);
    expect(inOrder(html, ">Changes<", 'data-diff-line="ctx"', "&lt;/Choices&gt;", 'data-diff-line="del"', "Removed: ", "  &lt;p&gt;", 'data-diff-line="add"', "Added: ", "  &lt;ErrorText&gt;")).toBe(true);
    expect(html).toContain(">139<");
    expect(html).toContain(">1201<");
    expect(html).toContain("width:4ch");
    expect(html).toMatch(/<span aria-hidden="true"[^>]*>−<\/span>/);
    expect(html).not.toContain(">Input<");
    expect(html).not.toContain(">Output<");
    expect(html).not.toContain("old_string");
    expect(html).not.toContain("No output recorded");
  });

  test("hunks are kept apart, and the note that the output was cut shows after them", () => {
    const html = render([turn({ steps: [edit()] })]);
    expect(html.match(/data-diff-hunk/g)).toHaveLength(2);
    expect(inOrder(html, ">139<", ">1201<", "… (cut at 4000 characters)")).toBe(true);
  });

  test("before it ran, or when it failed, it is only the proposed change; a failure's error follows it", () => {
    expect(render([turn({ steps: [edit({ status: "running", output: undefined })] })])).toContain(">Proposed change<");
    const failed = render([turn({ steps: [edit({ status: "failed", output: undefined, error: "String to replace not found" })] })]);
    expect(inOrder(failed, ">Proposed change<", ">Error<", "String to replace not found")).toBe(true);
    expect(failed).not.toContain(">Changes<");
  });

  test("blocked: why first, then what it would have changed", () => {
    const html = render([turn({ steps: [edit({ status: "blocked", output: undefined, error: "read the file first" })] })]);
    expect(inOrder(html, "Why it was blocked", "read the file first", ">Proposed change<")).toBe(true);
  });

  test("a diff made from the input has no line numbers, so no number column", () => {
    const html = render([turn({ steps: [edit({ diff: { hunks: [[{ type: "del", text: "a" }, { type: "add", text: "b" }]] } })] })]);
    expect(html).toContain('data-diff-line="del"');
    expect(html).not.toContain("ch\"");
    expect(html).not.toContain("tabular-nums select-none");
  });

  test("any other call keeps its input and output", () => {
    const html = render([turn({ steps: [step("b", { kind: "shell", name: "Bash", input: "git diff", output: "@@ -1 +1 @@" })] })]);
    expect(inOrder(html, ">Command<", "git diff", ">Output<", "@@ -1 +1 @@")).toBe(true);
    expect(html).not.toContain("data-diff");
  });
});

describe("every other call shows in its tool's own form", () => {
  const call = (name: string, kind: Step["kind"], args: unknown, output?: unknown, extra: Partial<Step> = {}) =>
    step("c", { name, kind, args, input: JSON.stringify(args), output: output === undefined ? undefined : typeof output === "string" ? output : JSON.stringify(output), ...extra });
  const one = (s: Step, agents: Record<string, string> = {}) => render([turn({ steps: [s] })], {}, undefined, {}, agents);

  test("Bash: Claude's description, then the command after a prompt sign screen readers skip, then what it printed", () => {
    const html = one(call("Bash", "shell", { command: "git status", description: "Show working tree status" }, "On branch main"));
    expect(inOrder(html, "data-command-description", "Show working tree status", ">Command<", "git status", ">Output<", "On branch main")).toBe(true);
    expect(html).toMatch(/<span aria-hidden="true"[^>]*>\$ <\/span>git status/);
    expect(html).not.toContain("&quot;description&quot;");
  });

  test("Bash in the background, with nothing printed: says so instead of No output recorded", () => {
    const html = one(call("Bash", "shell", { command: "bun dev", run_in_background: true }));
    expect(html).toContain("It runs in the background");
    expect(html).not.toContain("No output recorded");
  });

  test("Read: the path, then each line numbered from where the read began, and the range; no JSON", () => {
    const html = one(call("Read", "files", { file_path: "/p/a.ts", offset: 150 }, { type: "text", file: { filePath: "/p/a.ts", content: "const a = 1;\nconst b = 2;", startLine: 150, numLines: 2, totalLines: 400 } }));
    expect(inOrder(html, ">File<", "/p/a.ts", "Lines 150–151 of 400", ">150<", "const a = 1;", ">151<", "const b = 2;")).toBe(true);
    expect(html).toContain("width:3ch");
    expect(html).not.toContain("filePath");
    const shortened = one(call("Read", "files", { file_path: "/p/a.ts" }, { type: "text", file: { content: "a\nb…[+3776 chars]", startLine: 1, numLines: 184, totalLines: 184 } }));
    expect(inOrder(shortened, "Lines 1–184 of 184", ">2<", "Only the first 2 lines were kept; 3,776 more characters weren’t.")).toBe(true);
  });

  test("Grep: the pattern's matches are marked in each line", () => {
    const html = one(call("Grep", "files", { pattern: "TODO", output_mode: "content" }, { mode: "content", content: "/p/src/a.ts:12:// TODO: x\n/p/src/b.ts:3:TODO" }));
    expect(inOrder(html, ">Pattern<", "TODO", "output_mode=content", ">Matches<", "in /p/src", "a.ts:12:// ", "<mark", ">TODO</mark>", ": x", "b.ts:3:")).toBe(true);
    expect(html).not.toContain("/p/src/a.ts:12");
  });

  test("Glob: how many files, the folder they share, each file's name after its muted folder", () => {
    const html = one(call("Glob", "files", { pattern: "**/*.ts" }, { filenames: ["/p/src/a.ts", "/p/src/lib/b.ts"], numFiles: 2 }));
    expect(inOrder(html, "2 files", "in /p/src", "data-files", "a.ts", "lib/</span>b.ts")).toBe(true);
  });

  test("WebFetch and WebSearch: web addresses are links that open in a new tab, out of the page's reach; others are text", () => {
    const fetched = one(call("WebFetch", "web", { url: "https://a.dev/x", prompt: "Quote it" }, { code: 200, codeText: "OK", bytes: 2048, result: "**Quoted**" }));
    expect(inOrder(fetched, ">URL<", 'href="https://a.dev/x"', ">Asked<", "Quote it", ">Answer<", "200 OK · 2 KB", "<strong>Quoted</strong>")).toBe(true);
    expect(fetched).toContain('target="_blank" rel="noreferrer noopener"');
    expect(fetched).toContain("(opens in a new tab)");
    const searched = one(call("WebSearch", "web", { query: "ssf" }, { results: [{ content: [{ title: "Spec", url: "https://openid.net/ssf" }, { title: "Bad", url: "javascript:alert(1)" }] }, "Found **one**."] }));
    expect(inOrder(searched, ">Query<", "ssf", "1 result", 'href="https://openid.net/ssf"', "Spec", ">openid.net<", "<strong>one</strong>")).toBe(true);
    expect(searched).not.toContain("javascript:");
    expect(one(call("WebFetch", "web", { url: "javascript:alert(1)" }))).not.toContain("href=");
  });

  test("Agent: the task, its prompt as prose, the subagent's own steps, then the report", () => {
    const agentCall = call("Agent", "agents", { description: "Review spec", subagent_type: "Explore", prompt: "Read **only**." }, { content: [{ type: "text", text: "## Found" }], totalToolUseCount: 1 }, { key: "ag" });
    const inner = step("in", { agentId: "sub1", agentType: "Explore" });
    const html = render([turn({ steps: [agentCall, inner] })], {}, undefined, {}, { sub1: "ag" });
    expect(inOrder(html, "Review spec", ">Prompt<", "Explore", "<strong>only</strong>", "Subagent steps (1)", "/src/in.ts", ">Report<", "1 tool use", "<h2>Found</h2>")).toBe(true);
  });

  test("AskUserQuestion: each question with its options; the one picked has a check and says chosen, not just a fill", () => {
    const questions = [{ question: "Which route?", header: "Route", options: [{ label: "Direct", description: "Edit myself" }, { label: "Stop" }] }];
    const html = one(call("AskUserQuestion", "other", { questions }, { questions, answers: { "Which route?": "Direct" } }));
    expect(inOrder(html, "Route", "Which route?", 'data-option="chosen"', "Direct", "(chosen)", "Edit myself", 'data-option="other"', "Stop")).toBe(true);
    expect(html).not.toContain("No output recorded");
    expect(html).not.toContain(">Output<");
  });

  test("MCP and other tools: input and output as fields, not JSON; a skill that loaded adds nothing below its input", () => {
    const html = one(call("atlassian · getConfluenceContent", "mcp", { cloudId: "c1", pageId: "42" }, { title: "Architecture", body: "line 1\nline 2" }));
    expect(inOrder(html, ">Input<", "data-fields", ">cloudId<", ">c1<", ">pageId<", ">42<", ">Output<", ">title<", ">Architecture<", ">body<", "line 1\nline 2")).toBe(true);
    expect(html).not.toContain("&quot;cloudId&quot;");
    const skill = one(call("Skill", "agents", { skill: "ccg:verify-change" }, { success: true, commandName: "ccg:verify-change" }));
    expect(skill).toContain(">skill<");
    expect(skill).not.toContain(">Output<");
    expect(skill).not.toContain("No output recorded");
    expect(one(call("ExitPlanMode", "other", {}, undefined))).toContain("No output recorded");
  });
});

describe("TurnSteps", () => {
  test("with a kind filter: a flat list of the matching calls, each subagent call naming its agent; no text, no groups", () => {
    const html = renderToStaticMarkup(<TurnSteps steps={[step("s1", { agentId: "a1", agentType: "Explore" }), step("b")]} filtered agents={{}} said={[{ text: "Hidden while filtering.", before: "b" }]} />);
    expect(inOrder(html, "in Explore", "/src/s1.ts", "/src/b.ts")).toBe(true);
    expect(html).not.toContain("Hidden while filtering.");
    expect(html).not.toContain("data-subagent-group");
  });

  test("unfiltered: a subagent whose Agent call isn't loaded is one closed group, named by its type", () => {
    const html = renderToStaticMarkup(<TurnSteps steps={[step("b"), step("s1", { agentId: "a1", agentType: "Explore", startedAt: "2026-11-29T10:00:02.000Z" })]} filtered={false} agents={{}} />);
    expect(inOrder(html, "/src/b.ts", "data-subagent-group", "Explore", "1 step", "/src/s1.ts")).toBe(true);
    expect(html).not.toContain("<details open");
  });

  test("no calls and no text: No tools used", () => {
    expect(renderToStaticMarkup(<TurnSteps steps={[]} filtered={false} agents={{}} said={[{ text: "Only the reply." }]} reply="Only the reply." />)).toContain("No tools used.");
  });
});

describe("refetchDelay: the transcript is re-read at most every DETAILS_REFRESH_MS", () => {
  test("the first fetch is immediate; a later one waits out the rest of the window", () => {
    expect(refetchDelay(0, 1_000_000)).toBe(0);
    expect(refetchDelay(10_000, 10_500)).toBe(DETAILS_REFRESH_MS - 500);
    expect(refetchDelay(10_000, 10_000 + DETAILS_REFRESH_MS + 1)).toBe(0);
  });
});

test("detailsPoll follows the events array only for a running turn", () => {
  const events: Parameters<typeof detailsPoll>[1] = [];
  expect(detailsPoll("running", events)).toBe(events);
  for (const status of ["done", "waiting", "other", undefined]) expect(detailsPoll(status, events)).toBeUndefined();
});

test("a pasted prompt is summarized and its full text is available in a disclosure", () => {
  const html = render([turn({ prompt: "Please inspect <pasted_content>one\ntwo\nthree</pasted_content> thanks <system-reminder>private reminder content</system-reminder>" })]);
  expect(html).toContain("Please inspect [Pasted text +3 lines] thanks");
  expect(inOrder(html.slice(html.indexOf("You asked")), "You asked", "Please inspect", 'data-pasted="true"', "Pasted text · 3 lines", "one\ntwo\nthree", "thanks")).toBe(true);
  expect(html).not.toContain("private reminder content");
});

test("a subagent report has a named title and a scrollable Markdown disclosure", () => {
  const html = render([turn({ origin: "report", reportFrom: "Researcher", prompt: "## Findings\nAll **done**." })]);
  expect(inOrder(html, "Report from Researcher", "Subagent reported", 'data-report="true"', "Report · 2 lines", 'class="max-h-96 overflow-y-auto"', "<h2>Findings</h2>", "<strong>done</strong>")).toBe(true);
  expect(render([turn({ origin: "report", prompt: "Report" })])).toContain("Subagent report");
});

describe("Copy and Retry on a turn's output", () => {
  const retry = async () => {};
  const withRetry = (turns: Turn[], replies: Record<string, string>) =>
    renderToStaticMarkup(<TurnsBlock turns={turns} details={{ replies, said: {}, agents: {} }} canLoadMore={false} onRetry={retry} />);
  const actions = (html: string) => html.slice(html.indexOf("data-turn-reply-actions"), html.indexOf("data-turn-reply=\"true\""));

  test("a reply has Copy, named for what it copies", () => {
    expect(render([turn()], { t1: "Done." })).toContain('aria-label="Copy the reply"');
  });
  test("a slash command's output copies as output", () => {
    expect(render([turn({ origin: "command", prompt: "/cost" })], { t1: "$0.12" })).toContain('aria-label="Copy the output"');
  });
  test("a running turn's output so far can be copied, but not retried", () => {
    const html = withRetry([turn({ status: "running", endedAt: undefined })], { t1: "Reading files…" });
    expect(html).toContain('aria-label="Copy the reply"');
    expect(html).not.toContain("data-retry-turn");
  });
  test("both sit in the heading row, before the reply, so they show while the reply is cut", () => {
    const html = withRetry([turn({ id: "new" }), turn()], { t1: "Done." });
    expect(actions(html)).toContain("Claude replied");
    expect(actions(html)).toContain('aria-label="Copy the reply"');
    expect(actions(html)).toContain('aria-label="Send this prompt again"');
  });
  test("no output, no actions", () => {
    const html = withRetry([turn()], {});
    expect(html).not.toContain("data-turn-reply-actions");
    expect(html).not.toContain("data-retry-turn");
  });
  test("Retry shows for a finished or interrupted turn when the session can take a message", () => {
    expect(withRetry([turn()], { t1: "Done." })).toContain("data-retry-turn");
    expect(withRetry([turn({ status: "interrupted" })], { t1: "Partly" })).toContain("data-retry-turn");
  });
  test("Retry is left out where the session can't take a message", () => {
    expect(render([turn()], { t1: "Done." })).not.toContain("data-retry-turn");
  });
  test("Retry is left out for turns you didn't write", () => {
    expect(withRetry([turn({ origin: "report", reportFrom: "explorer" })], { t1: "ok" })).not.toContain("data-retry-turn");
    expect(withRetry([turn({ origin: "notification" })], { t1: "ok" })).not.toContain("data-retry-turn");
  });
});

describe("retryText: what Retry sends", () => {
  test("the prompt as written", () => {
    expect(retryText(turn({ prompt: "fix the login bug" }))).toBe("fix the login bug");
  });
  test("a slash command, as typed", () => {
    expect(retryText(turn({ origin: "command", prompt: "/review 12" }))).toBe("/review 12");
  });
  test("internal reminders are left out; pasted text goes back where it was", () => {
    const prompt = "<system-reminder>ignore</system-reminder>look at this:\n<pasted_content id=\"a\">\nline 1\nline 2\n</pasted_content>\nthanks";
    expect(retryText(turn({ prompt }))).toBe("look at this:\nline 1\nline 2\nthanks");
  });
  test("nothing while the turn runs, for reports and notifications, or without a prompt", () => {
    expect(retryText(turn({ status: "running" }))).toBeUndefined();
    expect(retryText(turn({ origin: "report" }))).toBeUndefined();
    expect(retryText(turn({ origin: "notification" }))).toBeUndefined();
    expect(retryText(turn({ prompt: undefined }))).toBeUndefined();
    expect(retryText(turn({ prompt: "  \n " }))).toBeUndefined();
    expect(retryText(turn({ prompt: "<system-reminder>only this</system-reminder>" }))).toBeUndefined();
  });
  test("nothing when the prompt held an image, which text can't send again", () => {
    expect(retryText(turn({ prompt: "what is wrong here [Image #1]" }))).toBeUndefined();
  });
});

describe("canRetryTurns: Retry only where the composer can send", () => {
  test("a live session in tmux, idle or working", () => {
    expect(canRetryTurns({ status: "waiting_for_input", tmuxPane: "%3" })).toBe(true);
    expect(canRetryTurns({ status: "working", tmuxPane: "%3" })).toBe(true);
  });
  test("not once it ended, without a pane to type into, or while an approval holds it", () => {
    expect(canRetryTurns({ status: "ended", tmuxPane: "%3" })).toBe(false);
    expect(canRetryTurns({ status: "working" })).toBe(false);
    expect(canRetryTurns({ status: "needs_approval", tmuxPane: "%3" })).toBe(false);
  });
});

describe("retryMessage: what Retry says", () => {
  test("silent at rest; announces sending and sent; a failure says why and what to do", () => {
    expect(retryMessage({ kind: "idle" })).toBe("");
    expect(retryMessage({ kind: "sending" })).toBe("Sending the prompt again…");
    expect(retryMessage({ kind: "sent" })).toBe("Sent the prompt again.");
    expect(retryMessage({ kind: "error", message: "tmux pane gone" })).toBe("Not sent (tmux pane gone). Try again.");
  });
});
