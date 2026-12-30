/**
 * The board's filter (pure): free text plus stage, repository and model. Empty fields match everything,
 * so the default filter shows the whole board.
 */
import { descriptorFor, harnessOf, isValidHarnessId, type HarnessId } from "../../src/core/harnesses";
import type { SessionState } from "../../src/core/types";
import { epicKey, lastSegment, onBoard, STAGES, stageOf, storyTitle, type StageId } from "./board";
import { DEFAULT_WINDOW_DAYS } from "./board-window";

export interface BoardFilter {
  query: string;
  /** Stages to show; empty shows every stage. */
  stages: StageId[];
  /** Epic keys (repository or folder); empty is any. */
  repos: string[];
  /** Model ids; empty is any. */
  models: string[];
  harnesses?: HarnessId[];
}

export const EMPTY_FILTER: BoardFilter = { query: "", stages: [], repos: [], models: [], harnesses: [] };

export const isFiltering = (f: BoardFilter): boolean => f.query.trim() !== "" || f.stages.length > 0 || f.repos.length > 0 || f.models.length > 0 || (f.harnesses?.length ?? 0) > 0;

/** Text the search box looks in: what the card shows, plus branch, folder and the last prompt. */
function haystack(s: SessionState): string {
  return [storyTitle(s), s.project, s.gitBranch, s.cwd, s.currentPrompt, s.model, descriptorFor(s).label].filter(Boolean).join("\n").toLowerCase();
}

export function matchesFilter(s: SessionState, f: BoardFilter): boolean {
  if (f.stages.length > 0 && !f.stages.includes(stageOf(s))) return false;
  if (f.repos.length > 0 && !f.repos.includes(epicKey(s))) return false;
  if (f.models.length > 0 && !(s.model && f.models.includes(s.model))) return false;
  if (f.harnesses?.length && !f.harnesses.includes(harnessOf(s))) return false;
  // Every word must appear somewhere, in any order: "api main" finds the api repo's main branch.
  const words = f.query.toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return true;
  const text = haystack(s);
  return words.every((w) => text.includes(w));
}

export interface FilterOptions {
  stageCounts: Record<StageId, number>;
  repos: { key: string; name: string }[];
  models: string[];
  harnesses: HarnessId[];
}

/** Choices offered by the filter bar, from the sessions on the board (before filtering, so a choice never vanishes once picked). */
export function filterOptions(sessions: SessionState[], nowMs: number, windowDays = DEFAULT_WINDOW_DAYS): FilterOptions {
  const shown = sessions.filter((s) => onBoard(s, nowMs, windowDays));
  const stageCounts = Object.fromEntries(STAGES.map((st) => [st.id, 0])) as Record<StageId, number>;
  for (const s of shown) stageCounts[stageOf(s)]++;
  const repoKeys = [...new Set(shown.map(epicKey))];
  const repos = repoKeys.map((key) => ({ key, name: lastSegment(key) || key })).sort((a, b) => a.name.localeCompare(b.name) || a.key.localeCompare(b.key));
  const models = [...new Set(shown.map((s) => s.model).filter((m): m is string => !!m))].sort();
  const harnesses = [...new Set(shown.map(harnessOf))].sort();
  return { stageCounts, repos, models, harnesses };
}

/** Stored per tab, so a reload (e.g. after a server restart) keeps the filter. */
export const FILTER_KEY = "sb.boardFilter";

type KeyValueStore = Pick<Storage, "getItem" | "setItem">;

const STAGE_IDS = new Set<string>(STAGES.map((s) => s.id));
const str = (v: unknown): string => (typeof v === "string" ? v : "");
const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);

export function readFilter(storage: KeyValueStore | undefined): BoardFilter {
  try {
    const raw = JSON.parse(storage?.getItem(FILTER_KEY) ?? "null") as Record<string, unknown> | null;
    if (!raw || typeof raw !== "object") return EMPTY_FILTER;
    const stages = strings(raw.stages).filter((s): s is StageId => STAGE_IDS.has(s));
    return { query: str(raw.query), stages, repos: strings(raw.repos), models: strings(raw.models), harnesses: strings(raw.harnesses).filter(isValidHarnessId) };
  } catch {
    return EMPTY_FILTER;
  }
}

export function writeFilter(storage: KeyValueStore | undefined, f: BoardFilter): void {
  try {
    storage?.setItem(FILTER_KEY, JSON.stringify(f));
  } catch {
    // Storage full or disabled: the filter still applies for this visit.
  }
}
