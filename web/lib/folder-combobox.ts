import { isPathLike } from "./folder-match";

export interface FolderComboboxState { open: boolean; active: string | null; query: string }
type Results = string[];
export type FolderComboboxAction =
  | { type: "focus" | "down" | "up"; results: Results }
  | { type: "type" | "resultsChanged"; query: string; results: Results }
  | { type: "enter" | "escape" | "blur" | "pick" };
const initialActive = (query: string, results: Results) => query && !isPathLike(query) ? results[0] ?? null : null;
export const initialFolderCombobox = (query: string): FolderComboboxState => ({ open: !query, active: null, query });

export function folderComboboxReducer(state: FolderComboboxState, action: FolderComboboxAction): FolderComboboxState {
  switch (action.type) {
    case "focus": return { ...state, open: true, active: initialActive(state.query, action.results) };
    case "type": return { open: true, query: action.query, active: initialActive(action.query, action.results) };
    case "resultsChanged": return { ...state, query: action.query, active: state.active && action.results.includes(state.active) ? state.active : initialActive(action.query, action.results) };
    case "down":
    case "up": {
      const { results } = action;
      if (!results.length) return { ...state, open: true, active: null };
      const index = state.active ? results.indexOf(state.active) : -1;
      const next = index < 0 ? (action.type === "down" ? 0 : results.length - 1) : Math.max(0, Math.min(results.length - 1, index + (action.type === "down" ? 1 : -1)));
      return { ...state, open: true, active: results[next] ?? null };
    }
    case "enter": return state.active && state.open ? { ...state, open: false, active: null } : state;
    case "escape": case "blur": case "pick": return { ...state, open: false, active: null };
  }
}
