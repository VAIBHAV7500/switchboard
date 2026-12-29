import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { Approval } from "../../src/core/types";
import { ApprovalSection } from "../../web/components/ApprovalSection";
import { SessionModal } from "../../web/components/SessionModal";
import { answerQuestion, decideApproval, decidePlan, fetchApprovals } from "../../web/lib/api";
import { parseMessage } from "../../web/lib/live";
import { initialState, reducer } from "../../web/lib/store";
import { hasInvisible, inputText, isShortened, pendingApprovalFor, revealInvisible } from "../../web/lib/view";
import { at, session } from "../helpers";

const noop = () => {};
const S = session({ sessionId: "sess-a", project: "repo-a", status: "needs_approval", tmuxSocket: "/tmp/s", tmuxPane: "%1", pendingPermission: { toolName: "Bash", summary: "Bash: rm -rf build", since: at(1) } });

function approval(over: Partial<Approval> = {}): Approval {
  return { id: "0123456789abcdef", sessionId: "sess-a", toolName: "Bash", summary: "Bash: rm -rf build", input: { command: "rm -rf build", description: "Remove <script>alert(1)</script>" }, createdAt: at(2), waitUntil: at(59), ...over };
}

describe("live message, reducer and helpers", () => {
  test("approval messages are parsed; malformed ones are dropped", () => {
    expect(parseMessage(JSON.stringify({ type: "approval", approval: approval() }))).toEqual({ type: "approval", approval: approval() });
    expect(parseMessage(JSON.stringify({ type: "approval", approval: { id: "x" } }))).toBeUndefined();
  });

  test("the store keeps only waiting requests: a settled one is dropped, from snapshots and live updates", () => {
    const snap = reducer(initialState, { type: "approvals", approvals: [approval(), approval({ id: "1111111111111111", decidedVia: "terminal" })] });
    expect(Object.keys(snap.approvals)).toEqual(["0123456789abcdef"]);
    const added = reducer(snap, { type: "approval", approval: approval({ id: "2222222222222222" }) });
    expect(Object.keys(added.approvals).sort()).toEqual(["0123456789abcdef", "2222222222222222"]);
    const settled = reducer(added, { type: "approval", approval: approval({ outcome: "allow", decidedVia: "web" }) });
    expect(Object.keys(settled.approvals)).toEqual(["2222222222222222"]);
  });

  test("the session's newest waiting request; input shown as text; shortened values detected", () => {
    const list = [approval({ id: "a000000000000000", createdAt: at(1) }), approval({ id: "b000000000000000", createdAt: at(3) }), approval({ id: "c000000000000000", sessionId: "other", createdAt: at(9) }), approval({ id: "d000000000000000", createdAt: at(9), decidedVia: "web" })];
    expect(pendingApprovalFor(list, "sess-a")?.id).toBe("b000000000000000");
    expect(pendingApprovalFor(list, "none")).toBeUndefined();
    expect(inputText("ls")).toBe("ls");
    expect(inputText({ command: "ls" })).toBe('{\n  "command": "ls"\n}');
    expect(inputText(null)).toBe("null");
    expect([isShortened("x…[+120 chars]"), isShortened("plain")]).toEqual([true, false]);
  });
});

describe("the approval section", () => {
  test("question and plan headings name the session harness, including the legacy Claude default", () => {
    for (const [harness, label] of [[undefined, "Claude"], ["codex", "Codex"]] as const) {
      const current = { ...S, harness };
      const question = renderToStaticMarkup(<ApprovalSection session={current} approval={approval({ toolName: "AskUserQuestion", input: {} })} canOpenTerminal />);
      const plan = renderToStaticMarkup(<ApprovalSection session={current} approval={approval({ toolName: "ExitPlanMode", input: { plan: "A plan" } })} canOpenTerminal />);
      expect(question).toContain(`${label} is asking`);
      expect(plan).toContain(`Review ${label}’s plan`);
    }
  });

  test("with a waiting request: the full input as escaped text, Approve and Deny described by the request, a status region", () => {
    const html = renderToStaticMarkup(<ApprovalSection session={S} approval={approval()} canOpenTerminal />);
    expect(html).toContain('aria-labelledby="pending-title"');
    expect(html).toContain("Bash: rm -rf build");
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(html).not.toContain("<script>");
    expect(html).toContain("data-approve");
    expect(html).toContain("data-deny");
    const summaryId = html.match(/<p id="([^"]+)"[^>]*>Bash: rm -rf build/)?.[1];
    expect(summaryId).toBeTruthy();
    expect(html.match(new RegExp(`aria-describedby="${summaryId}"`, "g"))).toHaveLength(2);
    expect(html).toContain('role="status"');
    expect(html).toContain("whichever comes first wins");
    expect(html).not.toContain("sb approvals on");
    expect(html).not.toContain("shortened");
  });

  test("a shortened input says so", () => {
    const html = renderToStaticMarkup(<ApprovalSection session={S} approval={approval({ input: { content: "abc…[+9000 chars]" } })} canOpenTerminal={false} />);
    expect(html).toContain("Long values are shortened here");
  });

  test("approvals off (no waiting hook): points at the terminal and at `sb approvals on`, no buttons; nothing pending: nothing shown", () => {
    const tmux = renderToStaticMarkup(<ApprovalSection session={S} canOpenTerminal />);
    expect(tmux).toContain("Answer it in the terminal: Open terminal, above.");
    expect(tmux).toContain("sb approvals on");
    expect(tmux).not.toContain("data-approve");
    expect(renderToStaticMarkup(<ApprovalSection session={S} canOpenTerminal={false} />)).toContain("Answer it in the session&#x27;s terminal.");
    expect(renderToStaticMarkup(<ApprovalSection session={{ ...S, pendingPermission: undefined }} canOpenTerminal />)).toBe("");
  });

  test("a plan review points at the terminal, not at turning approvals on; a question (approvals off) points at turning them on", () => {
    const plan = { ...S, pendingPermission: { toolName: "ExitPlanMode", summary: "ExitPlanMode", since: at(1) } };
    const html = renderToStaticMarkup(<ApprovalSection session={plan} canOpenTerminal />);
    expect(html).toContain("To enable dashboard plan reviews");
    expect(html).not.toContain("sb approvals on");
    const off = renderToStaticMarkup(<ApprovalSection session={plan} canOpenTerminal webApprovals={false} />);
    expect(off).toContain("Turn on web approvals");
    expect(off).not.toContain("sb install");
    const on = renderToStaticMarkup(<ApprovalSection session={plan} canOpenTerminal webApprovals={true} />);
    expect(on).toContain("Run sb install and restart this session");
    const question = { ...S, pendingPermission: { toolName: "AskUserQuestion", summary: "AskUserQuestion", since: at(1) } };
    expect(renderToStaticMarkup(<ApprovalSection session={question} canOpenTerminal />)).toContain("sb approvals on");
  });

  test("a waiting plan renders markdown and its review actions", () => {
    const html = renderToStaticMarkup(<ApprovalSection session={S} approval={approval({ toolName: "ExitPlanMode", input: { plan: "# Proposal\n\n**Build** it" } })} canOpenTerminal />);
    expect(html).toContain("data-plan-review");
    expect(html).toContain("<strong>Build</strong>");
    expect(html).toContain("Approve plan");
    expect(html).toContain("Approve, auto-accept edits");
    expect(html).toContain("What should change? (optional)");
    expect(html).toContain("Keep planning");
    expect(html).not.toContain("data-approval-input");
  });

  test("warns about invisible characters in every plan field while retaining approval", () => {
    for (const input of [{ plan: "a\u200bb" }, { plan: "safe", planFilePath: "/tmp/a\u200b" }, { plan: "safe", extra: "a\u200bb" }]) {
      const html = renderToStaticMarkup(<ApprovalSection session={S} approval={approval({ toolName: "ExitPlanMode", input })} canOpenTerminal />);
      expect(html).toContain('role="alert"');
      expect(html).toContain("data-approval-invisible");
      expect(html).toContain("⟨U+200B⟩");
      expect(html).toContain("Approve plan");
      expect(html).not.toContain("disabled=");
    }
  });

  describe("a waiting question", () => {
    const QUESTIONS = [
      { question: "Which <b>database</b>?", header: "DB", multiSelect: false, options: [{ label: "Postgres", description: "Relational" }, { label: "Mongo", description: "Mongo" }] },
      { question: "Features?", header: "Feat", multiSelect: true, options: [{ label: "Auth" }, { label: "Search" }] },
    ];
    const ask = (input: unknown = { questions: QUESTIONS }) => approval({ toolName: "AskUserQuestion", summary: "AskUserQuestion", input });
    const QS = { ...S, pendingPermission: { toolName: "AskUserQuestion", summary: "AskUserQuestion", since: at(1) } };

    test("a form: one group per question, radios for single, checkboxes for multi, Other, Send disabled until answered, Decline", () => {
      const html = renderToStaticMarkup(<ApprovalSection session={QS} approval={ask()} canOpenTerminal />);
      expect(html).toContain("Claude is asking");
      expect(html).toContain("data-question-form");
      expect(html.match(/<fieldset/g)).toHaveLength(2);
      expect(html.match(/type="radio"/g)).toHaveLength(3);
      expect(html.match(/type="checkbox"/g)).toHaveLength(3);
      expect(html.match(/\sdata-other=/g)).toHaveLength(2);
      expect(html).toContain("(pick any)");
      expect(html).toContain("Relational");
      expect(html).toContain("Which &lt;b&gt;database&lt;/b&gt;?");
      expect(html).toMatch(/<button[^>]*type="submit"[^>]*disabled=""[^>]*data-answer/);
      expect(html).toContain("Send answers");
      expect(html).toContain("Decline");
      expect(html).not.toContain("data-approve");
      expect(html).not.toContain("data-approval-input");
      expect(html).toContain("whichever comes first wins");
    });

    test("a duplicate description (same as the label) isn't repeated; one question says Send answer", () => {
      const html = renderToStaticMarkup(<ApprovalSection session={QS} approval={ask({ questions: [QUESTIONS[0]] })} canOpenTerminal />);
      expect(html.match(/>Mongo</g)).toHaveLength(1);
      expect(html).toContain("Send answer<");
    });

    test("a question it can't read, or one too large to show, goes to the terminal", () => {
      const html = renderToStaticMarkup(<ApprovalSection session={QS} approval={ask({ questions: "?" })} canOpenTerminal />);
      expect(html).toContain("data-approval-unreadable");
      expect(html).not.toContain("data-question-form");
      const dropped = renderToStaticMarkup(<ApprovalSection session={QS} approval={{ ...ask(), inputDropped: true }} canOpenTerminal />);
      expect(dropped).toContain("data-approval-dropped");
      expect(dropped).not.toContain("data-question-form");
    });
  });

  test("a hook record that arrived before the PermissionRequest event still offers the buttons", () => {
    expect(renderToStaticMarkup(<ApprovalSection session={{ ...S, status: "working", pendingPermission: undefined }} approval={approval()} canOpenTerminal />)).toContain("data-approve");
  });

  test("the session panel shows it with the session's request", () => {
    const html = renderToStaticMarkup(<SessionModal session={S} events={[]} now={Date.parse(at(59))} tab="activity" resume={{ busy: false }} onClose={noop} onTab={noop} onResume={noop} approval={approval()} />);
    expect(html).toContain("data-approve");
    expect(html).toContain('data-approval="0123456789abcdef"');
  });
});

describe("api", () => {
  test("list and decide call the right endpoints; a refused decision surfaces the server's reason", async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const reply = (status: number, body: unknown) => async (url: string, init?: RequestInit) => (calls.push({ url, init }), new Response(JSON.stringify(body), { status }));
    expect(await fetchApprovals(reply(200, { approvals: [approval()] }))).toEqual([approval()]);
    expect(calls[0]?.url).toBe("/api/approvals");
    expect(await decideApproval("0123456789abcdef", "allow", reply(200, { approval: approval({ outcome: "allow", decidedVia: "web" }) }))).toMatchObject({ decidedVia: "web" });
    expect(calls[1]?.url).toBe("/api/approvals/0123456789abcdef");
    expect(calls[1]?.init?.method).toBe("POST");
    expect(calls[1]?.init?.body).toBe(JSON.stringify({ decision: "allow" }));
    await expect(decideApproval("0123456789abcdef", "deny", reply(409, { error: "this request was already answered (terminal)" }))).rejects.toThrow("already answered (terminal)");
  });

  test("plan decisions send the chosen mode or feedback", async () => {
    const calls: Array<RequestInit | undefined> = [];
    const reply = async (_url: string, init?: RequestInit) => (calls.push(init), Response.json({ approval: approval() }));
    await decidePlan("0123456789abcdef", { decision: "allow", mode: "default" }, reply);
    await decidePlan("0123456789abcdef", { decision: "allow", mode: "acceptEdits" }, reply);
    await decidePlan("0123456789abcdef", { decision: "deny", message: "Change the tests" }, reply);
    expect(calls.map((call) => JSON.parse(String(call?.body)))).toEqual([
      { decision: "allow", mode: "default" }, { decision: "allow", mode: "acceptEdits" }, { decision: "deny", message: "Change the tests" },
    ]);
  });

  test("answering a question posts the answers in order", async () => {
    const calls: Array<RequestInit | undefined> = [];
    const reply = async (_url: string, init?: RequestInit) => (calls.push(init), new Response(JSON.stringify({ approval: approval({ outcome: "answered", decidedVia: "web" }) }), { status: 200 }));
    expect(await answerQuestion("0123456789abcdef", ["Postgres", "Auth, mine"], reply)).toMatchObject({ outcome: "answered" });
    expect(calls[0]?.body).toBe(JSON.stringify({ decision: "answer", answers: ["Postgres", "Auth, mine"] }));
    await expect(answerQuestion("0123456789abcdef", [], async () => new Response(JSON.stringify({ error: "question 1 has no answer" }), { status: 400 }))).rejects.toThrow("question 1 has no answer");
  });
});

describe("what the dashboard won't let you approve blindly", () => {
  test("a request too large to show has no buttons and says why", () => {
    const html = renderToStaticMarkup(<ApprovalSection session={S} approval={approval({ toolName: "MultiEdit", summary: "MultiEdit", input: {}, inputDropped: true })} canOpenTerminal />);
    expect(html).toContain("data-approval-dropped");
    expect(html).toContain("too large to show here");
    expect(html).not.toContain("data-approve");
  });

  test("invisible and direction-changing characters are shown, with a warning", () => {
    const tricky = approval({ summary: "Bash: echo safe\u202E", input: { command: "rm -rf /\u200B" } });
    const html = renderToStaticMarkup(<ApprovalSection session={S} approval={tricky} canOpenTerminal />);
    expect(html).toContain("⟨U+202E⟩");
    expect(html).toContain("⟨U+200B⟩");
    expect(html).toContain("data-approval-invisible");
    expect(html).not.toContain("\u202E");
    expect(revealInvisible("plain")).toBe("plain");
    expect([hasInvisible("a\u2066b"), hasInvisible("plain")]).toEqual([true, false]);
  });
});
