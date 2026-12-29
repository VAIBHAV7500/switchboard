import { expect, spyOn, test } from "bun:test";
import { readFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SessionState } from "../../src/core/types";
import { readCodexUsage } from "../../src/harness/codex/usage";

test("Codex rollout usage reads complete token_count records without a process id", () => {
  const dir = mkdtempSync(join(tmpdir(), "codex-usage-conformance-"));
  try {
    const path = join(dir, "rollout.jsonl");
    const fixture = readFileSync(join(import.meta.dir, "../../fixtures/codex/0.180.0/token-count.jsonl"), "utf8");
    writeFileSync(path, `{invalid json}\n${fixture}`);
    const sample = readCodexUsage({ sessionId: "s", nativeTranscriptPath: path } as SessionState);
    expect(sample?.context_window).toMatchObject({ total_input_tokens: 1000, total_output_tokens: 120, context_window_size: 10000, used_percentage: 4 });
    expect(sample?.rate_limits).toMatchObject({ five_hour: { used_percentage: 12, resets_at: 1767229200 }, seven_day: { used_percentage: 24, resets_at: 1767830400 } });
    expect(sample?.cost).toBeUndefined();
    expect(sample?.timestamp).toBe("2026-01-01T00:00:00.000Z");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("unread rollout cursors expire after one hour", () => {
  const dir = mkdtempSync(join(tmpdir(), "codex-usage-expiry-"));
  const now = spyOn(Date, "now").mockReturnValue(1_000_000);
  try {
    const path = join(dir, "rollout.jsonl");
    writeFileSync(path, JSON.stringify({ type: "turn_context", payload: { model: "model" } }) + "\n");
    const session = { sessionId: "s", nativeTranscriptPath: path } as SessionState;
    expect(readCodexUsage(session)?.model?.id).toBe("model");
    rmSync(path);
    now.mockReturnValue(1_000_000 + 3_599_999);
    expect(readCodexUsage(session)?.model?.id).toBe("model");
    now.mockReturnValue(1_000_000 + 3_600_000);
    expect(readCodexUsage(session)).toBeUndefined();
  } finally { now.mockRestore(); rmSync(dir, { recursive: true, force: true }); }
});

test("large rollouts are consumed across bounded polls", () => {
  const dir = mkdtempSync(join(tmpdir(), "codex-usage-large-"));
  try {
    const path = join(dir, "rollout.jsonl");
    const record = JSON.stringify({ type: "turn_context", payload: { model: "final-model" } }) + "\n";
    writeFileSync(path, "{}\n".repeat(1_500_000) + record);
    const session = { sessionId: "s", nativeTranscriptPath: path } as SessionState;
    expect(readCodexUsage(session)).toBeUndefined();
    expect(readCodexUsage(session)?.model?.id).toBe("final-model");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("oversized lines are skipped across polls and later records remain readable", () => {
  const dir = mkdtempSync(join(tmpdir(), "codex-usage-oversized-"));
  try {
    const path = join(dir, "rollout.jsonl");
    const record = JSON.stringify({ type: "turn_context", payload: { model: "after-oversized" } }) + "\n";
    writeFileSync(path, "x".repeat(9 * 1024 * 1024) + "\n" + record);
    const session = { sessionId: "s", nativeTranscriptPath: path } as SessionState;
    expect(readCodexUsage(session)).toBeUndefined();
    expect(readCodexUsage(session)).toBeUndefined();
    expect(readCodexUsage(session)?.model?.id).toBe("after-oversized");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
