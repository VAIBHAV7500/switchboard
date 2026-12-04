import { ChevronDown } from "lucide-react";
import { BOARD_WINDOWS, parseWindowDays } from "../lib/board-window";
import { cn } from "../lib/utils";
import { formatCost } from "../lib/view";

import { filterControl } from "./BoardFilter";

interface Props {
  windowDays: number;
  sessions: number;
  costUsd: number;
  onWindowDays(days: number): void;
}

/** The selected time window and totals for the whole window, before filters. */
export function BoardScope({ windowDays, sessions, costUsd, onWindowDays }: Props) {
  return (
    <div className="flex flex-wrap items-center gap-3" data-board-scope>
      <span className="relative inline-flex">
        <select
          aria-label="Show sessions from"
          value={windowDays}
          onChange={(e) => onWindowDays(parseWindowDays(e.target.value))}
          className={cn(filterControl, "appearance-none ps-3 pe-8 font-medium text-foreground hover:bg-muted")}
          data-board-window
        >
          {BOARD_WINDOWS.map((window) => (
            <option key={window.days} value={window.days}>
              {window.label}
            </option>
          ))}
        </select>
        <ChevronDown aria-hidden="true" className="pointer-events-none absolute top-1/2 end-2.5 size-4 -translate-y-1/2 text-muted-foreground" />
      </span>
      {sessions > 0 ? (
        <span className="text-sm text-muted-foreground tabular-nums" data-board-totals>
          <span className="font-medium text-foreground">{sessions}</span> {sessions === 1 ? "session" : "sessions"}
          {costUsd > 0 ? (
            <>
              {" "}
              ·{" "}
              <span className="font-medium text-foreground" title="What these sessions have cost, estimated at list price by Claude Code" data-board-cost>
                {formatCost(costUsd)}
              </span>
            </>
          ) : null}
        </span>
      ) : null}
    </div>
  );
}
