import { describe, expect, test } from "bun:test";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createServer } from "node:net";
import { createStore, migrate, openDb } from "../../src/server/db";
import { launchedPanePid, type Enricher } from "../../src/server/enrich";
import { ingestOnce } from "../../src/server/ingest";
import { closeRoute } from "../../src/server/routes/session-actions";
import type { Ctx } from "../../src/server/http";
import { at, session, tmp } from "../helpers";

const fakeGit: Enricher = { gitBranch: () => "main" };
const line = (payload: unknown, seconds: number, extra: Record<string, unknown> = {}) => JSON.stringify({ v: 1, ts: at(seconds), payload, ...extra }) + "\n";
const p = (sessionId: string, event: string, extra: Record<string, unknown> = {}) => ({ session_id: sessionId, hook_event_name: event, cwd: "/work/repo-a", ...extra });
function setup() {
  const home = tmp();
  const spool = join(home, "spool");
  mkdirSync(spool);
  const db = openDb(join(home, "switchboard.db"));
  migrate(db);
  return { spool, store: createStore(db), file: join(spool, "2026-11-27.jsonl") };
}

describe("custom ingest regressions", () => {
  test("stale custom prompts retain the active prompt id, including for denials", () => {
    const { spool, store, file } = setup();
    const custom = (event: string, second: number, extra: Record<string, unknown> = {}) => line(p("native", event, extra), second, { harness: "acme" });
    writeFileSync(file, custom("SessionStart", 1) + custom("UserPromptSubmit", 4, { prompt: "new", prompt_id: "new" }));
    ingestOnce(store, spool, fakeGit);
    appendFileSync(file, custom("UserPromptSubmit", 2, { prompt: "old", prompt_id: "old" }) + custom("PreToolUse", 4, { tool_name: "Read" }) + custom("PermissionDenied", 5, { request_id: "request" }));
    ingestOnce(store, spool, fakeGit);
    expect(store.getSession("acme:native")?.lastPromptId).toBe("new");
    expect(store.eventsFor("acme:native", 20).find((e) => e.event === "PreToolUse")?.payload).toMatchObject({ prompt_id: "new" });
    expect(store.eventsFor("acme:native", 20).find((e) => e.event === "PermissionDenied")?.payload).toMatchObject({ prompt_id: "new" });
  });

  test("different built-in pid harnesses neither supersede nor inherit clear sessions", () => {
    const { spool, store, file } = setup();
    store.putSession(session({ sessionId: "codex-live", harness: "codex", pid: 7 }));
    store.putSession(session({ sessionId: "codex-ended", harness: "codex", pid: 8, status: "ended", endReason: "clear", endedAt: at(2) }));
    writeFileSync(file, line(p("claude-live", "SessionStart"), 3, { pid: 7 }) + line(p("claude-clear", "SessionStart", { source: "clear" }), 3, { pid: 8 }));
    ingestOnce(store, spool, fakeGit);
    expect(store.getSession("codex-live")?.status).toBe("idle");
    expect(store.getSession("claude-live")?.previousSessionId).toBeUndefined();
    expect(store.getSession("claude-clear")?.previousSessionId).toBeUndefined();
  });

  test("custom permission denials inherit the current prompt id", () => {
    const { spool, store, file } = setup();
    const custom = (event: string, second: number, extra: Record<string, unknown> = {}) => line(p("native", event, extra), second, { harness: "acme" });
    writeFileSync(file, custom("UserPromptSubmit", 1, { prompt_id: "turn" }) + custom("PermissionDenied", 2, { request_id: "request" }));
    ingestOnce(store, spool, fakeGit);
    expect(store.eventsFor("acme:native", 20).find((e) => e.event === "PermissionDenied")?.payload).toMatchObject({ prompt_id: "turn" });
  });

  test("pane pid lookups are cached separately for each harness", () => {
    const { spool, store, file } = setup();
    const tmux = { socket: "/tmp/tmux", pane: "%1" };
    writeFileSync(file, line(p("one", "SessionStart"), 1, { harness: "acme", tmux }) + line(p("two", "SessionStart"), 2, { harness: "other", tmux }));
    const calls: string[] = [];
    ingestOnce(store, spool, { ...fakeGit, launchedPanePid: (_socket, _pane, harness) => { calls.push(harness); return harness === "acme" ? 123 : 456; } });
    expect(calls).toEqual(["acme", "other"]);
    expect(store.getSession("acme:one")?.pid).toBe(123);
    expect(store.getSession("other:two")?.pid).toBe(456);
    expect(store.getSession("acme:one")?.status).toBe("idle");
    expect(store.getSession("other:two")?.status).toBe("idle");
  });

  test("a Claude-stamped pane cannot give a custom session a pid or be killed on close", async () => {
    const { spool, store, file } = setup();
    const socket = join(tmp(), "sock");
    const server = createServer();
    await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(socket, resolve); });
    try {
      const calls: string[][] = [];
      const run = (args: string[]) => { calls.push(args); return { code: 0, stdout: "sb-work\t1234\tclaude\n", stderr: "" }; };
      writeFileSync(file, line(p("native", "SessionStart"), 1, { harness: "acme", tmux: { socket, pane: "%1" } }));
      ingestOnce(store, spool, { ...fakeGit, launchedPanePid: (sock, pane, harness) => launchedPanePid(sock, pane, harness, run) });
      expect(store.getSession("acme:native")?.pid).toBeUndefined();
      calls.length = 0;
      const ctx = { deps: { store, terminal: { run } }, launches: new Map() } as unknown as Ctx;
      expect(closeRoute(ctx, "acme:native").status).toBe(200);
      expect(calls).toEqual([]);
    } finally { server.close(); }
  });

});
