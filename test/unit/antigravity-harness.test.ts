import { afterEach, expect, test } from "bun:test";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import lifecycle from "../../fixtures/antigravity/1.6.5/lifecycle.json";
import { buildLine } from "../../plugin-marketplace/sb/scripts/sb-hook";
import { BUILTIN_HARNESS_IDS } from "../../src/core/harnesses";
import { applyEvent } from "../../src/core/state";
import type { SpoolRecord, SessionState } from "../../src/core/types";
import { antigravityAdapter as adapter } from "../../src/harness/antigravity";
import { antigravityHooksPath, doctorAntigravity, installAntigravity, uninstallAntigravity } from "../../src/harness/antigravity/install";
import { canonicalAntigravityTool as tool, normalizeAntigravity as normalize } from "../../src/harness/antigravity/normalize";
import { validateManifest } from "../../src/harness/manifest/schema";
import { adapterFor } from "../../src/harness/registry";
import { createStore, migrate, openDb } from "../../src/server/db";
import { ingestOnce } from "../../src/server/ingest";
import { harnessCommand } from "../../src/cli/harness";
import { resumeArgs } from "../../src/server/launcher";
import { buildTurns } from "../../web/lib/turns";

const dirs: string[] = [];
function context() { const home = mkdtempSync(join(tmpdir(), "sb-agy-")); dirs.push(home); return { env: { HOME: home, SWITCHBOARD_HOME: join(home, "sb"), PATH: "" }, repoRoot: "/tmp/repo with space" }; }
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const rec = (payload: unknown, i = 0): SpoolRecord => ({ v: 1, ts: new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString(), harness: "antigravity", pid: 42, payload });

test("lifecycle normalizes canonical events and preserves native transcript", () => {
  let state: SessionState | undefined;
  const statuses: string[] = [];
  for (const [i, payload] of lifecycle.slice(0, 6).entries()) {
    for (const event of normalize(rec(payload, i))) {
      expect(event.payload).toHaveProperty("session_id"); expect(event.payload).toHaveProperty("hook_event_name");
      expect(event.payload).not.toHaveProperty("conversationId"); expect(event.payload).not.toHaveProperty("hookEventName");
      state = applyEvent(state, event); statuses.push(state!.status);
    }
  }
  expect(statuses).toEqual(["idle", "working", "working", "working", "waiting_for_input"]);
  expect(state?.transcriptPath).toBeUndefined(); expect(state?.nativeTranscriptPath).toBe(lifecycle[0]!.transcriptPath);
  expect(state?.status).not.toBe("ended");
  expect(applyEvent(state, normalize(rec(lifecycle[6], 7))[0]!)?.status).toBe("error");
});

test("unsupported, malformed and missing identity records", () => {
  for (const payload of [null, [], {}, { hookEventName: "SessionStart" }, { conversationId: "x", hookEventName: "PostInvocation" }, { conversationId: "x", hookEventName: "other" }, { conversationId: "x", hookEventName: "PreInvocation", invocationNum: 1 }]) expect(normalize(rec(payload))).toEqual([]);
  const missing = { ...rec(lifecycle[0]), pid: undefined }; expect(normalize(missing)[0]?.identityUnavailable).toBe(true);
  const kind = { ...missing, kind: "binding" as const }; expect(normalize(kind)).toEqual([kind]);
});

test("tool mappings, failure, and subagent identity isolation", () => {
  expect(tool("run_command", { CommandLine: "cat a.txt", Cwd: "/w", Extra: 1 })).toEqual({ toolName: "Bash", toolInput: { command: "cat a.txt", cwd: "/w", Extra: 1 } });
  for (const name of ["edit_file", "replace_file_content", "multi_replace_file_content"]) expect(tool(name, { TargetFile: "a" })).toMatchObject({ toolName: "Edit", toolInput: { file_path: "a" } });
  for (const name of ["write_file", "write_to_file"]) expect(tool(name, { Path: "a", Content: "x" })).toMatchObject({ toolName: "Write", toolInput: { file_path: "a", content: "x" } });
  expect(tool("read_file", { Path: "a" })).toEqual({ toolName: "read_file", toolInput: { Path: "a" } });
  const failure = normalize(rec({ ...lifecycle[3], error: "failed" }))[0]!; expect(failure.payload).toMatchObject({ hook_event_name: "PostToolUseFailure", tool_use_id: "toolu_01", error: "failed" });
  const child = normalize({ ...rec({ ...lifecycle[2], rootConversationId: "root", conversationId: "child" }), tmux: { socket: "/s", pane: "%1" }, identityUnavailable: true })[0]!;
  expect(child.payload).toMatchObject({ session_id: "root", agent_id: "child" }); expect(child.pid).toBeUndefined(); expect(child.tmux).toBeUndefined(); expect(child.identityUnavailable).toBeUndefined();
  expect(normalize(rec({ ...lifecycle[0], rootConversationId: "root", conversationId: "child" }))[0]?.payload).toMatchObject({ hook_event_name: "SubagentStart" });
  expect(normalize(rec({ ...lifecycle[5], rootConversationId: "root", conversationId: "child" }))[0]?.payload).toMatchObject({ hook_event_name: "SubagentStop" });
});

test("launch, dialogs, descriptor and reserved manifest id", () => {
  expect(BUILTIN_HARNESS_IDS).toContain("antigravity"); expect(adapterFor("antigravity")).toBe(adapter);
  expect(adapter.descriptor.caps).toEqual({ input: true, rename: false, liveModel: false, liveEffort: false, mode: false, costUsd: false, transcript: false, menu: false });
  const shown = harnessCommand(["show", "antigravity"], "/nonexistent", "/tmp", { PATH: "" });
  expect(shown.code).toBe(0); expect(shown.text).toContain("resume: yes");
  expect(shown.text).toContain('"--conversation","SESSION_ID"');
  expect([...adapter.launch.args({}), ...resumeArgs(lifecycle[0]!.conversationId, "antigravity")]).toEqual(["--no-server", "--conversation", lifecycle[0]!.conversationId]);
  expect(adapter.launch.resume).toBe(true); expect(adapter.launch.args({})).toEqual(["--no-server"]); expect(adapter.launch.args({ model: "m", effort: "high" })).toEqual(["--no-server", "--model", "m", "--effort", "high"]);
  const id = lifecycle[0]!.conversationId; expect(adapter.launch.resumeArgs(id)).toEqual(["--conversation", id]); expect(adapter.launch.sessionIdRe.test(id)).toBe(true); expect(adapter.launch.sessionIdRe.test(`${id};oops`)).toBe(false);
  for (const dialog of ["Do you trust the contents of this project?", "Yes, I trust this folder", "Run this command?", "Allow access to this file?", "Allow access to this URL?", "Allow calling this tool?", "Yes, allow once", "Yes, grant permission", "Yes, allow tool call", "Yes, accept this change"]) expect(adapter.terminal.dialogRe.test(dialog)).toBe(true);
  expect(adapter.terminal.dialogRe.test("ordinary output")).toBe(false);
  expect(validateManifest({ protocol: 1, id: "antigravity", label: "A" }).ok).toBe(false);
});

test("install, reinstall, restore and preserve unrelated edits", () => {
  const ctx = context(), path = antigravityHooksPath(ctx.env); mkdirSync(join(ctx.env.HOME, ".gemini", "config"), { recursive: true });
  const original = '{ "another": { "enabled": false } }\n'; writeFileSync(path, original);
  expect(installAntigravity(ctx)[0]?.ok).toBe(true); const first = readFileSync(path, "utf8");
  expect(installAntigravity(ctx)[0]?.ok).toBe(true); expect(readFileSync(path, "utf8")).toBe(first);
  expect(JSON.parse(first).another.enabled).toBe(false); expect(uninstallAntigravity(ctx)[0]?.ok).toBe(true); expect(readFileSync(path, "utf8")).toBe(original);
  expect(installAntigravity(ctx)[0]?.ok).toBe(true); const changed = JSON.parse(readFileSync(path, "utf8")); changed.newHook = {}; writeFileSync(path, JSON.stringify(changed));
  expect(uninstallAntigravity(ctx)[0]?.ok).toBe(true); expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ another: { enabled: false }, newHook: {} });
  expect(uninstallAntigravity(ctx)[0]?.detail).toBe("Not installed");
});

test("empty install and conflicts leave data and snapshots safe", () => {
  const ctx = context(), path = antigravityHooksPath(ctx.env), snap = join(ctx.env.SWITCHBOARD_HOME, "backups", "antigravity-hooks.json");
  expect(installAntigravity(ctx)[0]?.ok).toBe(true); expect(uninstallAntigravity(ctx)[0]?.ok).toBe(true); expect(existsSync(path)).toBe(false);
  for (const bad of ["{", "[]", '{"switchboard":{"Stop":[{"command":"user"}]}}']) { writeFileSync(path, bad); expect(installAntigravity(ctx)[0]?.ok).toBe(false); expect(readFileSync(path, "utf8")).toBe(bad); }
  writeFileSync(path, "{}"); expect(installAntigravity(ctx)[0]?.ok).toBe(true);
  const changed = JSON.parse(readFileSync(path, "utf8")); changed.switchboard.Stop = []; writeFileSync(path, JSON.stringify(changed));
  expect(uninstallAntigravity(ctx)[0]?.ok).toBe(false); expect(existsSync(snap)).toBe(true);
  writeFileSync(path, "{"); expect(uninstallAntigravity(ctx)[0]?.ok).toBe(false); rmSync(path); expect(uninstallAntigravity(ctx)[0]?.ok).toBe(false); expect(existsSync(snap)).toBe(true);
});

test("doctor checks supported version and installed hooks", async () => {
  const ctx = context();
  const run = (version: string) => ({ ...ctx, doctorDeps: { env: ctx.env, repoRoot: ctx.repoRoot, now: 0, fetchHealth: async () => false, run: () => ({ stdout: version, stderr: "", code: 0 }) } });
  expect((await doctorAntigravity(run("1.6.5"))).map(c => c.level)).toEqual(["ok", "fail", "warn", "warn"]);
  installAntigravity(ctx); expect((await doctorAntigravity(run("2.0.0"))).map(c => c.level)).toEqual(["warn", "ok", "warn", "warn"]);
});

test("oversized shim retains native identifiers and tool identity", () => {
  const payload = { ...lifecycle[2], padding: Array(100).fill("x".repeat(2000)) };
  const line = buildLine(payload, { ts: rec(payload).ts, pid: 42, env: {}, harness: "antigravity" });
  const parsed = JSON.parse(line); expect(parsed.payload.truncated).toBe(true); expect(parsed.payload.toolCall).toEqual({ id: "toolu_01", name: "run_command" });
  expect(normalize(parsed)[0]?.payload).toMatchObject({ hook_event_name: "PreToolUse", session_id: lifecycle[0]!.conversationId, tool_use_id: "toolu_01" });
  const longPrompt = { ...lifecycle[1], lastUserInput: "p".repeat(10000), padding: Array(100).fill("x".repeat(2000)) };
  const prompt = JSON.parse(buildLine(longPrompt, { ts: rec(longPrompt).ts, pid: 42, env: {}, harness: "antigravity" }));
  expect((normalize(prompt)[0]!.payload as { prompt: string }).prompt.length).toBeLessThan(2100);
});

test("shim through ingest pairs turns and keeps trusted hook pid", () => {
  const ctx = context(), spool = join(ctx.env.HOME, "spool"); mkdirSync(spool); const db = openDb(join(ctx.env.HOME, "db")); migrate(db); const store = createStore(db);
  const lines = lifecycle.slice(0, 6).map((payload, i) => buildLine(payload, { ts: rec(payload, i).ts, pid: 42, env: { TMUX: "/s,1,0", TMUX_PANE: "%1" }, harness: "antigravity" })).join("");
  writeFileSync(join(spool, "2026-01-01.jsonl"), lines); let calls = 0;
  ingestOnce(store, spool, { gitBranch: () => undefined, launchedPanePid: () => { calls++; return 99; } });
  const id = lifecycle[0]!.conversationId; expect(store.getSession(id)?.pid).toBe(42); expect(calls).toBe(0);
  const turns = buildTurns(store.eventsFor(id, 20), true); expect(turns).toHaveLength(1); expect(turns[0]?.prompt).toBe(lifecycle[1]!.lastUserInput); expect(turns[0]?.steps[0]).toMatchObject({ kind: "shell", input: "cat a.txt", status: "ok" });
});

test("failed native tool produces a failed activity step", () => {
  const ctx = context(), spool = join(ctx.env.HOME, "spool"); mkdirSync(spool); const db = openDb(join(ctx.env.HOME, "db")); migrate(db); const store = createStore(db);
  const native = [lifecycle[0], lifecycle[1], lifecycle[2], { ...lifecycle[3], error: "failed" }, lifecycle[5]];
  writeFileSync(join(spool, "2026-01-01.jsonl"), native.map((payload, i) => buildLine(payload, { ts: rec(payload, i).ts, pid: 42, env: {}, harness: "antigravity" })).join(""));
  ingestOnce(store, spool, { gitBranch: () => undefined });
  expect(buildTurns(store.eventsFor(lifecycle[0]!.conversationId, 20), true)[0]?.steps[0]).toMatchObject({ status: "failed" });
});


test("snapshot write failure leaves existing hooks unchanged", () => {
  const ctx = context(), path = antigravityHooksPath(ctx.env), backup = join(ctx.env.SWITCHBOARD_HOME, "backups", "antigravity-hooks.json");
  mkdirSync(join(ctx.env.HOME, ".gemini", "config"), { recursive: true }); writeFileSync(path, '{"other":true}');
  mkdirSync(backup, { recursive: true });
  expect(installAntigravity(ctx)[0]?.ok).toBe(false); expect(readFileSync(path, "utf8")).toBe('{"other":true}');
});


test("symlink and permissions survive install, restore and unrelated edits", () => {
  const ctx = context(), path = antigravityHooksPath(ctx.env), target = join(ctx.env.HOME, "real-hooks.json");
  mkdirSync(join(ctx.env.HOME, ".gemini", "config"), { recursive: true });
  const original = '{ "other": true }\n'; writeFileSync(target, original, { mode: 0o600 }); symlinkSync(target, path);
  expect(installAntigravity(ctx)[0]?.ok).toBe(true); expect(lstatSync(path).isSymbolicLink()).toBe(true); expect(statSync(target).mode & 0o777).toBe(0o600);
  expect(uninstallAntigravity(ctx)[0]?.ok).toBe(true); expect(lstatSync(path).isSymbolicLink()).toBe(true); expect(readFileSync(target, "utf8")).toBe(original); expect(statSync(target).mode & 0o777).toBe(0o600);
  expect(installAntigravity(ctx)[0]?.ok).toBe(true); const edited = JSON.parse(readFileSync(target, "utf8")); edited.extra = true; writeFileSync(target, JSON.stringify(edited));
  expect(uninstallAntigravity(ctx)[0]?.ok).toBe(true); expect(lstatSync(path).isSymbolicLink()).toBe(true); expect(JSON.parse(readFileSync(target, "utf8"))).toEqual({ other: true, extra: true }); expect(statSync(target).mode & 0o777).toBe(0o600);
});

test("empty native errors succeed and nonempty errors fail activity steps", () => {
  for (const [error, expected] of [["", "ok"], ["   ", "ok"], ["exit status 1", "failed"]] as const) {
    const ctx = context(), spool = join(ctx.env.HOME, "spool"); mkdirSync(spool); const db = openDb(join(ctx.env.HOME, "db")); migrate(db); const store = createStore(db);
    const native = [lifecycle[0], lifecycle[1], lifecycle[2], { ...lifecycle[3], error }, lifecycle[5]];
    writeFileSync(join(spool, "2026-01-01.jsonl"), native.map((payload, i) => buildLine(payload, { ts: rec(payload, i).ts, pid: 42, env: {}, harness: "antigravity" })).join(""));
    ingestOnce(store, spool, { gitBranch: () => undefined });
    expect(buildTurns(store.eventsFor(lifecycle[0]!.conversationId, 20), true)[0]?.steps[0]?.status).toBe(expected);
    expect(normalize(rec(native[3]))[0]?.payload).toMatchObject({ hook_event_name: expected === "ok" ? "PostToolUse" : "PostToolUseFailure" });
  }
  for (const reason of ["ERROR", "NO_TOOL_CALL"]) for (const error of ["", "  "]) expect(normalize(rec({ ...lifecycle[5], terminationReason: reason, error }))[0]?.payload).not.toHaveProperty("error");
});
