import { describe, expect, test } from "bun:test";
import type { SessionStatus, SubagentItem } from "../../src/core/types";
import { backgroundJobs, boardTotals, buildBoard, epicKey, folderNote, foldsAway, isFinished, lastSegment, onBoard, slotOf, STAGES, stageOf, storyTitle, STORY_TITLE_MAX, subagentName, subagentSummary } from "../../web/lib/board";
import { accessibleName } from "../../web/lib/view";
import { at, session } from "../helpers";

const NOW = Date.parse(at(59));
const DAY_AGO = (hours: number) => new Date(NOW - hours * 3600_000).toISOString();
const agent = (id: string, status: SubagentItem["status"], extra: Partial<SubagentItem> = {}): SubagentItem => ({ id, status, startedAt: at(1), ...extra });
const ids = (list: { sessionId: string }[]) => list.map((s) => s.sessionId);

test("background jobs summary counts running jobs", () => {
  const job = { id: "one", tool: "Bash", label: "Build", startedAt: at(1) };
  expect(backgroundJobs(session())).toBeUndefined();
  expect(backgroundJobs(session({ backgroundTasks: [job] }))).toEqual({ jobs: [job], label: "1 background job running" });
  expect(backgroundJobs(session({ backgroundTasks: [job, { ...job, id: "two" }] }))?.label).toBe("2 background jobs running");
});

describe("stages (columns)", () => {
  test("five stages in order: Working · Needs approval · Your turn · Idle · Done", () => {
    expect(STAGES.map((s) => s.label)).toEqual(["Working", "Needs approval", "Your turn", "Idle", "Done"]);
  });

  test("every status maps to one stage; compacting is working, an error is your turn", () => {
    const expected: Record<SessionStatus, string> = {
      working: "working",
      background: "working",
      compacting: "working",
      needs_approval: "approval",
      waiting_for_input: "your-turn",
      error: "your-turn",
      idle: "idle",
      ended: "done",
    };
    for (const [status, stage] of Object.entries(expected)) expect(stageOf(session({ status: status as SessionStatus }))).toBe(stage as never);
  });

  test("Done keeps sessions that ended in the last 24 h; older ones leave the board", () => {
    expect(onBoard(session({ status: "ended", endedAt: DAY_AGO(23) }), NOW)).toBe(true);
    expect(onBoard(session({ status: "ended", endedAt: DAY_AGO(25) }), NOW)).toBe(false);
    expect(onBoard(session({ status: "idle", updatedAt: DAY_AGO(100) }), NOW)).toBe(true);
  });
});

describe("board window", () => {
  test("includes the boundary, uses the end timestamp fallback, and never removes live sessions", () => {
    const ended = session({ status: "ended", endedAt: DAY_AGO(72) });
    expect(onBoard(ended, NOW)).toBe(false);
    expect(onBoard(ended, NOW, 3)).toBe(true);
    expect(onBoard({ ...ended, endedAt: undefined, statusTs: DAY_AGO(73) }, NOW, 3)).toBe(false);
    expect(onBoard(session({ status: "working", updatedAt: DAY_AGO(1000) }), NOW, 1)).toBe(true);
  });
  test("three and seven day boundaries and old live sessions", () => {
    for (const [days, inside, outside] of [[3, 71, 73], [7, 167, 169]]) {
      expect(onBoard(session({ status: "ended", endedAt: DAY_AGO(inside!) }), NOW, days)).toBe(true);
      expect(onBoard(session({ status: "ended", endedAt: DAY_AGO(outside!) }), NOW, days)).toBe(false);
    }
    for (const days of [1, 3, 7]) expect(onBoard(session({ status: "idle", updatedAt: DAY_AGO(240) }), NOW, days)).toBe(true);
  });
  test("five day old sessions appear only in the seven day board", () => {
    const old = session({ status: "ended", endedAt: DAY_AGO(120) });
    expect(buildBoard([old], NOW)).toEqual([]);
    expect(boardTotals(buildBoard([old], NOW, [], { windowDays: 7 })).sessions).toBe(1);
  });
  test("totals sum sessions and cost across lanes, including sessions without usage", () => {
    const epics = buildBoard([
      session({ sessionId: "a", cwd: "/w/a", usage: { costUsd: 2, sampleTs: at(1) } }),
      session({ sessionId: "b", cwd: "/w/b" }),
      session({ sessionId: "c", cwd: "/w/b", usage: { costUsd: 0.5, sampleTs: at(1) } }),
    ], NOW);
    expect(boardTotals(epics)).toEqual({ sessions: 3, costUsd: 2.5 });
  });
  test("lanes and totals reflect the selected window", () => {
    const sessions = [session({ sessionId: "old", status: "ended", endedAt: DAY_AGO(48), usage: { costUsd: 2, sampleTs: at(1) } })];
    expect(boardTotals(buildBoard(sessions, NOW))).toEqual({ sessions: 0, costUsd: 0 });
    expect(boardTotals(buildBoard(sessions, NOW, [], { windowDays: 3 }))).toEqual({ sessions: 1, costUsd: 2 });
  });
});

describe("epics (swimlanes)", () => {
  test("a repository's sessions share a lane, worktrees included; folders outside git get their own lane", () => {
    const board = buildBoard(
      [
        session({ sessionId: "main", cwd: "/w/repo-k", repoRoot: "/w/repo-k", gitBranch: "main" }),
        session({ sessionId: "wt", cwd: "/w/repo-k-feature", repoRoot: "/w/repo-k", gitBranch: "feat/x", status: "working" }),
        session({ sessionId: "solo", cwd: "/w/solo" }),
      ],
      NOW,
    );
    expect(board.map((e) => [e.name, e.key, e.total])).toEqual([
      ["repo-k", "/w/repo-k", 2],
      ["solo", "/w/solo", 1],
    ]);
    expect(board[0]?.branches).toEqual(["feat/x", "main"]);
    expect(ids(board[0]?.stages.working ?? [])).toEqual(["wt"]);
    expect(ids(board[0]?.stages.idle ?? [])).toEqual(["main"]);
  });

  test("lane order is stable: active, quiet, then finished, never by recent activity", () => {
    const board = buildBoard(
      [
        session({ sessionId: "z", cwd: "/w/zeta", updatedAt: at(50) }),
        session({ sessionId: "a", cwd: "/w/alpha", updatedAt: at(1) }),
        session({ sessionId: "d", cwd: "/w/beta", status: "ended", endedAt: at(40) }),
        session({ sessionId: "y", cwd: "/w/yak", status: "needs_approval", updatedAt: at(2) }),
      ],
      NOW,
    );
    expect(board.map((e) => e.name)).toEqual(["yak", "alpha", "zeta", "beta"]);
  });

  test("active, quiet and finished tiers account for mixed sessions and sort by name", () => {
    const entries: [string, SessionStatus][] = [["work", "working"], ["error", "error"], ["idle", "idle"], ["done", "ended"], ["mix-quiet", "idle"], ["mix-quiet", "ended"], ["mix-active", "ended"], ["mix-active", "working"]];
    const board = buildBoard(entries.map(([name, status], i) => session({ sessionId: String(i), cwd: `/w/${name}`, status, endedAt: status === "ended" ? at(30) : undefined })), NOW);
    expect(board.map((e) => e.name)).toEqual(["error", "mix-active", "work", "idle", "mix-quiet", "done"]);
    expect(board.map(isFinished)).toEqual([false, false, false, false, false, true]);
  });

  test("group lanes precede repo lanes, with empty groups quiet and finished groups last", () => {
    const groups = [
      { id: "empty", name: "z-empty", repos: [], createdAt: at(0) },
      { id: "done", name: "a-done", repos: ["/w/group"], createdAt: at(0) },
    ];
    const board = buildBoard([session({ cwd: "/w/group", status: "ended", endedAt: at(30) }), session({ cwd: "/w/repo", status: "working" })], NOW, groups, { showEmptyGroups: true });
    expect(board.map((e) => e.name)).toEqual(["z-empty", "a-done", "repo"]);
    expect(board.map(isFinished)).toEqual([false, true, false]);
  });

  test("pins sort within each kind by tier and name, and keep finished lanes open", () => {
    const entries: [string, SessionStatus][] = [["z-idle", "idle"], ["a-idle", "idle"], ["done", "ended"], ["work", "working"], ["p-work", "working"]];
    const sessions = entries.map(([name, status]) => session({ sessionId: name, cwd: `/w/${name}`, status, endedAt: status === "ended" ? at(30) : undefined }));
    const groups = [{ id: "g", name: "group", repos: [], createdAt: at(0) }];
    const pins = new Set(["/w/z-idle", "/w/a-idle", "/w/done", "/w/p-work"]);
    const board = buildBoard(sessions, NOW, groups, { showEmptyGroups: true, pinned: pins });
    expect(board.map((e) => e.name)).toEqual(["group", "p-work", "a-idle", "z-idle", "done", "work"]);
    expect(board.map((e) => e.pinned)).toEqual([false, true, true, true, true, false]);
    expect(buildBoard(sessions, NOW).every((e) => !e.pinned)).toBe(true);
    const finished = board.find((e) => e.name === "done")!;
    expect(isFinished(finished)).toBe(true);
    expect(foldsAway(finished)).toBe(false);
    expect(foldsAway({ ...finished, pinned: false })).toBe(true);
    expect(foldsAway(board[1]!)).toBe(false);
  });

  test("counts per lane: waiting (approval + your turn), live, total and summed cost", () => {
    const [epic] = buildBoard(
      [
        session({ sessionId: "1", status: "needs_approval", usage: { costUsd: 0.5, sampleTs: at(1) } }),
        session({ sessionId: "2", status: "error", usage: { costUsd: 0.25, sampleTs: at(1) } }),
        session({ sessionId: "3", status: "ended", endedAt: at(30) }),
        session({ sessionId: "4", status: "working" }),
      ],
      NOW,
    );
    expect(epic).toMatchObject({ waiting: 2, live: 3, total: 4, costUsd: 0.75 });
  });

  test("column order: waiting columns oldest first, working and idle newest session first (stable while they work), done most recently ended first", () => {
    const [epic] = buildBoard(
      [
        session({ sessionId: "appr-new", status: "needs_approval", statusTs: at(30) }),
        session({ sessionId: "appr-old", status: "needs_approval", statusTs: at(10) }),
        session({ sessionId: "turn", status: "waiting_for_input", statusTs: at(5) }),
        session({ sessionId: "err", status: "error", statusTs: at(20) }),
        session({ sessionId: "w-old", status: "working", startedAt: at(1), updatedAt: at(58) }),
        session({ sessionId: "w-new", status: "working", startedAt: at(9), updatedAt: at(10) }),
        session({ sessionId: "i-a", status: "idle", startedAt: at(4) }),
        session({ sessionId: "i-b", status: "idle", startedAt: at(4) }),
        session({ sessionId: "d-old", status: "ended", endedAt: at(3) }),
        session({ sessionId: "d-new", status: "ended", endedAt: at(8) }),
      ],
      NOW,
    );
    expect(ids(epic?.stages.approval ?? [])).toEqual(["appr-old", "appr-new"]);
    expect(ids(epic?.stages["your-turn"] ?? [])).toEqual(["err", "turn"]);
    expect(ids(epic?.stages.working ?? [])).toEqual(["w-new", "w-old"]);
    expect(ids(epic?.stages.idle ?? [])).toEqual(["i-a", "i-b"]);
    expect(ids(epic?.stages.done ?? [])).toEqual(["d-new", "d-old"]);
  });

  test("no sessions → no lanes; a session with no folder lands in an 'Unknown folder' lane", () => {
    expect(buildBoard([], NOW)).toEqual([]);
    expect(buildBoard([session({ cwd: "" })], NOW)[0]?.name).toBe("Unknown folder");
  });

  test("slotOf changes when the stage or the lane changes, not otherwise", () => {
    const s = session({ status: "working", repoRoot: "/w/r" });
    expect(slotOf(s)).toBe(slotOf({ ...s, status: "compacting", currentActivity: "x" }));
    expect(slotOf(s)).not.toBe(slotOf({ ...s, status: "waiting_for_input" }));
    expect(slotOf(s)).not.toBe(slotOf({ ...s, repoRoot: "/w/other" }));
    expect(epicKey(session({ cwd: "/w/plain" }))).toBe("/w/plain");
    expect(lastSegment("/w/repo/")).toBe("repo");
  });
});

describe("stories (cards) and their tasks (subagents)", () => {
  test("title: the session's name, else the first non-empty line it was last asked, else its folder; clipped", () => {
    expect(storyTitle(session({ title: "Auth fix", currentPrompt: "do it" }))).toBe("Auth fix");
    expect(storyTitle(session({ title: "Hook", aiTitle: "Claude's title", currentPrompt: "do it" }))).toBe("Claude's title");
    expect(storyTitle(session({ aiTitle: "Claude's title", customTitle: "Renamed" }))).toBe("Renamed");
    expect(storyTitle(session({ currentPrompt: "\n  \nFix the login bug\nand more" }))).toBe("Fix the login bug");
    expect(storyTitle(session({ project: "repo-a" }))).toBe("repo-a");
    expect(storyTitle(session({ currentPrompt: "x".repeat(200) }))).toHaveLength(STORY_TITLE_MAX);
  });

  test("folder note only when the session runs outside the repository's main folder", () => {
    expect(folderNote(session({ cwd: "/w/repo-k", repoRoot: "/w/repo-k" }))).toBeUndefined();
    expect(folderNote(session({ cwd: "/w/repo-k-feature", repoRoot: "/w/repo-k" }))).toBe("repo-k-feature");
    expect(folderNote(session({ cwd: "/w/plain" }))).toBeUndefined();
  });

  test("subagent summary: none → nothing; counts by status; running ones listed by description, else type", () => {
    expect(subagentSummary(session())).toBeUndefined();
    expect(subagentSummary(session({ subagents: [agent("a", "running", { type: "Explore" })] }))?.label).toBe("1 subagent: 1 running");
    const sum = subagentSummary(
      session({ subagents: [agent("a", "done"), agent("b", "running", { description: "Security review" }), agent("c", "stopped"), agent("d", "running", { type: "Plan" })] }),
    );
    expect(sum?.label).toBe("4 subagents: 2 running · 1 done · 1 stopped");
    expect(sum?.running.map(subagentName)).toEqual(["Security review", "Plan"]);
    expect(subagentName(agent("e", "done"))).toBe("Subagent");
  });

  test("the card's accessible name mentions running subagents", () => {
    expect(accessibleName(session({ status: "working", subagents: [agent("a", "running"), agent("b", "done")] }))).toContain(", 1 subagent running");
    expect(accessibleName(session({ subagents: [agent("a", "running"), agent("b", "running")] }))).toContain(", 2 subagents running");
    expect(accessibleName(session({ subagents: [agent("a", "done")] }))).not.toContain("subagent");
  });
});
