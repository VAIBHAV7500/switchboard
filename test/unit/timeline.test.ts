import { expect, test } from "bun:test";
import { appendFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmp } from "../helpers";
import { lastTurns, resetTimelineCache, transcriptTimeline } from "../../src/server/timeline";
import { turnDetails } from "../../src/server/transcript";

const line = (rec: object) => JSON.stringify(rec) + "\n";
const user = (promptId: string, content: unknown, extra = {}) => ({ type: "user", promptId, timestamp: "2026-01-01T00:00:00Z", message: { content }, ...extra });

test("peer reports become prompts even after a meta reminder, with content fallback", () => {
  resetTimelineCache();
  const path = join(tmp(), "session.jsonl");
  writeFileSync(path, [
    user("a", "<system-reminder>ignore</system-reminder>", { isMeta: true }),
    user("a", "body", { isMeta: true, origin: { kind: "peer", name: "Researcher", handbackReportText: "Report text" } }),
    user("a", "duplicate", { origin: { kind: "peer" } }),
    user("b", [{ type: "text", text: "Fallback report" }], { isMeta: true, origin: { kind: "peer", handbackReportText: "" } }),
  ].map(line).join(""));
  expect(transcriptTimeline(path).events.map((e) => e.payload)).toEqual([
    { prompt_id: "a", prompt: "Report text", report: true, report_from: "Researcher" },
    { prompt_id: "b", prompt: "Fallback report", report: true },
  ]);
});

test("maps transcript records, tool responses, commands and system messages", () => {
  resetTimelineCache();
  const path = join(tmp(), "session.jsonl");
  const rows = [
    user("a", "hello"), user("a", "meta", { isMeta: true }), user("side", "hidden", { isSidechain: true }),
    { type: "assistant", timestamp: "2026-01-01T00:00:01Z", message: { content: [{ type: "text", text: "thinking" }, { type: "tool_use", id: "t", name: "Bash", input: { command: "ls" } }, { type: "tool_use", id: "e", name: "Edit", input: {} }] } },
    user("a", [{ type: "tool_result", tool_use_id: "t", content: "fallback" }], { toolUseResult: { stdout: "output", stderr: "" } }),
    user("a", [{ type: "tool_result", tool_use_id: "e", content: "denied", is_error: true }], { toolDenialKind: "rule", toolUseResult: { structuredPatch: [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: ["-a", "+b"] }] } }),
    { type: "system", subtype: "turn_duration", durationMs: 100, timestamp: "2026-01-01T00:00:03Z" },
    { type: "system", subtype: "turn_duration", durationMs: 100 },
    { type: "system", subtype: "away_summary", content: "A recap (turn off recaps in /config)" },
    { type: "system", subtype: "compact_boundary" },
    user("b", "<command-name>/effort</command-name><command-args>high</command-args>"),
    user("b", "<local-command-stdout> Cancelled </local-command-stdout>"),
    user("c", "<task-notification><status>completed</status></task-notification>"),
    user("c", "[Request interrupted by user]"),
  ];
  writeFileSync(path, rows.map(line).join(""));
  const timeline = transcriptTimeline(path);
  expect(timeline.events.map((e) => e.event)).toEqual(["UserPromptSubmit", "PreToolUse", "PreToolUse", "PostToolUse", "PostToolUseFailure", "Stop", "Recap", "PreCompact", "UserPromptSubmit", "LocalCommandOutput", "UserPromptSubmit", "Note"]);
  expect(timeline.events[3]!.payload.tool_output).toBe("output");
  expect(timeline.events[4]!.payload).toMatchObject({ blocked: true, error: "denied", tool_output: "@@ -1,1 +1,1 @@\n-a\n+b" });
  expect(timeline.events[5]!.payload).toMatchObject({ prompt_id: "a", duration_ms: 100 });
  expect(timeline.events[6]!.payload.message).toBe("A recap");
  expect(timeline.events[8]!.payload).toMatchObject({ prompt: "/effort high", command: true });
  expect(timeline.events[9]!.payload.output).toBe("Cancelled");
  expect(timeline.events[10]!.payload.notification).toBe(true);
  expect(timeline.events[11]!.payload.message).toBe("You interrupted Claude");
  expect(timeline.details).toEqual(turnDetails(path));
  expect(lastTurns(timeline.events, 2)).toMatchObject({ promptIds: ["b", "c"], hasOlder: true });
  expect(lastTurns(timeline.events, 20)).toMatchObject({ promptIds: ["a", "b", "c"], hasOlder: false });
});

test("reads only complete appended lines and resets on truncation or missing files", () => {
  resetTimelineCache();
  const path = join(tmp(), "session.jsonl");
  writeFileSync(path, line(user("a", "first")));
  expect(transcriptTimeline(path).events.map((e) => e.id)).toEqual([1]);
  const next = line(user("b", "second"));
  appendFileSync(path, next.slice(0, -1));
  expect(transcriptTimeline(path).events).toHaveLength(1);
  appendFileSync(path, "\n");
  expect(transcriptTimeline(path).events.map((e) => e.id)).toEqual([1, 2]);
  writeFileSync(path, line(user("z", "new")));
  expect(transcriptTimeline(path).events.map((e) => e.payload.prompt_id)).toEqual(["z"]);
  expect(transcriptTimeline(path + ".missing").events).toEqual([]);
});
