import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { groupIndex } from "../../src/core/groups";
import type { Group, SessionState } from "../../src/core/types";
import { Dashboard, type DashboardProps } from "../../web/components/Dashboard";
import { GroupDialog } from "../../web/components/GroupDialog";
import { groupHint, GroupSelect, NEW_GROUP_VALUE } from "../../web/components/GroupSelect";
import { SessionCard } from "../../web/components/SessionCard";
import { repoNames, REPOS_SHOWN, Swimlane } from "../../web/components/Swimlane";
import { buildBoard, laneKey, slotOf, type Epic } from "../../web/lib/board";
import { repoChoices, sessionChoices } from "../../web/lib/group-form";
import { parseMessage } from "../../web/lib/live";
import { initialState, reducer } from "../../web/lib/store";
import { at, session } from "../helpers";

const NOW = Date.parse(at(59));
const noop = () => {};
const G1 = "aaaaaaaaaaaaaaaa";
const G2 = "bbbbbbbbbbbbbbbb";
const group = (id: string, repos: string[], name = `Group ${id.slice(0, 2)}`): Group => ({ id, name, repos, createdAt: at(0) });
const s = (id: string, cwd: string, extra: Partial<SessionState> = {}) => session({ sessionId: id, cwd, ...extra });
const total = (epics: Epic[]) => epics.reduce((n, e) => n + e.total, 0);
const laneOf = (epics: Epic[], id: string) => epics.find((e) => Object.values(e.stages).some((list) => list.some((x) => x.sessionId === id)))?.key;

const SESSIONS = [
  s("api-1", "/w/api", { status: "needs_approval", usage: { costUsd: 1, sampleTs: at(1) } }),
  s("sdk-1", "/w/sdk", { status: "working", usage: { costUsd: 0.5, sampleTs: at(1) } }),
  s("docs-1", "/w/docs", { status: "idle" }),
  s("other-1", "/w/other", { status: "waiting_for_input" }),
];

describe("buildBoard with groups (R3, R4, R7)", () => {
  test("no groups: the board is exactly today's (repository lanes only)", () => {
    const today = buildBoard(SESSIONS, NOW);
    expect(buildBoard(SESSIONS, NOW, [])).toEqual(today);
    expect(today.map((e) => [e.kind, e.repos])).toEqual(today.map((e) => ["repo", [e.key]]));
  });

  test("a group's repositories become one lane; their own lanes go; each session is shown exactly once", () => {
    const epics = buildBoard(SESSIONS, NOW, [group(G1, ["/w/api", "/w/sdk"], "Agent identity")]);
    expect(epics.map((e) => e.key)).toEqual([`group:${G1}`, "/w/docs", "/w/other"]);
    const [g] = epics;
    expect(g).toMatchObject({ kind: "group", groupId: G1, name: "Agent identity", repos: ["/w/api", "/w/sdk"], total: 2, waiting: 1, live: 2, costUsd: 1.5 });
    expect(total(epics)).toBe(SESSIONS.length);
  });

  test("group lanes come first (live ones first, then by name), then repository lanes in today's order", () => {
    const groups = [group(G1, ["/w/other"], "Zeta"), group(G2, ["/w/docs"], "Alpha")];
    const ended = s("docs-1", "/w/docs", { status: "ended", endedAt: at(50) });
    const epics = buildBoard([...SESSIONS.filter((x) => x.sessionId !== "docs-1"), ended], NOW, groups);
    // Alpha has only an ended session, so the live Zeta lane leads.
    expect(epics.map((e) => e.name)).toEqual(["Zeta", "Alpha", "api", "sdk"]);
  });

  test("a new session in a claimed repository lands in the group with nothing stored (R4)", () => {
    const later = s("api-2", "/w/api", { status: "working", startedAt: at(40) });
    const epics = buildBoard([...SESSIONS, later], NOW, [group(G1, ["/w/api"])]);
    expect(laneOf(epics, "api-2")).toBe(`group:${G1}`);
  });

  test("moves win: out of the group (null) back to the repository lane; into a group from anywhere", () => {
    const moved = [s("api-1", "/w/api", { assignedGroup: null }), s("api-2", "/w/api"), s("docs-1", "/w/docs", { assignedGroup: G1 })];
    const epics = buildBoard(moved, NOW, [group(G1, ["/w/api"])]);
    expect(laneOf(epics, "api-1")).toBe("/w/api");
    expect(laneOf(epics, "api-2")).toBe(`group:${G1}`);
    expect(laneOf(epics, "docs-1")).toBe(`group:${G1}`);
  });

  test("a worktree session joins through its main repository", () => {
    const epics = buildBoard([s("wt", "/w/api-worktrees/feat", { repoRoot: "/w/api" })], NOW, [group(G1, ["/w/api"])]);
    expect(laneOf(epics, "wt")).toBe(`group:${G1}`);
  });

  test("an empty group is shown only on request (no filter active), with no sessions", () => {
    const groups = [group(G1, ["/w/nowhere"])];
    expect(buildBoard(SESSIONS, NOW, groups).some((e) => e.kind === "group")).toBe(false);
    const [first] = buildBoard(SESSIONS, NOW, groups, { showEmptyGroups: true });
    expect(first).toMatchObject({ key: `group:${G1}`, total: 0, repos: ["/w/nowhere"] });
  });

  test("sessions that left the board (ended over a day ago) don't count in a group", () => {
    const old = s("old", "/w/api", { status: "ended", endedAt: "2020-01-01T00:00:00.000Z" });
    expect(total(buildBoard([old], NOW, [group(G1, ["/w/api"])]))).toBe(0);
  });

  test("laneKey/slotOf: a move into a group changes the slot (the card animates); without groups it's the repository", () => {
    const index = groupIndex([group(G1, [])]);
    const before = s("x", "/w/api");
    const after = { ...before, assignedGroup: G1 };
    expect(laneKey(before)).toBe("/w/api");
    expect(slotOf(before, index)).not.toBe(slotOf(after, index));
    expect(slotOf(after, index)).toBe(`group:${G1}|idle`);
  });
});

describe("group dialog choices", () => {
  const groups = [group(G1, ["/w/api"], "Agent identity"), group(G2, ["/w/gone"], "Old")];

  test("repositories: those on the board plus the group's own (even with no session now); another group's claim is named", () => {
    const forNew = repoChoices(SESSIONS, groups, NOW);
    expect(forNew.map((r) => r.name)).toEqual(["api", "docs", "other", "sdk"]);
    expect(forNew.find((r) => r.key === "/w/api")?.claimedBy).toBe("Agent identity");
    const forOld = repoChoices(SESSIONS, groups, NOW, groups[1]);
    expect(forOld.map((r) => r.key)).toContain("/w/gone");
    expect(forOld.find((r) => r.key === "/w/gone")?.claimedBy).toBeUndefined();
  });

  test("repository and session choices use the selected window", () => {
    const old = s("old", "/w/old", { status: "ended", endedAt: new Date(NOW - 120 * 3600_000).toISOString() });
    expect(repoChoices([old], [], NOW)).toEqual([]);
    expect(sessionChoices([old], [], [], NOW)).toEqual([]);
    expect(repoChoices([old], [], NOW, undefined, 7).map((r) => r.key)).toEqual(["/w/old"]);
    expect(sessionChoices([old], [], [], NOW, undefined, 7).map((s) => s.id)).toEqual(["old"]);
  });

  test("sessions: not in a ticked repository, not already in the edited group, only those on the board", () => {
    const old = s("old", "/w/x", { status: "ended", endedAt: "2020-01-01T00:00:00.000Z" });
    const ids = (list: { id: string }[]) => list.map((x) => x.id);
    expect(ids(sessionChoices([...SESSIONS, old], groups, ["/w/sdk"], NOW))).toEqual(["api-1", "docs-1", "other-1"]);
    expect(ids(sessionChoices(SESSIONS, groups, [], NOW, groups[0]))).toEqual(["docs-1", "other-1", "sdk-1"]);
    expect(sessionChoices(SESSIONS, groups, [], NOW)[0]?.where).toBe("api");
  });
});

describe("live feed and state", () => {
  test("a groups message is accepted only with a list", () => {
    const groups = [group(G1, [])];
    expect(parseMessage(JSON.stringify({ type: "groups", groups }))).toEqual({ type: "groups", groups });
    expect(parseMessage(JSON.stringify({ type: "groups", groups: "x" }))).toBeUndefined();
  });

  test("the snapshot carries groups (an older server's, without them, keeps what we had); a groups message replaces them", () => {
    const groups = [group(G1, [])];
    const a = reducer(initialState, { type: "snapshot", sessions: [], groups });
    expect(a.groups).toEqual(groups);
    expect(reducer(a, { type: "snapshot", sessions: [] }).groups).toEqual(groups);
    expect(reducer(a, { type: "groups", groups: [] }).groups).toEqual([]);
  });
});

describe("group lane, cards and controls (SSR)", () => {
  const lane = (epic: Epic, extra: Partial<Parameters<typeof Swimlane>[0]> = {}) =>
    renderToStaticMarkup(<Swimlane epic={epic} now={NOW} collapsed={false} onToggle={noop} onOpen={noop} {...extra} />);
  const groupLane = (repos: string[], sessions = SESSIONS) => {
    const epics = buildBoard(sessions, NOW, [group(G1, repos, "Agent identity")], { showEmptyGroups: true });
    const epic = epics.find((e) => e.kind === "group");
    if (!epic) throw new Error("no group lane");
    return epic;
  };

  test("a group lane names itself as a group, lists its repositories and shows each card's repository", () => {
    const html = lane(groupLane(["/w/api", "/w/sdk"]), { onEditGroup: noop, onNewSessionIn: noop });
    expect(html).toContain('data-lane-kind="group"');
    expect(html).toContain("Agent identity");
    expect(html).toContain("(group)");
    expect(html).toContain("data-group-repos");
    expect(html).toContain("api, sdk");
    expect(html).toContain(`data-edit-group="${G1}"`);
    expect(html).toContain('aria-label="Edit group Agent identity"');
    // Cards say which repository they are in, since the lane doesn't.
    expect(html).toMatch(/data-card-facts[^>]*>.*api · /);
  });

  test("its +: one repository starts there at once; several open a menu; none, no +", () => {
    expect(lane(groupLane(["/w/api"]), { onNewSessionIn: noop })).toContain('data-new-session-in="/w/api"');
    const several = lane(groupLane(["/w/api", "/w/sdk"]), { onNewSessionIn: noop });
    expect(several).toContain(`data-group-launch="${G1}"`);
    expect(several).toContain('aria-expanded="false"');
    expect(lane(groupLane([], []), { onNewSessionIn: noop })).not.toContain("New session in");
  });

  test("an empty group says so instead of empty columns; no ✎ without onEditGroup", () => {
    const html = lane(groupLane(["/w/nowhere"]));
    expect(html).toContain("data-group-empty");
    expect(html).not.toContain('data-stage="working"');
    expect(html).not.toContain("data-edit-group");
  });

  test("repository lanes are unchanged: no group markers, the folder path, no repository on cards", () => {
    const [repo] = buildBoard([SESSIONS[0] as SessionState], NOW);
    const html = lane(repo as Epic);
    expect(html).toContain('data-lane-kind="repo"');
    expect(html).not.toContain("(group)");
    expect(html).not.toContain("data-card-repo");
  });

  test(`repoNames shows ${REPOS_SHOWN} names, then +N`, () => {
    expect(repoNames(["/w/a", "/w/b"])).toBe("a, b");
    expect(repoNames(["/w/a", "/w/b", "/w/c", "/w/d", "/w/e"])).toBe("a, b, c +2");
  });

  test("cards: showRepo puts the repository first on full cards and beside the time on Done cards", () => {
    const live = renderToStaticMarkup(<SessionCard session={s("x", "/w/api", { gitBranch: "feat" })} now={NOW} onOpen={noop} showRepo />);
    expect(live).toContain("api · feat");
    const done = renderToStaticMarkup(<SessionCard session={s("y", "/w/api", { status: "ended", endedAt: at(30) })} now={NOW} onOpen={noop} compact showRepo />);
    expect(done).toContain("data-card-repo");
    expect(renderToStaticMarkup(<SessionCard session={s("z", "/w/api", { gitBranch: "feat" })} now={NOW} onOpen={noop} />)).not.toContain("api · feat");
  });

  test("GroupSelect: No group, each group by name, New group…; the current lane's group is selected", () => {
    const groups = [group(G2, [], "Zeta"), group(G1, ["/w/api"], "Alpha")];
    const html = renderToStaticMarkup(<GroupSelect session={s("x", "/w/api")} groups={groups} title="Fix login" onNewGroup={noop} />);
    expect(html).toContain('aria-label="Group of Fix login"');
    expect(html.indexOf(">Alpha<")).toBeLessThan(html.indexOf(">Zeta<"));
    expect(html).toContain(`value="${NEW_GROUP_VALUE}"`);
    expect(html).toMatch(new RegExp(`value="${G1}" selected`));
  });

  test("groupHint explains why a session is where it is", () => {
    expect(groupHint(s("a", "/w/api"), G1)).toContain("repository");
    expect(groupHint(s("a", "/w/api", { assignedGroup: G1 }), G1)).toBe("Moved into this group");
    expect(groupHint(s("a", "/w/api", { assignedGroup: null }), "")).toContain("Moved out");
    expect(groupHint(s("a", "/w/api"), "")).toContain("Not in a group");
  });

  test("GroupDialog: New group with the board's repositories and sessions; the name field takes focus", () => {
    const html = renderToStaticMarkup(<GroupDialog groups={[]} sessions={SESSIONS} now={NOW} initialSessionIds={["docs-1"]} onCancel={noop} onSubmit={async () => undefined} />);
    expect(html).toContain("New group");
    expect(html).toContain("data-group-dialog");
    expect(html).toContain('role="dialog"');
    expect(html).toMatch(/id="group-name"[^>]*data-autofocus/);
    expect(html).toContain("Repositories");
    expect(html).toContain("Also include these sessions");
    expect(html).toContain("Create group");
    expect(html).not.toContain("data-delete-group");
    // The session ticked from its header starts checked.
    expect(html).toMatch(/checked=""[^>]*\/><span[^>]*><span[^>]*>[^<]*<\/span><span[^>]*title="docs/);
  });

  test("GroupDialog editing: its name and repositories filled in, another group's claim named, Delete group… offered", () => {
    const groups = [group(G1, ["/w/api"], "Agent identity"), group(G2, ["/w/docs"], "Docs")];
    const html = renderToStaticMarkup(<GroupDialog group={groups[0]} groups={groups} sessions={SESSIONS} now={NOW} onCancel={noop} onSubmit={async () => undefined} onDelete={async () => undefined} />);
    expect(html).toContain("Edit group");
    expect(html).toContain('value="Agent identity"');
    expect(html).toContain("In Docs");
    expect(html).toContain("data-delete-group");
    expect(html).toContain(">Save<");
  });

  test("Dashboard: New group in the toolbar; group lanes above repository lanes", () => {
    const props: DashboardProps = {
      sessions: SESSIONS,
      now: NOW,
      connection: "live",
      alertsEnabled: false,
      alertPermission: "default",
      onToggleAlerts: noop,
      onNewSession: noop,
      theme: "dark",
      onToggleTheme: noop,
      announcement: "",
      onOpen: noop,
      groups: [group(G1, ["/w/api", "/w/sdk"], "Agent identity")],
      onNewGroup: noop,
      onEditGroup: noop,
    };
    const html = renderToStaticMarkup(<Dashboard {...props} />);
    expect(html).toContain("data-new-group");
    expect(html.indexOf(`data-epic="group:${G1}"`)).toBeGreaterThan(-1);
    expect(html.indexOf(`data-epic="group:${G1}"`)).toBeLessThan(html.indexOf('data-epic="/w/docs"'));
    expect(html).not.toContain('data-epic="/w/api"');
  });
});
