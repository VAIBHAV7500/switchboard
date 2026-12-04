import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createStore, migrate, openDb } from "../../src/server/db";
import type { Enricher } from "../../src/server/enrich";
import { ingestOnce } from "../../src/server/ingest";
import { nestChildren, subagentSummary } from "../../web/lib/board";
import { at, session, tmp } from "../helpers";

/** A process tree as child → parent pid. */
const tree = (parents: Record<number, number>): Enricher => ({ gitBranch: () => "main", parentPid: (pid) => parents[pid] });
const line = (payload: unknown, seconds: number, pid: number) => JSON.stringify({ v: 1, ts: at(seconds), pid, payload }) + "\n";
const ev = (sessionId: string, event: string, extra: Record<string, unknown> = {}) => ({ session_id: sessionId, hook_event_name: event, cwd: "/work/repo-a", ...extra });

function run(lines: string, enrich: Enricher) {
  const home = tmp();
  const spool = join(home, "spool");
  mkdirSync(spool);
  const db = openDb(join(home, "switchboard.db"));
  migrate(db);
  const store = createStore(db);
  writeFileSync(join(spool, "2026-11-27.jsonl"), lines);
  ingestOnce(store, spool, enrich);
  return store;
}

describe("ingest: finding the session that started a claude process", () => {
  test("a claude run by an agent's shell is linked to the agent's session", () => {
    const store = run(line(ev("parent", "SessionStart"), 1, 100) + line(ev("child", "SessionStart"), 2, 300), tree({ 300: 200, 200: 100, 100: 1 }));
    expect(store.getSession("child")?.parentSessionId).toBe("parent");
    expect(store.getSession("parent")?.parentSessionId).toBeUndefined();
  });

  test("the link survives the child's later events", () => {
    const store = run(line(ev("parent", "SessionStart"), 1, 100) + line(ev("child", "SessionStart"), 2, 300) + line(ev("child", "UserPromptSubmit", { prompt: "go" }), 3, 300), tree({ 300: 100 }));
    expect(store.getSession("child")?.parentSessionId).toBe("parent");
  });

  test("a claude with no claude ancestor stays a main session", () => {
    const store = run(line(ev("parent", "SessionStart"), 1, 100) + line(ev("other", "SessionStart"), 2, 300), tree({ 300: 50, 50: 1 }));
    expect(store.getSession("other")?.parentSessionId).toBeUndefined();
  });

  test("an ended session is never a parent", () => {
    const store = run(line(ev("parent", "SessionStart"), 1, 100) + line(ev("parent", "SessionEnd", { reason: "other" }), 2, 100) + line(ev("child", "SessionStart"), 3, 300), tree({ 300: 100 }));
    expect(store.getSession("child")?.parentSessionId).toBeUndefined();
  });

  test("a failing or missing process lookup leaves the session unlinked", () => {
    const lines = line(ev("parent", "SessionStart"), 1, 100) + line(ev("child", "SessionStart"), 2, 300);
    const throwing: Enricher = { gitBranch: () => "main", parentPid: () => { throw new Error("ps failed"); } };
    expect(run(lines, throwing).getSession("child")?.parentSessionId).toBeUndefined();
    expect(run(lines, { gitBranch: () => "main" }).getSession("child")?.parentSessionId).toBeUndefined();
  });

  test("a process tree loop stops instead of spinning", () => {
    const store = run(line(ev("child", "SessionStart"), 1, 300), tree({ 300: 400, 400: 300 }));
    expect(store.getSession("child")?.parentSessionId).toBeUndefined();
  });
});

describe("board: child sessions live inside their parent", () => {
  const parent = session({ sessionId: "p", startedAt: at(1) });
  const child = session({ sessionId: "c", parentSessionId: "p", startedAt: at(2), status: "working", currentActivity: "Bash: npm test", customTitle: "Run tests" });

  test("a child is not a card; its parent lists it as a running subagent", () => {
    const { top, byId } = nestChildren([parent, child]);
    expect(top.map((s) => s.sessionId)).toEqual(["p"]);
    expect(byId.p?.subagents).toEqual([expect.objectContaining({ id: "c", sessionId: "c", status: "running", description: "Run tests", activity: "Bash: npm test" })]);
    expect(subagentSummary(byId.p!)?.label).toBe("1 subagent: 1 running");
  });

  test("an ended child is done", () => {
    const { byId } = nestChildren([parent, { ...child, status: "ended", endedAt: at(9) }]);
    expect(byId.p?.subagents?.[0]).toMatchObject({ status: "done", endedAt: at(9) });
  });

  test("a child waiting on a permission says so", () => {
    const { byId } = nestChildren([parent, { ...child, status: "needs_approval", pendingPermission: { toolName: "Bash", summary: "Bash: rm x", since: at(3) } }]);
    expect(byId.p?.subagents?.[0]?.activity).toBe("Needs approval: Bash: rm x");
  });

  test("the link follows a parent that was /clear-ed into a new session", () => {
    const old = { ...parent, status: "ended" as const };
    const next = session({ sessionId: "p2", previousSessionId: "p", startedAt: at(5) });
    const { top, byId } = nestChildren([old, next, child]);
    expect(top.map((s) => s.sessionId).sort()).toEqual(["p", "p2"]);
    expect(byId.p2?.subagents?.map((a) => a.id)).toEqual(["c"]);
  });

  test("a child whose parent isn't loaded stays on the board", () => {
    expect(nestChildren([child]).top.map((s) => s.sessionId)).toEqual(["c"]);
  });

  test("child sessions merge with in-process subagents by start time", () => {
    const withAgent = { ...parent, subagents: [{ id: "a1", status: "done" as const, startedAt: at(3) }] };
    const { byId } = nestChildren([withAgent, child]);
    expect(byId.p?.subagents?.map((a) => a.id)).toEqual(["c", "a1"]);
  });

  test("sessions with no children are passed through unchanged", () => {
    const { top } = nestChildren([parent]);
    expect(top[0]).toBe(parent);
  });

  describe("without a stored link: the tmux pane", () => {
    const pane = { tmuxSocket: "/tmp/tmux", tmuxPane: "%144" };
    const main = session({ sessionId: "main", pid: 265, startedAt: at(1), status: "ended", endedAt: at(40), ...pane });
    const logger = session({ sessionId: "log", pid: 5731, startedAt: at(10), status: "ended", endedAt: at(20), ...pane });

    test("a claude started in a live session's pane is that session's child", () => {
      const { top, byId } = nestChildren([main, logger]);
      expect(top.map((s) => s.sessionId)).toEqual(["main"]);
      expect(byId.main?.subagents?.map((a) => a.id)).toEqual(["log"]);
    });

    test("a /clear successor (same pid) stays a main session", () => {
      const next = session({ sessionId: "next", pid: 265, startedAt: at(41), previousSessionId: "main", ...pane });
      expect(nestChildren([main, next]).top.map((s) => s.sessionId).sort()).toEqual(["main", "next"]);
    });

    test("a claude started in the pane after its session ended is a main session", () => {
      const later = session({ sessionId: "later", pid: 999, startedAt: at(50), ...pane });
      expect(nestChildren([main, later]).top.map((s) => s.sessionId).sort()).toEqual(["later", "main"]);
    });

    test("sessions in other panes are never linked", () => {
      const elsewhere = { ...logger, tmuxPane: "%145" };
      expect(nestChildren([main, elsewhere]).top).toHaveLength(2);
    });

    test("a child's own child goes to the child, not the pane's first session", () => {
      const grandchild = session({ sessionId: "gc", pid: 7000, startedAt: at(12), status: "ended", endedAt: at(15), ...pane });
      const { top, byId } = nestChildren([main, logger, grandchild]);
      expect(top.map((s) => s.sessionId)).toEqual(["main"]);
      expect(byId.log?.subagents?.map((a) => a.id)).toEqual(["gc"]);
    });
  });
});
