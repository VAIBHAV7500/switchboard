import { HARNESS_DESCRIPTORS, isHarnessId } from "../../src/core/harnesses";
import { Search, X } from "lucide-react";
import { useRef } from "react";
import { STAGES, type StageId } from "../lib/board";
import { EMPTY_FILTER, isFiltering, type BoardFilter as Filter, type FilterOptions } from "../lib/filter";
import { cn } from "../lib/utils";
import { homeRelative } from "../lib/view";
import { Button } from "./ui/button";
import { MultiSelect } from "./ui/multi-select";
import { ToggleChip } from "./ui/toggle-chip";

interface Props {
  filter: Filter;
  options: FilterOptions;
  shown: number;
  total: number;
  onChange(next: Filter): void;
}

export const filterControl = "h-8 rounded-md border border-input bg-card text-sm focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring";

/** The board's filter bar: search, stage toggles, repository and model. One wrapping toolbar row. */
export function BoardFilter({ filter, options, shown, total, onChange }: Props) {
  const set = (patch: Partial<Filter>) => onChange({ ...filter, ...patch });
  const toggleStage = (id: StageId) => set({ stages: filter.stages.includes(id) ? filter.stages.filter((s) => s !== id) : [...filter.stages, id] });
  const active = isFiltering(filter);
  const searchRef = useRef<HTMLInputElement>(null);
  const clearQuery = () => {
    set({ query: "" });
    // The button unmounts once the query is empty; keep focus in the field instead of dropping it to <body>.
    searchRef.current?.focus();
  };
  return (
    <div role="search" aria-label="Filter sessions" className="flex flex-wrap items-center gap-x-4 gap-y-2" data-board-filter>
      <div className="relative w-full sm:w-64">
        <Search aria-hidden="true" className="pointer-events-none absolute top-1/2 start-2.5 size-4 -translate-y-1/2 text-muted-foreground" />
        <input
          ref={searchRef}
          type="search"
          aria-label="Search sessions"
          placeholder="Search title, branch, folder…"
          value={filter.query}
          spellCheck={false}
          autoComplete="off"
          onChange={(e) => set({ query: e.target.value })}
          onKeyDown={(e) => {
            if (e.key === "Escape" && filter.query) {
              e.stopPropagation();
              set({ query: "" });
            }
          }}
          className={cn(filterControl, "w-full ps-8 pe-8 [&::-webkit-search-cancel-button]:appearance-none")}
        />
        {filter.query ? (
          <Button
            size="icon-xs"
            variant="ghost"
            aria-label="Clear search"
            onClick={clearQuery}
            className="absolute top-1/2 end-1 -translate-y-1/2 text-muted-foreground hover:text-foreground"
          >
            <X aria-hidden="true" />
          </Button>
        ) : null}
      </div>

      {/* The shared toggle chip: pressed fills and shows a check, so a chosen stage never rests on the fill alone. */}
      <div role="group" aria-label="Stage" className="flex flex-wrap items-center gap-2">
        {STAGES.map((stage) => (
          <ToggleChip key={stage.id} pressed={filter.stages.includes(stage.id)} onPressedChange={() => toggleStage(stage.id)}>
            {stage.label}
            <span className="tabular-nums opacity-70">{options.stageCounts[stage.id]}</span>
          </ToggleChip>
        ))}
      </div>

      {options.repos.length > 1 ? (
        <MultiSelect
          label="Repository"
          options={options.repos.map((r) => ({ value: r.key, label: r.name, hint: homeRelative(r.key) }))}
          selected={filter.repos}
          onChange={(repos) => set({ repos })}
        />
      ) : null}
      {options.models.length > 1 ? (
        <MultiSelect label="Model" options={options.models.map((m) => ({ value: m, label: m }))} selected={filter.models} onChange={(models) => set({ models })} />
      ) : null}

      {options.harnesses.length > 1 ? (
        <MultiSelect label="Harness" options={options.harnesses.map((id) => ({ value: id, label: HARNESS_DESCRIPTORS[id].label }))} selected={filter.harnesses ?? []} onChange={(values) => set({ harnesses: values.filter(isHarnessId) })} />
      ) : null}

      <div className="ms-auto flex items-center gap-2">
        <span aria-live="polite" className="text-sm text-muted-foreground tabular-nums">
          {active ? `${shown} of ${total} sessions` : ""}
        </span>
        {active ? (
          <Button size="sm" variant="ghost" onClick={() => onChange(EMPTY_FILTER)}>
            <X aria-hidden="true" />
            Clear
          </Button>
        ) : null}
      </div>
    </div>
  );
}
