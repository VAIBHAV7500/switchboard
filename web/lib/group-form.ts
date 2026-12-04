/**
 * The group dialog's choices (pure): which repositories it can claim and which sessions it can take in addition.
 */
import { groupIndex, groupOf } from "../../src/core/groups";
import type { Group, SessionState } from "../../src/core/types";
import { epicKey, lastSegment, onBoard, storyTitle } from "./board";
import { DEFAULT_WINDOW_DAYS } from "./board-window";
import { homeRelative } from "./view";

export interface RepoChoice {
  key: string;
  name: string;
  /** The full folder, as shown under the name. */
  hint: string;
  /** Another group that claims it now: saving moves it from there. */
  claimedBy?: string;
}

export interface SessionChoice {
  id: string;
  title: string;
  /** "repo · branch". */
  where: string;
}

const byName = (a: { name: string; key: string }, b: { name: string; key: string }) => a.name.localeCompare(b.name) || a.key.localeCompare(b.key);

/** Repositories on the board, plus the ones the group already claims (even with no session in the board's window). */
export function repoChoices(sessions: SessionState[], groups: Group[], nowMs: number, group?: Group, windowDays = DEFAULT_WINDOW_DAYS): RepoChoice[] {
  const index = groupIndex(groups);
  const keys = new Set([...sessions.filter((s) => onBoard(s, nowMs, windowDays)).map(epicKey), ...(group?.repos ?? [])]);
  return [...keys]
    .map((key) => {
      const owner = index.byRepo.get(key);
      const claimedBy = owner && owner !== group?.id ? index.byId.get(owner)?.name : undefined;
      return { key, name: lastSegment(key) || key, hint: homeRelative(key), ...(claimedBy ? { claimedBy } : {}) };
    })
    .sort(byName);
}

/**
 * Sessions on the board that ticking would add: not in a ticked repository (those join anyway) and not
 * already in this group. Newest first within each repository.
 */
export function sessionChoices(sessions: SessionState[], groups: Group[], repos: string[], nowMs: number, group?: Group, windowDays = DEFAULT_WINDOW_DAYS): SessionChoice[] {
  const index = groupIndex(groups);
  const ticked = new Set(repos);
  return sessions
    .filter((s) => onBoard(s, nowMs, windowDays) && !ticked.has(epicKey(s)) && (!group || groupOf(s, index) !== group.id))
    .sort((a, b) => lastSegment(epicKey(a)).localeCompare(lastSegment(epicKey(b))) || b.startedAt.localeCompare(a.startedAt))
    .map((s) => ({ id: s.sessionId, title: storyTitle(s), where: [lastSegment(epicKey(s)), s.gitBranch].filter(Boolean).join(" · ") }));
}
