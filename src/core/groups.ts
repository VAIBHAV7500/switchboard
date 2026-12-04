/**
 * Session groups (pure): which group's board lane a session sits in. A group claims repositories, so every session
 * in them (including ones started later) is in it; a session can also be moved into a group, or out of every group,
 * which wins over its repository. Membership is exclusive: each session is in at most one group, so it shows once.
 */
import type { Group, SessionState } from "./types";

export const GROUP_NAME_MAX = 60;
export const GROUPS_MAX = 50;
export const GROUP_REPOS_MAX = 50;
/** Sessions one request can move into a group. */
export const GROUP_SESSIONS_MAX = 100;
const PATH_MAX = 4096;
export const GROUP_ID_RE = /^[0-9a-f]{16}$/;
const CONTROL = /[\u0000-\u001f\u007f]/;

/** The repository a session belongs to (its main working tree, shared by worktrees), else its folder. */
export const repoKeyOf = (s: Pick<SessionState, "repoRoot" | "cwd">): string => s.repoRoot ?? s.cwd;

export interface GroupIndex {
  byId: Map<string, Group>;
  /** Repository → the id of the group that claims it. */
  byRepo: Map<string, string>;
}

export function groupIndex(groups: readonly Group[]): GroupIndex {
  const byId = new Map(groups.map((g) => [g.id, g]));
  const byRepo = new Map<string, string>();
  for (const g of groups) for (const repo of g.repos) if (!byRepo.has(repo)) byRepo.set(repo, g.id);
  return { byId, byRepo };
}

/** The group the session's repository gives it, ignoring any move. */
export const repoGroupOf = (s: Pick<SessionState, "repoRoot" | "cwd">, index: GroupIndex): string | undefined => index.byRepo.get(repoKeyOf(s));

/**
 * The group whose lane the session is in, if any: a move wins (into a group, or out of all of them), else its
 * repository's group. A move into a group that no longer exists (deleted from another tab) is ignored.
 */
export function groupOf(s: Pick<SessionState, "repoRoot" | "cwd" | "assignedGroup">, index: GroupIndex): string | undefined {
  if (s.assignedGroup === null) return undefined;
  if (s.assignedGroup !== undefined && index.byId.has(s.assignedGroup)) return s.assignedGroup;
  return repoGroupOf(s, index);
}

/**
 * What to store for moving a session into `choice` (a group id, or null for no group): nothing (undefined) when its
 * repository already puts it there, so stored moves are only ever real exceptions.
 */
export function overrideFor(s: Pick<SessionState, "repoRoot" | "cwd">, choice: string | null, index: GroupIndex): string | null | undefined {
  return (repoGroupOf(s, index) ?? null) === choice ? undefined : choice;
}

/** Why a group name can't be used, or undefined when it can (the caller trims it first). */
export function groupNameError(name: string, groups: readonly Group[] = [], exceptId?: string): string | undefined {
  if (!name) return "Give the group a name.";
  if (name.length > GROUP_NAME_MAX) return `Keep the name to ${GROUP_NAME_MAX} characters.`;
  if (CONTROL.test(name)) return "The name can't contain control characters.";
  const lower = name.toLowerCase();
  if (groups.some((g) => g.id !== exceptId && g.name.toLowerCase() === lower)) return `A group named “${name}” already exists.`;
  return undefined;
}

/** Validates the repositories a group claims: absolute folder paths, deduplicated, at most GROUP_REPOS_MAX. */
export function parseRepos(value: unknown): string[] | { error: string } {
  if (!Array.isArray(value)) return { error: "repos must be a list of folders" };
  const ok = value.every((r) => typeof r === "string" && r.startsWith("/") && r.length <= PATH_MAX && !CONTROL.test(r));
  if (!ok) return { error: "repos must be absolute folder paths" };
  const repos = [...new Set(value as string[])];
  if (repos.length > GROUP_REPOS_MAX) return { error: `a group can claim at most ${GROUP_REPOS_MAX} folders` };
  return repos;
}

/** Validates session ids to move into a group: strings, deduplicated, at most GROUP_SESSIONS_MAX. */
export function parseSessionIds(value: unknown): string[] | { error: string } {
  if (!Array.isArray(value) || !value.every((id) => typeof id === "string" && id.length > 0 && id.length <= 200)) return { error: "sessionIds must be a list of session ids" };
  const ids = [...new Set(value as string[])];
  if (ids.length > GROUP_SESSIONS_MAX) return { error: `at most ${GROUP_SESSIONS_MAX} sessions at once` };
  return ids;
}
