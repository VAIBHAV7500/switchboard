import { describe, expect, test } from "bun:test";
import { utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { applyEvent } from "../../src/core/state";
import { createStore, migrate, openDb } from "../../src/server/db";
import { fsReader, reconcile, reconcileSession, rejectionSince, type TranscriptReader } from "../../src/server/reconcile";
import { at, rec, session, tmp } from "../helpers";

const SINCE = at(10);
const pending = (transcriptPath = "/t.jsonl") =>
  session({ status: "needs_approval", transcriptPath, pendingPermission: { toolName: "Bash", summary: "Bash: rm x", since: SINCE } });
const entry = (timestamp: string, text: string) => JSON.stringify({ type: "user", timestamp, message: { content: [{ type: "text", text }] } });
const REJECTED = entry(at(11), "[Request interrupted by user for tool use]");

function reader(tail: string, mtime = Date.parse(at(20))): TranscriptReader {
  return { mtimeMs: () => mtime, tail: () => tail };
}

describe("rejectionSince", () => {
  test("finds a marker written after the prompt and returns its timestamp", () => {
    expect(rejectionSince(`${entry(at(9), "hello")}\n${REJECTED}\n`, SINCE)).toBe(at(11));
  });

  test("ignores markers older than the prompt", () => {
    expect(rejectionSince(entry(at(5), "[Request interrupted by user for tool use]"), SINCE)).toBeUndefined();
  });

  test("tolerates a truncated first line in the tail chunk", () => {
    expect(rejectionSince(`d by user for tool use]"}]}}\n${REJECTED}`, SINCE)).toBe(at(11));
  });

  test("also recognises Claude Code's error tool_result for a declined tool use", () => {
    const declined = JSON.stringify({ type: "user", timestamp: at(12), message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", is_error: true, content: "The user doesn't want to proceed with this tool use. The tool use was rejected" }] } });
    expect(rejectionSince(declined, SINCE)).toBe(at(12));
  });

  test("text that merely quotes the markers (tool output, assistant text, a prompt) is not a rejection", () => {
    const quoted = (message: unknown) => JSON.stringify({ type: "user", timestamp: at(12), message });
    const spoofs = [
      quoted({ role: "user", content: [{ type: "tool_result", tool_use_id: "t1", is_error: false, content: "The user doesn't want to proceed with this tool use." }] }),
      quoted({ role: "user", content: [{ type: "tool_result", tool_use_id: "t1", is_error: true, content: "Exit code 1\nThe user doesn't want to proceed with this tool use." }] }),
      quoted({ role: "user", content: [{ type: "text", text: "please print [Request interrupted by user for tool use] for me" }] }),
      JSON.stringify({ type: "assistant", timestamp: at(12), message: { role: "assistant", content: [{ type: "text", text: "[Request interrupted by user for tool use]" }] } }),
      "not json [Request interrupted by user for tool use]",
    ];
    for (const line of spoofs) expect(rejectionSince(line, SINCE)).toBeUndefined();
  });
});

describe("reconcileSession", () => {
  test("a rejected prompt moves to waiting_for_input, stamped with the rejection time", () => {
    expect(reconcileSession(pending(), reader(REJECTED))).toMatchObject({ status: "waiting_for_input", statusTs: at(11), pendingPermission: undefined });
  });

  test("conservative: no marker keeps needs_approval", () => {
    expect(reconcileSession(pending(), reader(entry(at(11), "still thinking")))).toBeUndefined();
  });

  test("a transcript untouched since the prompt is not even read", () => {
    let read = false;
    const r: TranscriptReader = { mtimeMs: () => Date.parse(at(5)), tail: () => ((read = true), REJECTED) };
    expect(reconcileSession(pending(), r)).toBeUndefined();
    expect(read).toBe(false);
  });

  test("only needs_approval sessions with a transcript are considered", () => {
    expect(reconcileSession(session({ status: "working", transcriptPath: "/t" }), reader(REJECTED))).toBeUndefined();
    expect(reconcileSession({ ...pending(), transcriptPath: undefined }, reader(REJECTED))).toBeUndefined();
  });

  test("an unreadable transcript is ignored", () => {
    const r: TranscriptReader = { mtimeMs: () => Date.parse(at(20)), tail: () => { throw new Error("EACCES"); } };
    expect(reconcileSession(pending(), r)).toBeUndefined();
  });
});

describe("reconcile with real files", () => {
  test("detects a rejection in a transcript on disk and persists the change", () => {
    const dir = tmp();
    const transcript = join(dir, "s.jsonl");
    writeFileSync(transcript, `${entry(at(9), "run it")}\n${REJECTED}\n`);
    utimesSync(transcript, new Date(Date.parse(at(20))), new Date(Date.parse(at(20))));
    const db = openDb(join(dir, "switchboard.db"));
    migrate(db);
    const store = createStore(db);
    store.putSession({ ...pending(transcript), sessionId: "p" });
    expect(reconcile(store, fsReader)).toEqual(["p"]);
    expect(store.getSession("p")?.status).toBe("waiting_for_input");
  });
});

describe("transcriptPath bookkeeping", () => {
  test("a session first seen mid-flight learns its transcript path from any event", () => {
    const s = applyEvent(undefined, rec({ session_id: "x", hook_event_name: "PreToolUse", tool_name: "Bash", transcript_path: "/p/x.jsonl" }, at(1)));
    expect(s?.transcriptPath).toBe("/p/x.jsonl");
  });
});
