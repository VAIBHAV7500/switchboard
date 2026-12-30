import { describe, expect, test } from "bun:test";
import { appendFileSync, existsSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createStore, migrate, openDb } from "../../src/server/db";
import type { Enricher } from "../../src/server/enrich";
import { backfillRepos, ingestOnce, readChunk, settleBackground, TOOL_OUTPUT_MAX, withToolOutputExcerpt } from "../../src/server/ingest";
import { at, session, tmp } from "../helpers";
import { buildTurns } from "../../web/lib/turns";

const fakeGit: Enricher = { gitBranch: () => "main" };
const line = (payload: unknown, seconds: number, extra: Record<string, unknown> = {}) =>
  JSON.stringify({ v: 1, ts: at(seconds), payload, ...extra }) + "\n";
const p = (sessionId: string, event: string, extra: Record<string, unknown> = {}) => ({ session_id: sessionId, hook_event_name: event, cwd: "/work/repo-a", ...extra });

function setup() {
  const home = tmp();
  const spool = join(home, "spool");
  mkdirSync(spool);
  const db = openDb(join(home, "switchboard.db"));
  migrate(db);
  return { spool, store: createStore(db), file: join(spool, "2026-11-27.jsonl") };
}

describe("ingestOnce", () => {
  test("custom sessions stamp missing turn ids across ingests, pair tools, and ignore events after end", () => {
    const { spool, store, file } = setup();
    const custom = (event: string, second: number, extra: Record<string, unknown> = {}) => line(p("native", event, extra), second, { harness: "acme", pid: 999 });
    writeFileSync(file, custom("SessionStart", 1) + custom("UserPromptSubmit", 2, { prompt: "go" }));
    ingestOnce(store, spool, fakeGit);
    appendFileSync(file, custom("PreToolUse", 3, { tool_name: "Bash", tool_use_id: "t1", tool_input: { command: "echo hi" } }) + custom("PostToolUse", 4, { tool_name: "Bash", tool_use_id: "t1", tool_response: "hi" }) + custom("Stop", 5, { last_assistant_message: "Done." }));
    ingestOnce(store, spool, fakeGit);
    const events = store.eventsFor("acme:native", 20);
    const turns = buildTurns(events, true);
    expect(turns).toHaveLength(1);
    expect(turns[0]).toMatchObject({ prompt: "go", reply: "Done.", status: "done" });
    expect(turns[0]!.steps).toHaveLength(1);
    expect(store.getSession("acme:native")?.pid).toBeUndefined();
    appendFileSync(file, custom("SessionEnd", 6) + custom("UserPromptSubmit", 7, { prompt: "ignored" }));
    ingestOnce(store, spool, fakeGit);
    expect(store.getSession("acme:native")?.status).toBe("ended");
    expect(store.eventsFor("acme:native", 20)).toHaveLength(6);
  });

  test("custom pid comes only from the trusted pane lookup and is cached within an ingest", () => {
    const { spool, store, file } = setup();
    const extra = { harness: "acme", pid: 999, tmux: { socket: "/tmp/tmux", pane: "%1" } };
    writeFileSync(file, line(p("native", "SessionStart"), 1, extra) + line(p("native", "UserPromptSubmit", { prompt: "go" }), 2, extra));
    let calls = 0;
    ingestOnce(store, spool, { ...fakeGit, launchedPanePid: () => { calls++; return 123; } });
    expect(store.getSession("acme:native")?.pid).toBe(123);
    expect(calls).toBe(1);
  });

  test("a custom session sharing a pane pid cannot supersede another harness", () => {
    const { spool, store, file } = setup();
    writeFileSync(file, line(p("builtin", "SessionStart"), 1, { pid: 123 }) + line(p("native", "SessionStart"), 2, { harness: "acme", tmux: { socket: "/tmp/tmux", pane: "%1" } }));
    ingestOnce(store, spool, { ...fakeGit, launchedPanePid: () => 123 });
    expect(store.getSession("builtin")?.status).toBe("idle");
    expect(store.getSession("acme:native")?.previousSessionId).toBeUndefined();
    appendFileSync(file, line(p("builtin2", "SessionStart"), 3, { pid: 123 }));
    ingestOnce(store, spool, fakeGit);
    expect(store.getSession("acme:native")?.status).toBe("idle");
    expect(store.getSession("builtin")?.status).toBe("ended");
  });

  test("custom explicit prompt ids are preserved and a resumed session cannot retain an old pid", () => {
    const { spool, store, file } = setup();
    const extra = { harness: "acme", tmux: { socket: "/tmp/tmux", pane: "%1" } };
    writeFileSync(file, line(p("native", "SessionStart"), 1, extra) + line(p("native", "UserPromptSubmit", { prompt: "go", prompt_id: "native-turn" }), 2, extra) + line(p("native", "Stop", { prompt_id: "explicit", last_assistant_message: "done" }), 3, extra));
    ingestOnce(store, spool, { ...fakeGit, launchedPanePid: () => 123 });
    const events = store.eventsFor("acme:native", 20);
    expect(events.find((e) => e.event === "UserPromptSubmit")?.payload).toMatchObject({ prompt_id: "native-turn" });
    expect(events.find((e) => e.event === "Stop")?.payload).toMatchObject({ prompt_id: "explicit" });
    appendFileSync(file, line(p("native", "SessionStart", { source: "resume" }), 4, { harness: "acme", pid: 999 }));
    ingestOnce(store, spool, fakeGit);
    expect(store.getSession("acme:native")?.pid).toBeUndefined();
  });

  test("custom prompts use timestamp ids, disambiguate simultaneous prompts, and stamp permission requests", () => {
    const { spool, store, file } = setup();
    const custom = (event: string, second: number, extra: Record<string, unknown> = {}) => line(p("native", event, extra), second, { harness: "acme" });
    writeFileSync(file, custom("SessionStart", 1) + custom("UserPromptSubmit", 2, { prompt: "one" }) + custom("UserPromptSubmit", 2, { prompt: "two" }) + custom("PermissionRequest", 3, { tool_name: "Bash", tool_use_id: "t" }));
    ingestOnce(store, spool, fakeGit);
    const events = store.eventsFor("acme:native", 20);
    const prompts = events.filter((e) => e.event === "UserPromptSubmit").map((e) => (e.payload as { prompt_id: string }).prompt_id);
    expect(new Set(prompts).size).toBe(2);
    expect(prompts).toContain(`p-${at(2)}`);
    expect(store.getSession("acme:native")?.lastPromptId).toBe((events.find((e) => e.event === "PermissionRequest")!.payload as { prompt_id: string }).prompt_id);
  });
  test("consumes complete lines only; a partial trailing line waits for the next call", () => {
    const { spool, store, file } = setup();
    const second = line(p("s1", "UserPromptSubmit", { prompt: "hi" }), 2);
    writeFileSync(file, line(p("s1", "SessionStart"), 1) + second.slice(0, 20));
    expect(ingestOnce(store, spool, fakeGit).applied).toBe(1);
    appendFileSync(file, second.slice(20));
    expect(ingestOnce(store, spool, fakeGit).applied).toBe(1);
    expect(store.getSession("s1")?.status).toBe("working");
  });

  test("is exactly-once: a second call with no new data applies nothing", () => {
    const { spool, store, file } = setup();
    writeFileSync(file, line(p("s1", "SessionStart"), 1));
    ingestOnce(store, spool, fakeGit);
    expect(ingestOnce(store, spool, fakeGit).applied).toBe(0);
    expect(store.eventsFor("s1", 10)).toHaveLength(1);
  });

  test("skips malformed lines but keeps going and advances past them", () => {
    const { spool, store, file } = setup();
    writeFileSync(file, line(p("s1", "SessionStart"), 1) + "garbage{\n" + line(p("s1", "Stop"), 2));
    const r = ingestOnce(store, spool, fakeGit);
    expect(r).toMatchObject({ lines: 3, applied: 2, skipped: 1 });
    expect(ingestOnce(store, spool, fakeGit).lines).toBe(0);
  });

  test("old /sb:share records (kind: artifact) are passed over without error; the hook events around them still apply", () => {
    const { spool, store, file } = setup();
    const share = line({ session_id: "s1", artifact_id: "0a1b2c3d", name: "plan.md", path: "/x/plan.md", size: 1 }, 2, { kind: "artifact" });
    writeFileSync(file, line(p("s1", "SessionStart"), 1) + share + line(p("s1", "Stop"), 3));
    const r = ingestOnce(store, spool, fakeGit);
    expect(r).toMatchObject({ lines: 3, applied: 2 });
    expect(r).not.toHaveProperty("artifacts");
    expect(store.eventsFor("s1", 10)).toHaveLength(2);
  });

  test("sorts a batch by ts before applying (async hooks write out of order)", () => {
    const { spool, store, file } = setup();
    writeFileSync(file, line(p("s1", "Stop", { last_assistant_message: "done" }), 3) + line(p("s1", "UserPromptSubmit", { prompt: "hi" }), 2));
    ingestOnce(store, spool, fakeGit);
    const s = store.getSession("s1");
    expect(s?.status).toBe("waiting_for_input");
    expect(s?.currentPrompt).toBe("hi");
  });

  test("a new SessionStart from the same pid supersedes the live session (/clear)", () => {
    const { spool, store, file } = setup();
    writeFileSync(file, line(p("A", "SessionStart"), 1, { pid: 7 }) + line(p("B", "SessionStart", { source: "clear" }), 2, { pid: 7 }));
    const r = ingestOnce(store, spool, fakeGit);
    expect(store.getSession("A")).toMatchObject({ status: "ended", endReason: "superseded:clear" });
    expect(store.getSession("B")).toMatchObject({ status: "idle", previousSessionId: "A" });
    expect(r.changed.sort()).toEqual(["A", "B"]);
  });

  test("clear inherits the preceding ended session within ten seconds", () => {
    const { spool, store, file } = setup();
    store.setSessionGroup("A", null);
    writeFileSync(file, line(p("A", "SessionStart"), 1, { pid: 7 }) + line(p("A", "SessionEnd", { reason: "clear" }), 2, { pid: 7 }) + line(p("B", "SessionStart", { source: "clear" }), 3, { pid: 7 }));
    ingestOnce(store, spool, fakeGit);
    expect(store.getSession("B")?.previousSessionId).toBe("A");
    expect(store.getSession("B")?.assignedGroup).toBeNull();
  });

  test("superseding a session clears its background tasks", () => {
    const { spool, store, file } = setup();
    store.putSession(session({ sessionId: "A", pid: 7, status: "background", backgroundTasks: [{ id: "job", tool: "Bash", label: "job", startedAt: at(1) }] }));
    writeFileSync(file, line(p("B", "SessionStart", { source: "clear" }), 2, { pid: 7 }));
    ingestOnce(store, spool, fakeGit);
    expect(store.getSession("A")?.status).toBe("ended");
    expect(store.getSession("A")?.backgroundTasks).toBeUndefined();
  });

  test("a superseded session's running subagents stop with it", () => {
    const { spool, store, file } = setup();
    writeFileSync(
      file,
      line(p("A", "SessionStart"), 1, { pid: 7 }) +
        line(p("A", "SubagentStart", { agent_id: "ag", agent_type: "x" }), 2, { pid: 7 }) +
        line(p("B", "SessionStart", { source: "clear" }), 3, { pid: 7 }),
    );
    ingestOnce(store, spool, fakeGit);
    expect(store.getSession("A")?.subagents).toEqual([{ id: "ag", type: "x", status: "stopped", startedAt: at(2), endedAt: at(3) }]);
  });

  test("subagent events survive the store round trip: call → start → activity → stop, across two ingests", () => {
    const { spool, store, file } = setup();
    writeFileSync(
      file,
      line(p("s1", "SessionStart"), 1) +
        line(p("s1", "PreToolUse", { tool_name: "Agent", tool_input: { subagent_type: "Explore", description: "Find auth", prompt: "…" } }), 2) +
        line(p("s1", "SubagentStart", { agent_id: "ag", agent_type: "Explore" }), 3) +
        line(p("s1", "PreToolUse", { tool_name: "Grep", tool_input: { pattern: "login" }, agent_id: "ag", agent_type: "Explore" }), 4),
    );
    ingestOnce(store, spool, fakeGit);
    expect(store.getSession("s1")?.subagents?.[0]).toMatchObject({ id: "ag", description: "Find auth", status: "running", activity: "Grep: login" });
    appendFileSync(file, line(p("s1", "SubagentStop", { agent_id: "ag", agent_type: "Explore", last_assistant_message: "In auth.ts" }), 5));
    ingestOnce(store, spool, fakeGit);
    expect(store.getSession("s1")?.subagents?.[0]).toMatchObject({ status: "done", lastMessage: "In auth.ts", endedAt: at(5) });
    expect(store.getSession("s1")?.subagents?.[0]?.activity).toBeUndefined();
  });

  test("a file that shrank below the stored offset is re-read from the start", () => {
    const { spool, store, file } = setup();
    writeFileSync(file, line(p("s1", "SessionStart", { pad: "x".repeat(500) }), 1));
    ingestOnce(store, spool, fakeGit);
    writeFileSync(file, line(p("s2", "SessionStart"), 2));
    expect(ingestOnce(store, spool, fakeGit).applied).toBe(1);
    expect(store.getSession("s2")).toBeDefined();
  });

  test("ingests every spool file with independent offsets", () => {
    const { spool, store } = setup();
    writeFileSync(join(spool, "2026-11-26.jsonl"), line(p("old", "SessionStart"), 1));
    writeFileSync(join(spool, "2026-11-27.jsonl"), line(p("new", "SessionStart"), 2));
    expect(ingestOnce(store, spool, fakeGit).applied).toBe(2);
    expect(store.getOffset("2026-11-26.jsonl")).toBeGreaterThan(0);
    expect(store.getOffset("2026-11-27.jsonl")).toBeGreaterThan(0);
  });

  test("enriches SessionStart with the git branch", () => {
    const { spool, store, file } = setup();
    writeFileSync(file, line(p("s1", "SessionStart"), 1));
    ingestOnce(store, spool, fakeGit);
    expect(store.getSession("s1")?.gitBranch).toBe("main");
  });

  test("SessionStart and CwdChanged record the folder's repository (the board's Epic); other events don't look it up", () => {
    const { spool, store, file } = setup();
    const looked: string[] = [];
    const git: Enricher = {
      gitBranch: (cwd) => (cwd.endsWith("-wt") ? "feat/x" : "main"),
      gitRepo: (cwd) => {
        looked.push(cwd);
        return cwd.startsWith("/work/plain") ? undefined : "/work/repo-a";
      },
    };
    writeFileSync(file, line(p("s1", "SessionStart", { cwd: "/work/repo-a-wt" }), 1) + line(p("s1", "UserPromptSubmit", { cwd: "/work/repo-a-wt" }), 2));
    ingestOnce(store, spool, git);
    expect(store.getSession("s1")).toMatchObject({ repoRoot: "/work/repo-a", gitBranch: "feat/x" });
    appendFileSync(file, line(p("s1", "CwdChanged", { cwd: "/work/plain" }), 3));
    ingestOnce(store, spool, git);
    expect(store.getSession("s1")?.repoRoot).toBeUndefined();
    expect(looked).toEqual(["/work/repo-a-wt", "/work/plain"]);
  });

  test("an empty lookup for the same folder (a git timeout) keeps the known repository; a new folder without one clears it", () => {
    const { spool, store, file } = setup();
    let repo: string | undefined = "/work/repo-a";
    const git: Enricher = { gitBranch: () => "main", gitRepo: () => repo };
    writeFileSync(file, line(p("s1", "SessionStart"), 1));
    ingestOnce(store, spool, git);
    repo = undefined;
    appendFileSync(file, line(p("s1", "SessionStart", { source: "resume" }), 2));
    ingestOnce(store, spool, git);
    expect(store.getSession("s1")?.repoRoot).toBe("/work/repo-a");
    appendFileSync(file, line(p("s1", "CwdChanged", { cwd: "/tmp/elsewhere" }), 3));
    ingestOnce(store, spool, git);
    expect(store.getSession("s1")?.repoRoot).toBeUndefined();
  });

  test("a failing repository lookup leaves the session without one; the branch is still recorded", () => {
    const { spool, store, file } = setup();
    writeFileSync(file, line(p("s1", "SessionStart"), 1));
    ingestOnce(store, spool, { gitBranch: () => "main", gitRepo: () => { throw new Error("boom"); } });
    expect(store.getSession("s1")).toMatchObject({ gitBranch: "main" });
    expect(store.getSession("s1")?.repoRoot).toBeUndefined();
  });

  test("backfillRepos fills only shown sessions without a repository, one lookup per folder, keeping their status", () => {
    const { spool, store, file } = setup();
    writeFileSync(
      file,
      line(p("a", "SessionStart"), 1) +
        line(p("b", "SessionStart"), 2) +
        line(p("b", "UserPromptSubmit", { prompt: "go" }), 3) +
        line(p("c", "SessionStart", { cwd: "/work/plain" }), 4) +
        line(p("old", "SessionStart", { cwd: "/work/old" }), 5) +
        line(p("old", "SessionEnd", { cwd: "/work/old" }), 6),
    );
    ingestOnce(store, spool, fakeGit);
    const looked: string[] = [];
    const git: Enricher = { gitBranch: () => "main", gitRepo: (cwd) => (looked.push(cwd), cwd === "/work/plain" ? undefined : `${cwd}-root`) };
    const changed = backfillRepos(store, git, at(10));
    expect(changed.sort()).toEqual(["a", "b"]);
    expect(looked.sort()).toEqual(["/work/plain", "/work/repo-a"]);
    expect(store.getSession("b")).toMatchObject({ repoRoot: "/work/repo-a-root", status: "working" });
    expect(store.getSession("old")?.repoRoot).toBeUndefined();
    expect(backfillRepos(store, git, at(10))).toEqual([]);
    expect(backfillRepos(store, fakeGit, at(10))).toEqual([]);
    let branchLookups = 0;
    backfillRepos(store, { gitBranch: () => (branchLookups++, "x"), gitRepo: () => undefined }, at(10));
    expect(branchLookups).toBe(0);
  });

  test("payloads without session_id are counted but not applied", () => {
    const { spool, store, file } = setup();
    writeFileSync(file, line({ hook_event_name: "Stop" }, 1));
    expect(ingestOnce(store, spool, fakeGit)).toMatchObject({ lines: 1, applied: 0, skipped: 0 });
  });

  test("a missing spool dir is not an error", () => {
    const { store } = setup();
    expect(ingestOnce(store, "/nonexistent/spool", fakeGit).lines).toBe(0);
  });
});

describe("readChunk", () => {
  test("returns nothing and keeps the offset when no newline has been written yet", () => {
    const { file } = setup();
    writeFileSync(file, '{"partial":');
    expect(readChunk(file, 0)).toEqual({ text: "", start: 0, nextOffset: 0 });
  });
});

describe("what is kept", () => {
  test("tool output is kept as a capped text excerpt (tool_output), never the whole response; the database files are owner-only", () => {
    const { spool, store, file } = setup();
    const big = "z".repeat(TOOL_OUTPUT_MAX + 100);
    writeFileSync(file, line(p("s1", "SessionStart"), 1) + line(p("s1", "PostToolUse", { tool_name: "Read", tool_input: { file_path: "/a" }, tool_response: { file: { content: big } } }), 2));
    ingestOnce(store, spool, fakeGit);
    const post = store.eventsFor("s1", 10).find((e) => e.event === "PostToolUse");
    expect(post?.payload).toMatchObject({ tool_name: "Read", tool_input: { file_path: "/a" } });
    expect(post?.payload).not.toHaveProperty("tool_response");
    const out = (post?.payload as { tool_output: string }).tool_output;
    expect(out.length).toBeLessThanOrEqual(TOOL_OUTPUT_MAX);
    const content = (JSON.parse(out) as { file: { content: string } }).file.content;
    expect(content.startsWith("zzz")).toBe(true);
    expect(content).toMatch(/…\[\+\d+ chars\]$/);
    const db = join(spool, "..", "switchboard.db");
    for (const f of [db, `${db}-wal`, `${db}-shm`]) if (existsSync(f)) expect(statSync(f).mode & 0o777).toBe(0o600);
    expect(statSync(db).mode & 0o777).toBe(0o600);
  });

  test("the excerpt reads like the output: Bash's stdout then stderr, MCP's text blocks, plain strings as they are", () => {
    const out = (r: unknown) => (withToolOutputExcerpt({ tool_name: "T", tool_response: r }) as { tool_output: string }).tool_output;
    expect(out({ stdout: "ok", stderr: "warn", interrupted: false })).toBe("ok\nwarn");
    expect(out({ stdout: "", stderr: "only err" })).toBe("only err");
    expect(out([{ type: "text", text: "one" }, { type: "text", text: "two" }])).toBe("one\ntwo");
    expect(out("plain")).toBe("plain");
    expect(out(null)).toBe("null");
    expect(withToolOutputExcerpt({ tool_name: "T" })).toEqual({ tool_name: "T" });
    expect(withToolOutputExcerpt("not an object")).toBe("not an object");
  });
});

describe("a structured response is kept as JSON that still parses", () => {
  const out = (r: unknown) => (withToolOutputExcerpt({ tool_name: "T", tool_response: r }) as { tool_output: string }).tool_output;
  const url = (i: number) => `https://example.com/questions/${i}/a-page-title-that-is-fairly-long`;

  test("one that fits is kept whole, as compact JSON", () => {
    const r = { bytes: 15618, code: 200, codeText: "OK", result: "**Answer**", url: "https://a.dev/x" };
    expect(out(r)).toBe(JSON.stringify(r));
    expect(out(undefined)).toBe("");
  });

  test("too long: the longest string is shortened, saying by how much; short ones (paths, URLs) stay whole", () => {
    const r = { query: "q", results: [{ content: [{ title: "T", url: url(1) }] }, "summary ".repeat(1000)], durationSeconds: 2 };
    const text = out(r);
    expect(text.length).toBeLessThanOrEqual(TOOL_OUTPUT_MAX);
    const kept = JSON.parse(text) as { query: string; results: [{ content: [{ url: string }] }, string]; durationSeconds: number };
    expect(kept.results[0].content[0].url).toBe(url(1));
    expect(kept.results[1]).toMatch(/^summary summary .*…\[\+\d+ chars\]$/);
    expect(kept.durationSeconds).toBe(2);
  });

  test("many short items: the list is cut, saying how many went, and each item it keeps is whole", () => {
    const filenames = Array.from({ length: 300 }, (_, i) => `/Users/me/project/src/components/file-${i}.tsx`);
    const text = out({ filenames, numFiles: 300, truncated: false });
    expect(text.length).toBeLessThanOrEqual(TOOL_OUTPUT_MAX);
    const kept = (JSON.parse(text) as { filenames: string[]; numFiles: number }).filenames;
    expect(kept.slice(0, -1)).toEqual(filenames.slice(0, kept.length - 1));
    expect(kept.at(-1)).toBe(`…[+${300 - (kept.length - 1)} items]`);
    expect(kept.length).toBeGreaterThan(40);
  });

  test("when lists must be cut too, links and paths stay whole and each long string still keeps its first 200 characters", () => {
    const links = Array.from({ length: 40 }, (_, i) => ({ title: `Result ${i}`, url: url(i) }));
    const text = out({ results: [{ content: links }, "summary ".repeat(250)] });
    expect(text.length).toBeLessThanOrEqual(TOOL_OUTPUT_MAX);
    const [list, summary] = (JSON.parse(text) as { results: [{ content: ({ url: string } | string)[] }, string] }).results;
    expect(list.content.at(-1)).toMatch(/^…\[\+\d+ items\]$/);
    expect(list.content.slice(0, -1).every((l, i) => typeof l === "object" && l.url === url(i))).toBe(true);
    expect(summary).toStartWith("summary ".repeat(25));
  });

  test("when nothing fits (too many fields), it falls back to indented JSON cut at the cap, with the note", () => {
    const wide = Object.fromEntries(Array.from({ length: 200 }, (_, i) => [`field_${i}`, "v".repeat(40)]));
    const text = out(wide);
    expect(text.startsWith('{\n  "field_0"')).toBe(true);
    expect(text).toEndWith(`… (cut at ${TOOL_OUTPUT_MAX} characters)`);
  });
});

describe("a file edit's output is its patch", () => {
  const out = (r: unknown) => (withToolOutputExcerpt({ tool_name: "Edit", tool_response: r }) as { tool_output: string }).tool_output;
  const hunk = (oldStart: number, newStart: number, lines: unknown[]) => ({ oldStart, oldLines: 2, newStart, newLines: 2, lines });

  test("Edit: the hunks as a unified diff; the whole old file and the old and new strings are left out", () => {
    const text = out({
      filePath: "/a.tsx",
      oldString: "OLD-STRING",
      newString: "NEW-STRING",
      originalFile: "THE-WHOLE-OLD-FILE",
      structuredPatch: [hunk(139, 139, ["   </Choices>", '-  <p role="alert">', '+  <ErrorText role="alert">'])],
      userModified: false,
      replaceAll: false,
    });
    expect(text).toBe('@@ -139,2 +139,2 @@\n   </Choices>\n-  <p role="alert">\n+  <ErrorText role="alert">');
    for (const left of ["THE-WHOLE-OLD-FILE", "OLD-STRING", "NEW-STRING", "filePath"]) expect(text).not.toContain(left);
  });

  test("several hunks in order; 'No newline at end of file' kept; malformed hunks and lines dropped", () => {
    const text = out({ structuredPatch: [hunk(1, 1, ["-a", "+b", 7]), "junk", hunk(40, 40, [" x", "+y", "\\ No newline at end of file"])] });
    expect(text).toBe("@@ -1,2 +1,2 @@\n-a\n+b\n@@ -40,2 +40,2 @@\n x\n+y\n\\ No newline at end of file");
  });

  test("Write: an update is its hunks; a new file is its content as added lines from line 1", () => {
    expect(out({ type: "update", filePath: "/a", content: "NEW", originalFile: "OLD", structuredPatch: [hunk(3, 3, ["-old", "+new"])] })).toBe("@@ -3,2 +3,2 @@\n-old\n+new");
    expect(out({ type: "create", filePath: "/a", content: "one\n\nthree\n", structuredPatch: [], originalFile: null })).toBe("@@ -0,0 +1,3 @@\n+one\n+\n+three");
  });

  test("nothing to show when nothing changed: an empty new file, or an empty patch", () => {
    expect(out({ type: "create", content: "", structuredPatch: [] })).toBe("");
    expect(out({ type: "update", content: "same", structuredPatch: [] })).toBe("");
  });

  test("a long patch is still cut at the cap, with the note", () => {
    const text = out({ structuredPatch: [hunk(1, 1, Array.from({ length: 2000 }, (_, i) => `+line ${i}`))] });
    expect(text.startsWith("@@ -1,2 +1,2 @@\n+line 0\n")).toBe(true);
    expect(text).toEndWith(`… (cut at ${TOOL_OUTPUT_MAX} characters)`);
  });

  test("a structuredPatch that isn't a list is no patch: the response stays JSON", () => {
    expect(JSON.parse(out({ structuredPatch: "x" }))).toEqual({ structuredPatch: "x" });
  });
});

describe("ingestOnce — transcript", () => {
  const t = (o: unknown) => JSON.stringify(o) + "\n";
  test("merges the transcript's title and, while working, Claude's latest sentence; ended sessions aren't read", () => {
    const { spool, store, file } = setup();
    const transcript = join(tmp(), "t.jsonl");
    writeFileSync(transcript, t({ type: "ai-title", aiTitle: "Fix login" }) + t({ type: "assistant", message: { content: [{ type: "text", text: "Running the tests" }] } }));
    writeFileSync(file, line(p("s1", "SessionStart", { transcript_path: transcript }), 1) + line(p("s1", "UserPromptSubmit", { prompt: "go" }), 2));
    ingestOnce(store, spool, fakeGit);
    expect(store.getSession("s1")).toMatchObject({ aiTitle: "Fix login", narration: "Running the tests" });

    appendFileSync(transcript, t({ type: "custom-title", customTitle: "Renamed" }));
    appendFileSync(file, line(p("s1", "PreToolUse", { tool_name: "Bash" }), 3));
    ingestOnce(store, spool, fakeGit);
    expect(store.getSession("s1")).toMatchObject({ aiTitle: "Fix login", customTitle: "Renamed", narration: "Running the tests" });

    const toolUse = t({ type: "assistant", message: { content: [{ type: "tool_use" }] } });
    appendFileSync(transcript, toolUse + toolUse);
    appendFileSync(file, line(p("s1", "PreToolUse", { tool_name: "Bash" }), 3.5));
    ingestOnce(store, spool, fakeGit);
    appendFileSync(transcript, toolUse);
    appendFileSync(file, line(p("s1", "PreToolUse", { tool_name: "Bash" }), 3.6));
    ingestOnce(store, spool, fakeGit);
    expect(store.getSession("s1")?.narrationToolsAgo).toBe(3);

    appendFileSync(transcript, t({ type: "custom-title", customTitle: "After end" }));
    appendFileSync(file, line(p("s1", "SessionEnd", { reason: "exit" }), 4));
    ingestOnce(store, spool, fakeGit);
    expect(store.getSession("s1")?.customTitle).toBe("Renamed");
  });

  test("a missing transcript leaves the session as it was", () => {
    const { spool, store, file } = setup();
    writeFileSync(file, line(p("s2", "SessionStart", { transcript_path: "/nonexistent/x.jsonl" }), 1));
    ingestOnce(store, spool, fakeGit);
    expect(store.getSession("s2")?.aiTitle).toBeUndefined();
  });
});

describe("settleBackground", () => {
  test("closes killed jobs from a transcript without a hook and publishes the changed session once", () => {
    const { store } = setup();
    const transcript = join(tmp(), "t.jsonl");
    writeFileSync(transcript, JSON.stringify({ type: "queue-operation", operation: "enqueue", timestamp: at(5), content: "<task-notification><task-id>job</task-id><status>killed</status></task-notification>" }) + "\n");
    store.putSession(session({ sessionId: "s", status: "background", statusTs: at(2), transcriptPath: transcript, backgroundTasks: [{ id: "job", tool: "Bash", label: "job", startedAt: at(1) }] }));
    expect(settleBackground(store, at(10))).toEqual(["s"]);
    expect(store.getSession("s")).toMatchObject({ status: "waiting_for_input", statusTs: at(5) });
    expect(store.getSession("s")?.backgroundTasks).toBeUndefined();
    expect(settleBackground(store, at(11))).toEqual([]);
  });

  test("leaves sessions with other statuses alone", () => {
    const { store } = setup();
    const transcript = join(tmp(), "t.jsonl");
    writeFileSync(transcript, JSON.stringify({ type: "queue-operation", operation: "enqueue", timestamp: at(5), content: "<task-notification><task-id>job</task-id><status>killed</status></task-notification>" }) + "\n");
    for (const status of ["idle", "working", "waiting_for_input"] as const) {
      store.putSession(session({ sessionId: status, status, transcriptPath: transcript, backgroundTasks: [{ id: "job", tool: "Bash", label: "job", startedAt: at(1), expiresAt: at(4) }] }));
    }
    expect(settleBackground(store, at(10))).toEqual([]);
    for (const status of ["idle", "working", "waiting_for_input"] as const) {
      expect(store.getSession(status)?.status).toBe(status);
      expect(store.getSession(status)?.backgroundTasks).toHaveLength(1);
    }
  });

  test("stops a killed running subagent and settles to waiting", () => {
    const { store } = setup();
    const transcript = join(tmp(), "t.jsonl");
    writeFileSync(transcript, JSON.stringify({ type: "queue-operation", operation: "enqueue", timestamp: at(5), content: "<task-notification><task-id>agent</task-id><status>killed</status></task-notification>" }) + "\n");
    store.putSession(session({ sessionId: "s", status: "background", statusTs: at(2), transcriptPath: transcript, subagents: [{ id: "agent", status: "running", startedAt: at(1), activity: "working" }] }));
    expect(settleBackground(store, at(10))).toEqual(["s"]);
    expect(store.getSession("s")).toMatchObject({ status: "waiting_for_input", statusTs: at(5), subagents: [{ id: "agent", status: "stopped", endedAt: at(5) }] });
    expect(store.getSession("s")?.subagents?.[0]?.activity).toBeUndefined();
  });

  test("expires monitors at their actual expiry, preserving other pending jobs", () => {
    const { store } = setup();
    const task = (id: string, expiresAt?: string) => ({ id, tool: "Bash", label: id, startedAt: at(1), expiresAt });
    store.putSession(session({ sessionId: "s", status: "background", statusTs: at(2), backgroundTasks: [task("first", at(4)), task("last", at(6))] }));
    expect(settleBackground(store, at(5))).toEqual(["s"]);
    expect(store.getSession("s")?.status).toBe("background");
    expect(settleBackground(store, at(20))).toEqual(["s"]);
    expect(store.getSession("s")).toMatchObject({ status: "waiting_for_input", statusTs: at(6) });
  });
});
