/**
 * The Kanban board's model (pure). Sessions are Stories: an Epic per repository (worktrees together,
 * folders outside git by folder) as a swimlane, one column per stage, and the session's subagents as its Tasks.
 * A session group (src/core/groups.ts) is a lane of its own that takes its sessions out of their repository lanes.
 */
import { groupIndex, groupOf, repoKeyOf, type GroupIndex } from "../../src/core/groups";
import type { BackgroundTask, Group, SessionState, SessionStatus, SubagentItem } from "../../src/core/types";
import { needsYouOrder } from "./view";
import { DEFAULT_WINDOW_DAYS, windowMs } from "./board-window";

export type StageId = "working" | "approval" | "your-turn" | "idle" | "done";

export interface Stage {
  id: StageId;
  label: string;
}

export const STAGES: readonly Stage[] = [
  { id: "working", label: "Working" },
  { id: "approval", label: "Needs approval" },
  { id: "your-turn", label: "Your turn" },
  { id: "idle", label: "Idle" },
  { id: "done", label: "Done" },
];

const STAGE_OF: Record<SessionStatus, StageId> = {
  working: "working",
  compacting: "working",
  background: "working",
  needs_approval: "approval",
  waiting_for_input: "your-turn",
  error: "your-turn",
  idle: "idle",
  ended: "done",
};

export { STORY_TITLE_MAX, storyTitle } from "../../src/core/story";
import { storyTitle } from "../../src/core/story";

export const stageOf = (s: SessionState): StageId => STAGE_OF[s.status];

/** The Epic a session belongs to: its repository, else its folder. */
export const epicKey = (s: SessionState): string => repoKeyOf(s);

export const GROUP_LANE_PREFIX = "group:";

/** The lane a session sits in: its group's (`group:<id>`), else its repository's. Paths start with "/", so the two never clash. */
export function laneKey(s: SessionState, index?: GroupIndex): string {
  const group = index ? groupOf(s, index) : undefined;
  return group ? `${GROUP_LANE_PREFIX}${group}` : epicKey(s);
}

/** Where a card sits; a change means the card moves (and animates). */
export const slotOf = (s: SessionState, index?: GroupIndex): string => `${laneKey(s, index)}|${stageOf(s)}`;

export function lastSegment(path: string): string {
  return path.replace(/\/+$/, "").split("/").pop() ?? "";
}

/** Live sessions, and ended ones within the board's window ("Done"). */
export function onBoard(s: SessionState, nowMs: number, windowDays = DEFAULT_WINDOW_DAYS): boolean {
  return s.status !== "ended" || nowMs - Date.parse(s.endedAt ?? s.statusTs) <= windowMs(windowDays);
}

export interface Epic {
  /** A repository's path (or folder's), or `group:<id>` for a session group. */
  key: string;
  kind: "repo" | "group";
  /** Set for a group lane. */
  groupId?: string;
  /** The repository itself, or the repositories a group claims (by name); a group's + starts sessions in these. */
  repos: string[];
  name: string;
  pinned: boolean;
  stages: Record<StageId, SessionState[]>;
  total: number;
  /** Sessions in "Needs approval" or "Your turn". */
  waiting: number;
  /** Sessions not yet done. */
  live: number;
  branches: string[];
  costUsd: number;
}

/** Newest session first, by start: stable while sessions work, so cards don't jump under the pointer on every tool call. */
const byStarted = (a: SessionState, b: SessionState) => b.startedAt.localeCompare(a.startedAt) || a.sessionId.localeCompare(b.sessionId);
const byEnded = (a: SessionState, b: SessionState) => (b.endedAt ?? b.statusTs).localeCompare(a.endedAt ?? a.statusTs);
const STAGE_ORDER: Record<StageId, (a: SessionState, b: SessionState) => number> = {
  working: byStarted,
  approval: needsYouOrder,
  "your-turn": needsYouOrder,
  idle: byStarted,
  done: byEnded,
};

const emptyStages = (): Record<StageId, SessionState[]> => ({ working: [], approval: [], "your-turn": [], idle: [], done: [] });

const byRepoName = (a: string, b: string) => lastSegment(a).localeCompare(lastSegment(b)) || a.localeCompare(b);

function toEpic(key: string, sessions: SessionState[], pinned: ReadonlySet<string> | undefined, group?: Group): Epic {
  const stages = emptyStages();
  for (const s of sessions) stages[stageOf(s)].push(s);
  for (const stage of STAGES) stages[stage.id].sort(STAGE_ORDER[stage.id]);
  const branches = [...new Set(sessions.map((s) => s.gitBranch).filter((b): b is string => !!b))].sort();
  return {
    key,
    kind: group ? "group" : "repo",
    ...(group ? { groupId: group.id } : {}),
    repos: group ? [...group.repos].sort(byRepoName) : [key],
    name: group ? group.name : lastSegment(key) || "Unknown folder",
    pinned: pinned?.has(key) ?? false,
    stages,
    total: sessions.length,
    waiting: stages.approval.length + stages["your-turn"].length,
    live: sessions.length - stages.done.length,
    branches,
    costUsd: sessions.reduce((sum, s) => sum + (s.usage?.costUsd ?? 0), 0),
  };
}

export const isFinished = (e: Epic): boolean => e.total > 0 && e.live === 0;

export const foldsAway = (e: Epic): boolean => isFinished(e) && !e.pinned;

const laneTier = (e: Epic): number => e.stages.working.length || e.waiting ? 0 : isFinished(e) ? 2 : 1;
const laneOrder = (a: Epic, b: Epic) => Number(b.pinned) - Number(a.pinned) || laneTier(a) - laneTier(b) || a.name.localeCompare(b.name) || a.key.localeCompare(b.key);

export interface BoardOptions {
  pinned?: ReadonlySet<string>;
  /** Show groups with no session on the board too (a header to start one from); off while a filter is active. */
  showEmptyGroups?: boolean;
  /** How many days of ended sessions to show (BOARD_WINDOWS); 1 by default. */
  windowDays?: number;
}

/**
 * Swimlanes in a stable order, so a busy board doesn't reshuffle on every tool call: group lanes first, then
 * repository lanes; within each, pinned lanes first, then unpinned lanes, ordered by tier and name.
 * Each session is in exactly one lane.
 */
export function buildBoard(sessions: SessionState[], nowMs: number, groups: readonly Group[] = [], opts: BoardOptions = {}): Epic[] {
  const index = groupIndex(groups);
  const lanes = new Map<string, SessionState[]>();
  for (const s of sessions) {
    if (!onBoard(s, nowMs, opts.windowDays)) continue;
    const key = laneKey(s, index);
    lanes.set(key, [...(lanes.get(key) ?? []), s]);
  }
  const groupLanes = groups
    .map((g) => ({ g, list: lanes.get(`${GROUP_LANE_PREFIX}${g.id}`) }))
    .filter(({ list }) => list || opts.showEmptyGroups)
    .map(({ g, list }) => toEpic(`${GROUP_LANE_PREFIX}${g.id}`, list ?? [], opts.pinned, g));
  const repoLanes = [...lanes].filter(([key]) => !key.startsWith(GROUP_LANE_PREFIX)).map(([key, list]) => toEpic(key, list, opts.pinned));
  return [...groupLanes.sort(laneOrder), ...repoLanes.sort(laneOrder)];
}

/** Totals for the lanes currently shown. */
export function boardTotals(epics: Epic[]): { sessions: number; costUsd: number } {
  return epics.reduce((sum, epic) => ({ sessions: sum.sessions + epic.total, costUsd: sum.costUsd + epic.costUsd }), { sessions: 0, costUsd: 0 });
}

/** The session's folder when it isn't the Epic's own (a worktree or a subfolder). */
export function folderNote(s: SessionState): string | undefined {
  return s.cwd && s.cwd !== epicKey(s) ? lastSegment(s.cwd) : undefined;
}

export const subagentName = (a: SubagentItem): string => a.description ?? a.type ?? "Subagent";

export interface SubagentSummary {
  running: SubagentItem[];
  label: string;
}

export interface BackgroundJobsSummary {
  jobs: BackgroundTask[];
  label: string;
}

export function subagentSummary(s: SessionState): SubagentSummary | undefined {
  const all = s.subagents ?? [];
  if (all.length === 0) return undefined;
  const count = (status: SubagentItem["status"]) => all.filter((a) => a.status === status).length;
  const parts = [
    [count("running"), "running"],
    [count("done"), "done"],
    [count("stopped"), "stopped"],
  ]
    .filter(([n]) => n)
    .map(([n, word]) => `${n} ${word}`);
  const noun = all.length === 1 ? "subagent" : "subagents";
  return { running: all.filter((a) => a.status === "running"), label: `${all.length} ${noun}: ${parts.join(" · ")}` };
}

/** Background jobs recorded for a session, with a compact count for the card. */
export function backgroundJobs(s: SessionState): BackgroundJobsSummary | undefined {
  const jobs = s.backgroundTasks ?? [];
  if (!jobs.length) return undefined;
  return { jobs, label: `${jobs.length} background ${jobs.length === 1 ? "job" : "jobs"} running` };
}

/** A child session as one of its parent's subagents: on the parent's card and in its details, never on the board. */
function childAsSubagent(c: SessionState): SubagentItem {
  const pending = c.status === "needs_approval" ? `Needs approval: ${c.pendingPermission?.summary ?? "permission"}` : undefined;
  return {
    id: c.sessionId,
    sessionId: c.sessionId,
    type: "session",
    description: storyTitle(c),
    status: c.status === "ended" ? "done" : "running",
    startedAt: c.startedAt,
    endedAt: c.endedAt,
    activity: pending ?? c.currentActivity,
    lastMessage: c.lastMessage,
  };
}

export interface Nested {
  /** Sessions no other session started: the board's Stories. */
  top: SessionState[];
  /** Every session by id, parents carrying their child sessions in `subagents`. */
  byId: Record<string, SessionState>;
}

const SUCCESSOR_HOPS = 20;

const paneKey = (s: SessionState): string | undefined => (s.tmuxPane ? `${s.tmuxSocket ?? ""}|${s.tmuxPane}` : undefined);

function byPane(sessions: SessionState[]): Map<string, SessionState[]> {
  const panes = new Map<string, SessionState[]>();
  for (const s of sessions) {
    const key = paneKey(s);
    if (key) panes.set(key, [...(panes.get(key) ?? []), s]);
  }
  return panes;
}

/**
 * Sessions linked before parentSessionId existed (or whose process tree was gone): a claude started by a
 * hook or an agent runs in its parent's tmux pane, as another process, while the parent is live. The
 * latest such session in the pane is the parent. A /clear successor shares the pid, so it never matches.
 */
function paneParent(s: SessionState, pane: SessionState[] | undefined): string | undefined {
  if (!pane || s.pid === undefined) return undefined;
  const liveAt = (o: SessionState) => o.startedAt < s.startedAt && (!o.endedAt || o.endedAt >= s.startedAt);
  const candidates = pane.filter((o) => o.sessionId !== s.sessionId && o.pid !== undefined && o.pid !== s.pid && !o.parentSessionId && liveAt(o));
  return candidates.sort((a, b) => b.startedAt.localeCompare(a.startedAt))[0]?.sessionId;
}

/**
 * Nests sessions an agent started (parentSessionId) under that parent. A parent that was /clear-ed or
 * resumed in the same process lives on as its successor (previousSessionId), so the link follows it.
 * A child whose parent isn't loaded stays on the board.
 */
export function nestChildren(sessions: SessionState[]): Nested {
  const byId: Record<string, SessionState> = Object.fromEntries(sessions.map((s) => [s.sessionId, s]));
  const successor = new Map(sessions.filter((s) => s.previousSessionId).map((s) => [s.previousSessionId as string, s.sessionId]));
  const resolve = (id: string): string | undefined => {
    let cur = id;
    for (let i = 0; i < SUCCESSOR_HOPS && successor.has(cur); i++) cur = successor.get(cur) as string;
    return byId[cur] ? cur : undefined;
  };
  const children = new Map<string, SessionState[]>();
  const top: SessionState[] = [];
  const panes = byPane(sessions);
  for (const s of sessions) {
    const linked = s.parentSessionId ?? paneParent(s, panes.get(paneKey(s) ?? ""));
    const parent = linked ? resolve(linked) : undefined;
    if (!parent || parent === s.sessionId) {
      top.push(s);
      continue;
    }
    children.set(parent, [...(children.get(parent) ?? []), s]);
  }
  for (const [id, kids] of children) {
    const p = byId[id] as SessionState;
    const added = [...kids].sort((a, b) => a.startedAt.localeCompare(b.startedAt)).map(childAsSubagent);
    byId[id] = { ...p, subagents: [...(p.subagents ?? []), ...added].sort((a, b) => a.startedAt.localeCompare(b.startedAt)) };
  }
  return { top: top.map((s) => byId[s.sessionId] as SessionState), byId };
}
