import { readFileSync } from "node:fs";
import { join } from "node:path";
import { claudeAdapter } from "../../src/harness/claude";
import { describe, expect, test } from "bun:test";
import lifecycle from "../../fixtures/codex/0.180.0/lifecycle.json";
import { applyEvent } from "../../src/core/state";
import type { SessionState, SpoolRecord } from "../../src/core/types";
import { codexAdapter } from "../../src/harness/codex";
import { checkSession } from "../../src/server/liveness";
import { buildTurns } from "../../web/lib/turns";
import type { EventItem } from "../../web/lib/api";

const records = lifecycle.map((payload, i): SpoolRecord => ({
  v: 1, harness: "codex", ts: new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString(), payload,
}));

describe("Codex 0.180.0 canonical conformance", () => {
  test("lifecycle updates status and keeps native rollout separate from Claude transcripts", () => {
    let state: SessionState | undefined;
    const statuses: string[] = [];
    for (const native of records) {
      const normalized = codexAdapter.normalize(native);
      expect(normalized).toHaveLength(1);
      const payload = normalized[0]!.payload as Record<string, unknown>;
      expect(payload.session_id).toBeTruthy();
      expect(payload.hook_event_name).toBeTruthy();
      expect(payload.transcript_path).toBeUndefined();
      state = applyEvent(state, normalized[0]!);
      statuses.push(state!.status);
      expect(state!.transcriptPath).toBeUndefined();
    }
    expect(statuses).toEqual(["idle", "working", "working", "needs_approval", "working", "waiting_for_input", "ended"]);
    expect(state!.nativeTranscriptPath).toBe("/tmp/codex-rollout.jsonl");
  });

  test("unattributed Codex hooks revoke prior process identity", () => {
    const start = records[0]!;
    const trusted = codexAdapter.normalize({ ...start, pid: 100, tmux: { socket: "/s", pane: "%1" } })[0]!;
    const untrusted = codexAdapter.normalize({ ...start, ts: records[1]!.ts })[0]!;
    const state = applyEvent(applyEvent(undefined, trusted), untrusted)!;
    expect([state.pid, state.tmuxPane, state.tmuxSocket]).toEqual([undefined, undefined, undefined]);
  });

  test("turn identifiers and tool call identifiers pair Activity events", () => {
    const events: EventItem[] = records.flatMap((rec, i) => codexAdapter.normalize(rec).map((canonical) => {
      const payload = canonical.payload as Record<string, unknown>;
      return { id: i + 1, sessionId: String(payload.session_id), ts: canonical.ts, event: String(payload.hook_event_name), payload };
    }));
    const turns = buildTurns(events, true);
    expect(turns).toHaveLength(1);
    expect(turns[0]).toMatchObject({ id: "turn-1", prompt: "Inspect files", reply: "Done.", status: "done" });
    const shell = turns[0]!.steps.filter((step) => step.kind === "shell");
    expect(shell).toHaveLength(1);
    expect(shell[0]).toMatchObject({ kind: "shell", name: "Bash", input: "ls", status: "ok" });
  });

  test("interrupt terminates the current turn and unknown native events are ignored", () => {
    const base = records[1]!;
    const interrupt = codexAdapter.normalize({ ...base, payload: { ...(base.payload as object), hook_event_name: "Interrupt" } });
    expect(interrupt[0]!.payload).toMatchObject({ hook_event_name: "Stop", prompt_id: "turn-1" });
    expect(codexAdapter.normalize({ ...base, payload: { hook_event_name: "UnknownEvent" } })).toEqual([]);
  });
});

describe("shared lifecycle contract", () => {
  test.each([
    ["claude", "../../fixtures/claude-code/2.1.326", claudeAdapter],
    ["codex", "../../fixtures/codex/0.180.0", codexAdapter],
  ] as const)("%s normalizes a start, prompt, stop and end", (_name, directory, adapter) => {
    let state: SessionState | undefined;
    const statuses = ["idle", "working", "waiting_for_input", "ended"] as const;
    for (const [i, event] of ["SessionStart", "UserPromptSubmit", "Stop", "SessionEnd"].entries()) {
      const payload = JSON.parse(readFileSync(join(import.meta.dir, directory, `${event}.json`), "utf8"));
      const rec: SpoolRecord = { v: 1, ts: new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString(), payload };
      const normalized = adapter.normalize(rec);
      expect(normalized).toHaveLength(1);
      state = applyEvent(state, normalized[0]!);
      expect(state?.status).toBe(statuses[i]);
    }
  });
});

test("OpenCode assistant steps correlate to one completed Activity turn", async () => {
  const { normalizeOpenCode } = await import("../../src/harness/opencode/normalize");
  const native: Array<{ type: string; data: Record<string, unknown> }> = [{ type: "session.prompt", data: { sessionID: "ses_activity", messageID: "user", prompt: { text: "Inspect files" } } }];
  for (let i = 0; i < 3; i++) for (const phase of ["before", "after"]) native.push({ type: `tool.execute.${phase}`, data: { sessionID: "ses_activity", messageID: `assistant_${i}`, turn_id: "user", id: `call_${i}`, tool: "bash", input: { command: `echo ${i}` }, status: "completed" } });
  native.push({ type: "session.idle", data: { sessionID: "ses_activity", turn_id: "user", last_assistant_message: "Done." } });
  const events: EventItem[] = native.flatMap((payload, i) => normalizeOpenCode({ v: 1, harness: "opencode", ts: new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString(), payload }).map((rec) => {
    const data = rec.payload as Record<string, unknown>;
    return { id: i + 1, sessionId: String(data.session_id), ts: rec.ts, event: String(data.hook_event_name), payload: data };
  }));
  const turns = buildTurns(events, true);
  expect(turns).toHaveLength(1);
  expect(turns[0]).toMatchObject({ id: "user", status: "done", reply: "Done." });
  expect(turns[0]!.steps).toHaveLength(3);
  expect(turns[0]!.steps.every((step) => step.status === "ok")).toBe(true);
});

describe("Antigravity canonical conformance", () => {
  test("no SessionEnd is synthesized when its loop stops", async () => {
    const { antigravityAdapter } = await import("../../src/harness/antigravity");
    const native = (await import("../../fixtures/antigravity/1.6.5/lifecycle.json")).default;
    let state: SessionState | undefined;
    for (const [i, payload] of native.slice(0, 6).entries()) for (const rec of antigravityAdapter.normalize({ v: 1, ts: new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString(), harness: "antigravity", pid: 123, payload })) state = applyEvent(state, rec);
    expect(state?.status).toBe("waiting_for_input");
    expect(state?.pid).toBe(123);
    const later = antigravityAdapter.normalize({ v: 1, ts: "2026-01-01T00:00:08.000Z", harness: "antigravity", pid: 123, payload: native[1] })[0]!;
    state = applyEvent(state, later);
    expect(state?.status).not.toBe("ended");
    expect(checkSession(state!, { alive: () => false, startTime: () => undefined }, "2026-01-01T00:00:09.000Z")).toMatchObject({ status: "ended", endReason: "process_exited" });
  });
});
