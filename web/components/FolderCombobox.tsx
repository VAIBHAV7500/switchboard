import { useEffect, useId, useReducer, useRef, type KeyboardEvent, type ReactNode, type RefObject } from "react";
import type { RecentFolder } from "../lib/api";
import { folderComboboxReducer, initialFolderCombobox } from "../lib/folder-combobox";
import { rankFolders } from "../lib/folder-match";
import { ErrorText } from "./ui/error-text";

function relativeTime(iso: string): string {
  const seconds = (Date.parse(iso) - Date.now()) / 1000;
  const abs = Math.abs(seconds);
  const [divisor, unit]: [number, Intl.RelativeTimeFormatUnit] = abs < 60 ? [1, "second"] : abs < 3600 ? [60, "minute"] : abs < 86400 ? [3600, "hour"] : abs < 2592000 ? [86400, "day"] : abs < 31536000 ? [2592000, "month"] : [31536000, "year"];
  return new Intl.RelativeTimeFormat(undefined, { numeric: "auto" }).format(Math.round(seconds / divisor), unit);
}

interface Props {
  value: string; onChange(value: string): void; folders: RecentFolder[]; error?: string;
  inputRef: RefObject<HTMLInputElement | null>; action?: ReactNode; picking?: boolean; initialDir?: string;
}

export function FolderCombobox({ value, onChange, folders, error, inputRef, action, picking, initialDir }: Props) {
  const [state, dispatch] = useReducer(folderComboboxReducer, initialDir ?? "", initialFolderCombobox);
  const firstFocus = useRef(true);
  const id = useId();
  const listId = `${id}-folders`;
  const results = rankFolders(value, folders);
  const resultIds = results.map((f) => f.dir);
  const activeIndex = state.active ? resultIds.indexOf(state.active) : -1;
  const activeId = state.open && activeIndex >= 0 ? `${listId}-${activeIndex}` : undefined;
  const show = state.open && folders.length > 0;
  const showList = show && results.length > 0;
  useEffect(() => { dispatch({ type: "resultsChanged", query: value, results: resultIds }); }, [value, folders]);
  useEffect(() => { if (activeId) document.getElementById(activeId)?.scrollIntoView?.({ block: "nearest" }); }, [activeId]);

  const pick = (folder: RecentFolder) => { onChange(folder.dir); dispatch({ type: "pick" }); };
  const keyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.nativeEvent.isComposing && ["Enter", "ArrowDown", "ArrowUp"].includes(e.key)) return;
    if (e.key === "Escape" && show) { e.preventDefault(); e.stopPropagation(); dispatch({ type: "escape" }); }
    else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      if (!folders.length) return;
      e.preventDefault(); dispatch({ type: e.key === "ArrowDown" ? "down" : "up", results: resultIds });
    } else if (e.key === "Enter" && show && activeIndex >= 0) {
      e.preventDefault(); pick(results[activeIndex]!);
    }
  };
  const hint = picking ? "Choose a folder in the window that just opened." : folders.length ? "Pick a recent folder, or type a path starting with / or ~/." : "An absolute path, or one starting with ~/.";
  return (
    <div className="flex flex-col gap-1">
      <label htmlFor="new-dir" className="text-sm font-medium">Folder</label>
      <div className="relative">
        <div className="flex gap-2">
          <input
            ref={inputRef}
            id="new-dir"
            name="new-dir"
            value={value}
            placeholder="~/projects/my-repo"
            spellCheck={false}
            autoComplete="off"
            data-autofocus
            role="combobox"
            aria-autocomplete="list"
            aria-expanded={showList}
            aria-controls={showList ? listId : undefined}
            aria-activedescendant={activeId}
            aria-invalid={error ? true : undefined}
            aria-describedby={`new-dir-hint${error ? " new-dir-error" : ""}`}
            onFocus={() => {
              if (firstFocus.current && initialDir) {
                firstFocus.current = false;
                return;
              }
              firstFocus.current = false;
              dispatch({ type: "focus", results: resultIds });
            }}
            onBlur={() => dispatch({ type: "blur" })}
            onKeyDown={keyDown}
            onChange={(e) => {
              const query = e.target.value;
              onChange(query);
              dispatch({ type: "type", query, results: rankFolders(query, folders).map((f) => f.dir) });
            }}
            className="h-10 min-w-0 flex-1 rounded-md border border-input bg-card px-3 font-mono text-sm focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
          />
          {action}
        </div>
        {show ? (
          <div className="absolute left-0 right-0 top-full z-10 mt-1 rounded-md border bg-background shadow-lg">
            {showList ? (
              <ul id={listId} role="listbox" aria-label="Recent folders" className="max-h-96 overflow-y-auto py-1">
                {results.map((folder, index) => (
                  <li
                    key={folder.dir}
                    id={`${listId}-${index}`}
                    role="option"
                    aria-selected={index === activeIndex}
                    onMouseDown={(e) => { e.preventDefault(); pick(folder); }}
                    className={`cursor-pointer px-3 py-2 text-sm ${index === activeIndex ? "bg-accent" : ""}`}
                  >
                    <div className="flex justify-between gap-2">
                      <strong className="truncate">{folder.name}</strong>
                      <span className="shrink-0 text-xs text-muted-foreground">{relativeTime(folder.lastUsed)}</span>
                    </div>
                    <div className="truncate text-xs text-muted-foreground">{folder.dir}</div>
                    {folder.repoRoot ? <div className="truncate text-xs text-muted-foreground">Repository: {folder.repoRoot}</div> : null}
                  </li>
                ))}
              </ul>
            ) : (
              <div className="px-3 py-2 text-sm text-muted-foreground">
                No recent folder matches “{value}”. Type the full path, or use Browse…
              </div>
            )}
          </div>
        ) : null}
      </div>
      <p id="new-dir-hint" aria-live="polite" className="text-xs text-muted-foreground">{hint}</p>
      <span className="sr-only" aria-live="polite">
        {show ? (results.length ? `${results.length} recent folders available.` : `No recent folder matches ${value}.`) : ""}
      </span>
      {error ? <ErrorText id="new-dir-error" role="alert" data-field-error>{error}</ErrorText> : null}
    </div>
  );
}
