import { describe, expect, test } from "bun:test";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { firstSentence, NARRATION_MAX, REPLY_MAX, scanTranscript, subagentCalls, TOOL_ERROR_MAX, turnDetails } from "../../src/server/transcript";
import { tmp } from "../helpers";

const j = (o: unknown) => JSON.stringify(o) + "\n";
const say = (text: string, ts = "2026-11-29T10:00:00.000Z", extra: Record<string, unknown> = {}) =>
  j({ type: "assistant", timestamp: ts, message: { content: [{ type: "text", text }, { type: "tool_use", name: "Read" }] }, ...extra });
const thinking = (text: string, extra: Record<string, unknown> = {}) =>
  j({ type: "assistant", message: { content: [{ type: "thinking", thinking: text, signature: "sig" }] }, ...extra });
const file = (body: string) => {
  const path = join(tmp(), "t.jsonl");
  writeFileSync(path, body);
  return path;
};

describe("scanTranscript", () => {
  test("reads the latest ai-title, and a /rename custom-title alongside it", () => {
    const s = scanTranscript(file(j({ type: "ai-title", aiTitle: "Old" }) + j({ type: "ai-title", aiTitle: "New title" }) + j({ type: "custom-title", customTitle: "Mine" })));
    expect(s.aiTitle).toBe("New title");
    expect(s.customTitle).toBe("Mine");
  });

  test("narration is the last text block of the latest assistant message, on one clipped line", () => {
    const s = scanTranscript(file(say("first") + say("I'll check\n  the  tests", "2026-11-29T10:00:05.000Z") + j({ type: "assistant", message: { content: [{ type: "tool_use" }] } })));
    expect(s.narration).toBe("I'll check the tests");
    expect(s.narrationTs).toBe("2026-11-29T10:00:05.000Z");
    expect(scanTranscript(file(say("x".repeat(500)))).narration).toHaveLength(NARRATION_MAX);
    expect(scanTranscript(file(say("I'll read the ingest code to see where sessions update. Then I'll write the plan."))).narration).toBe("I'll read the ingest code to see where sessions update.");
  });

  test("ignores subagent (sidechain) lines, malformed lines and unknown records", () => {
    const s = scanTranscript(file(say("parent") + "not json{\n" + j({ type: "mode", x: 1 }) + say("child", undefined, { isSidechain: true })));
    expect(s.narration).toBe("parent");
  });

  test("a partial last line waits for the next scan from the returned offset", () => {
    const line = say("later");
    const path = file(say("now") + line.slice(0, 10));
    const first = scanTranscript(path);
    expect(first.narration).toBe("now");
    expect(scanTranscript(path, first.offset).narration).toBeUndefined();
    appendFileSync(path, line.slice(10));
    expect(scanTranscript(path, first.offset).narration).toBe("later");
  });

  test("a missing file finds nothing; a file that shrank is read from the start", () => {
    expect(scanTranscript("/nonexistent/t.jsonl", 7)).toEqual({ offset: 7, toolsSince: 0, killedTasks: [] });
    const path = file(say("short"));
    expect(scanTranscript(path, 10_000).narration).toBe("short");
  });

  test("never reads more than the cap: a first scan of a big file reads only its tail", () => {
    const body = j({ type: "ai-title", aiTitle: "Early" }) + say("a".repeat(150)).repeat(20) + say("latest");
    const path = file(body);
    const s = scanTranscript(path, undefined, 1024);
    expect(s.narration).toBe("latest");
    expect(s.aiTitle).toBeUndefined();
    expect(s.offset).toBe(Buffer.byteLength(body));
    const capped = scanTranscript(path, 0, 1024);
    expect(capped.offset).toBeLessThanOrEqual(1024);
  });

  test("counts the main thread's tool calls since the narration", () => {
    const tool = j({ type: "assistant", message: { content: [{ type: "tool_use" }] } });
    const sub = j({ type: "assistant", isSidechain: true, message: { content: [{ type: "tool_use" }] } });
    expect(scanTranscript(file(tool + say("Checking") + tool + tool + sub)).toolsSince).toBe(3);
    expect(scanTranscript(file(tool + tool)).toolsSince).toBe(2);
  });

  test("thinking updates set clipped first-sentence narration and reset tools since; other modes do not", () => {
    const tool = j({ type: "assistant", message: { content: [{ type: "tool_use" }] } });
    const update = "The dashboard reproduces the bug and now I am checking the transcript. Then I'll fix it.";
    const s = scanTranscript(file(tool + tool + thinking(update, { thinkingDisplay: "updates" }) + tool + thinking("Hidden", { thinkingDisplay: "omitted" }) + thinking("Also hidden")));
    expect(s.narration).toBe("The dashboard reproduces the bug and now I am checking the transcript.");
    expect(s.toolsSince).toBe(1);
    expect(scanTranscript(file(thinking("x".repeat(500), { thinkingDisplay: "updates" }))).narration).toHaveLength(NARRATION_MAX);
    expect(scanTranscript(file(thinking("Hidden", { thinkingDisplay: "omitted" }) + thinking("Also hidden"))).narration).toBeUndefined();
  });

  test("completed and failed task enqueues do not count as killed tasks", () => {
    const note = (status: string) => j({ type: "queue-operation", operation: "enqueue", timestamp: "2026-11-29T10:00:05.000Z", content: `<task-notification><task-id>job</task-id><status>${status}</status></task-notification>` });
    expect(scanTranscript(file(note("completed") + note("failed"))).killedTasks).toEqual([]);
  });

  test("collects timestamped killed task notifications from main-thread enqueues only", () => {
    const note = "<task-notification><task-id>task-1</task-id><status>killed</status></task-notification>";
    const enqueue = (content: string, extra: Record<string, unknown> = {}) => j({ type: "queue-operation", operation: "enqueue", content, timestamp: "2026-11-29T10:00:05.000Z", ...extra });
    const s = scanTranscript(file(enqueue(note) + enqueue(note, { isSidechain: true }) + enqueue(`quoted ${note}`) + enqueue(note, { operation: "dequeue" }) + enqueue(note, { timestamp: "invalid" })));
    expect(s.killedTasks).toEqual([{ id: "task-1", ts: "2026-11-29T10:00:05.000Z" }]);
  });
});

describe("narration in plain words", () => {
  test("drops Claude's markdown before the cut, so a heading ends the first sentence", () => {
    expect(scanTranscript(file(say("## Verdict: worth building as a small feature\n\nIt helps you see a project as one unit. More here."))).narration).toBe("Verdict: worth building as a small feature.");
    expect(scanTranscript(file(say("**Not now.** A rule-based model adds nothing to `ingest.ts` here."))).narration).toBe("Not now. A rule-based model adds nothing to ingest.ts here.");
  });
});

describe("firstSentence", () => {
  test("stops at the first sentence long enough to say something", () => {
    expect(firstSentence("Okay. Now I'll run the whole test suite again. Then lint.")).toBe("Okay. Now I'll run the whole test suite again.");
    expect(firstSentence("No sentence end here")).toBe("No sentence end here");
    expect(firstSentence("Version 1.5 is out and we should look at it carefully today.")).toBe("Version 1.5 is out and we should look at it carefully today.");
  });
});

describe("turnDetails", () => {
  const user = (promptId: string, extra: Record<string, unknown> = {}) => j({ type: "user", promptId, message: { content: "x" }, ...extra });
  const reply = (text: string, extra: Record<string, unknown> = {}) => j({ type: "assistant", message: { content: [{ type: "text", text }] }, ...extra });
  const call = (id: string) => j({ type: "assistant", message: { content: [{ type: "tool_use", id, name: "Read" }] } });
  const failed = (id: string, content: unknown, extra: Record<string, unknown> = {}) => j({ type: "user", promptId: "p", message: { content: [{ type: "tool_result", tool_use_id: id, is_error: true, content }] }, ...extra });

  describe("replies", () => {
    test("Claude's last text in each turn, keyed by the prompt id of the user records before it", () => {
      const body = user("p1") + reply("Looking.") + user("p1") /* a tool result */ + reply("Done: p1.") + user("p2") + reply("Answer two.") + j({ type: "assistant", message: { content: [{ type: "tool_use" }] } });
      expect(turnDetails(file(body)).replies).toEqual({ "p1": "Done: p1.", "p2": "Answer two." });
    });

    test("subagent lines, bad lines and text before any prompt are ignored; a missing file has no details", () => {
      expect(turnDetails(file(reply("orphan") + "not json\n" + user("p") + reply("main") + reply("side", { isSidechain: true }))).replies).toEqual({ p: "main" });
      expect(turnDetails(join(tmp(), "none.jsonl"))).toEqual({ replies: {}, said: {}, errors: {}, agents: {} });
    });

    test("a long reply is cut to REPLY_MAX", () => {
      expect(turnDetails(file(user("p") + reply("y".repeat(REPLY_MAX + 50)))).replies.p).toHaveLength(REPLY_MAX);
    });

    test("a reply longer than the hook's 2,000 chars, and the old 4,000 cap, is kept whole (the hook's copy is cut, so Read more needs this one)", () => {
      const long = `${"Plan. ".repeat(777)}End of plan.`;
      expect(long.length).toBeGreaterThan(4000);
      const details = turnDetails(file(user("p") + reply(long)));
      expect(details.replies.p).toBe(long);
      expect(details.said.p).toEqual([{ text: long }]);
    });
  });

  describe("said: everything Claude wrote in a turn", () => {
    test("visible thinking updates join text blocks in order and lead into the next call", () => {
      const update = j({ type: "assistant", thinkingDisplay: "updates", message: { content: [{ type: "text", text: "First." }, { type: "thinking", thinking: "Checking now.", signature: "sig" }, { type: "text", text: "Next." }] } });
      const details = turnDetails(file(user("p") + update + call("t1")));
      expect(details.replies).toEqual({ p: "First.\nChecking now.\nNext." });
      expect(details.said).toEqual({ p: [{ text: "First.\nChecking now.\nNext.", before: "t1" }] });
    });

    test("empty, hidden and sidechain thinking never appear as said or replies", () => {
      const body = user("p") + thinking("", { thinkingDisplay: "updates" }) + thinking("  ", { thinkingDisplay: "updates" }) + thinking("Hidden", { thinkingDisplay: "omitted" }) + thinking("Hidden too") + thinking("Sidechain", { thinkingDisplay: "updates", isSidechain: true });
      const details = turnDetails(file(body));
      expect(details.said).toEqual({});
      expect(details.replies).toEqual({});
    });

    test("each text is tied to the tool call it led into; the last, with no call after it, to none", () => {
      const body = user("p1") + reply("Looking at the tests.") + call("t1") + user("p1") + reply("Now the fix.") + reply("And one more check.") + call("t2") + user("p1") + reply("All done.");
      expect(turnDetails(file(body)).said).toEqual({
        p1: [{ text: "Looking at the tests.", before: "t1" }, { text: "Now the fix.", before: "t2" }, { text: "And one more check.", before: "t2" }, { text: "All done." }],
      });
    });

    test("text and its call in one message; text never ties to the next prompt's call; subagent text is skipped", () => {
      const oneMessage = j({ type: "assistant", message: { content: [{ type: "text", text: "Reading it." }, { type: "tool_use", id: "t1", name: "Read" }] } });
      const body = user("p1") + oneMessage + user("p1") + reply("Stopped here.") + user("p2") + reply("side", { isSidechain: true }) + call("t2");
      expect(turnDetails(file(body)).said).toEqual({ p1: [{ text: "Reading it.", before: "t1" }, { text: "Stopped here." }] });
    });

    test("a long text is cut to REPLY_MAX", () => {
      expect(turnDetails(file(user("p") + reply("z".repeat(REPLY_MAX + 9)) + call("t1"))).said.p![0]!.text).toHaveLength(REPLY_MAX);
    });
  });

  describe("errors: why a call failed or never ran", () => {
    test("blocked when a hook or permission rule denied it, failed otherwise; text from a string or text blocks", () => {
      const body = user("p") + failed("t1", "PreToolUse:Edit hook error: [Gate] read first", { toolDenialKind: "permission-rule" }) + failed("t2", [{ type: "text", text: "Exit code 1" }, { type: "image" }, { type: "text", text: "boom" }]);
      expect(turnDetails(file(body)).errors).toEqual({ t1: { text: "PreToolUse:Edit hook error: [Gate] read first", blocked: true }, t2: { text: "Exit code 1\nboom", blocked: false } });
    });

    test("results that aren't errors, or say nothing, are left out; a long error is cut to TOOL_ERROR_MAX", () => {
      const ok = j({ type: "user", promptId: "p", message: { content: [{ type: "tool_result", tool_use_id: "t1", content: "fine" }] } });
      const { errors } = turnDetails(file(ok + failed("t2", "   ") + failed("t3", "e".repeat(TOOL_ERROR_MAX + 10))));
      expect(Object.keys(errors)).toEqual(["t3"]);
      expect(errors.t3!.text).toHaveLength(TOOL_ERROR_MAX);
    });
  });
});

describe("subagentCalls", () => {
  test("each subagent's Agent call, from the meta files beside the transcript; anything else is ignored", () => {
    const dir = tmp();
    const path = join(dir, "s1.jsonl");
    writeFileSync(path, "");
    const agents = join(dir, "s1", "subagents");
    mkdirSync(agents, { recursive: true });
    writeFileSync(join(agents, "agent-a1.meta.json"), JSON.stringify({ agentType: "Explore", toolUseId: "toolu_01A" }));
    writeFileSync(join(agents, "agent-a2.meta.json"), "not json");
    writeFileSync(join(agents, "agent-a3.meta.json"), JSON.stringify({ agentType: "Explore" }));
    writeFileSync(join(agents, "agent-a4.meta.json"), JSON.stringify({ toolUseId: "../../etc/passwd" }));
    writeFileSync(join(agents, "agent-a1.jsonl"), "{}\n");
    writeFileSync(join(agents, "notes.meta.json"), JSON.stringify({ toolUseId: "toolu_02B" }));
    expect(subagentCalls(path)).toEqual({ a1: "toolu_01A" });
    expect(turnDetails(path).agents).toEqual({ a1: "toolu_01A" });
  });

  test("no subagents folder: no links", () => {
    expect(subagentCalls(join(tmp(), "s.jsonl"))).toEqual({});
  });
});
