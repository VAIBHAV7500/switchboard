import type { SessionTab } from "../lib/route";
import { Layers, Plus } from "lucide-react";
import { useEffect, useState } from "react";
import type { Group } from "../../src/core/types";
import { boardTotals, buildBoard } from "../lib/board";
import { DEFAULT_WINDOW_DAYS, windowOf } from "../lib/board-window";
import { EMPTY_FILTER, filterOptions, isFiltering, matchesFilter, readFilter, writeFilter } from "../lib/filter";
import { AppHeader, type AppHeaderProps } from "./AppHeader";
import { Board, CollapseAllButton, StageHeader, useCollapsedLanes, usePinnedLanes } from "./Board";
import { BoardFilter } from "./BoardFilter";
import { BoardScope } from "./BoardScope";
import { UpdateBanner } from "./UpdateBanner";
import { UpdateAvailableBanner } from "./UpdateAvailableBanner";
import { Button } from "./ui/button";

export interface DashboardProps extends AppHeaderProps {
  announcement: string;
  snapshotLoaded?: boolean;
  snapshotFailed?: boolean;
  /** Days of ended sessions on the board (BOARD_WINDOWS); 1 by default. */
  windowDays?: number;
  /** Picks another window; the board's scope row (and its select) shows only with it. */
  onWindowDays?(days: number): void;
  onOpen(sessionId: string, tab?: SessionTab): void;
  /** The server serves a newer dashboard than this tab runs. */
  updateAvailable?: boolean;
  onReload?(): void;
  onApplyUpdate?(): void;
  updateError?: string;
  /** A modal or dialog is open over the board: take the board out of the keyboard and screen-reader order. */
  inert?: boolean;
  /** A lane's + starts a session in that folder; the folder of one starting now. */
  onNewSessionIn?(dir: string, returnTo?: string): void;
  launchingDir?: string;
  /** Session groups: each is a lane of its own, above the repositories. */
  groups?: Group[];
  /** "New group" (toolbar) and a group lane's ✎. */
  onNewGroup?(): void;
  onEditGroup?(groupId: string): void;
}

function EmptyState({ onNewSession, windowDays }: { onNewSession(): void; windowDays: number }) {
  return (
    <div className="flex flex-col items-center gap-2 rounded-[20px] bg-track p-8 text-center">
      <p className="font-medium">No sessions in {windowOf(windowDays).phrase}</p>
      <p className="max-w-prose text-sm text-muted-foreground">
        Make sure the hook plugin is installed (<code className="font-mono">sb install</code>), then start a Claude Code session. It appears here on its first event.
      </p>
      <Button size="sm" variant="outline" className="mt-2" onClick={onNewSession}>
        <Plus aria-hidden="true" />
        Start a session
      </Button>
    </div>
  );
}

function NoMatches({ onClear }: { onClear(): void }) {
  return (
    <div className="flex flex-col items-center gap-2 rounded-[20px] bg-track p-8 text-center">
      <p className="font-medium">No sessions match these filters</p>
      <Button size="sm" variant="outline" className="mt-2" onClick={onClear}>
        Clear filters
      </Button>
    </div>
  );
}

const tabStorage = () => (typeof sessionStorage === "undefined" ? undefined : sessionStorage);

function SignedOut() {
  return (
    <div className="rounded-[20px] bg-track p-8 text-center">
      <p className="font-medium">You're signed out</p>
      <p className="mt-2 text-sm text-muted-foreground">
        Run <code className="font-mono">sb open</code> in a terminal to open the dashboard signed in.
      </p>
    </div>
  );
}

export function Dashboard(p: DashboardProps) {
  const [filter, setFilter] = useState(() => readFilter(tabStorage()));
  const lanes = useCollapsedLanes();
  const pins = usePinnedLanes();
  useEffect(() => writeFilter(tabStorage(), filter), [filter]);
  const groups = p.groups ?? [];
  const windowDays = p.windowDays ?? DEFAULT_WINDOW_DAYS;
  const all = buildBoard(p.sessions, p.now, groups, { windowDays, pinned: pins.pinned });
  // An empty group shows (to start a session in it) unless a filter is narrowing the board.
  const epics = buildBoard(
    p.sessions.filter((s) => matchesFilter(s, filter)),
    p.now,
    groups,
    { showEmptyGroups: !isFiltering(filter), windowDays, pinned: pins.pinned },
  );
  const totals = boardTotals(all);
  const total = totals.sessions;
  const shown = epics.reduce((n, e) => n + e.total, 0);
  const showBoard = p.connection !== "signed-out" && all.length > 0;
  const inert = p.inert || undefined;
  return (
    <div className="min-h-screen">
      <UpdateBanner show={!!p.updateAvailable} onReload={p.onReload ?? (() => window.location.reload())} />
      <UpdateAvailableBanner info={p.updateInfo ?? null} error={p.updateError} onUpdate={() => p.onApplyUpdate?.()} />
      {/*
        Sticky from 1024px only, where it carries the column headings; below that the board stacks and each stage
        labels itself, so a tall wrapped header would only cover the cards.
      */}
      <AppHeader variant="board" {...p}>
        {showBoard ? <StageHeader epics={epics} /> : null}
      </AppHeader>
      <main inert={inert} className="mx-auto flex max-w-[96rem] flex-col gap-8 px-4 py-6">
        {p.connection === "signed-out" ? (
          <SignedOut />
        ) : (
          <>
            {!showBoard ? (
              <>
                {p.onWindowDays ? <BoardScope windowDays={windowDays} sessions={totals.sessions} costUsd={totals.costUsd} onWindowDays={p.onWindowDays} /> : null}
                {p.snapshotLoaded === false ? (
                  <div role="status" className="rounded-[20px] bg-track p-8 text-center">{p.snapshotFailed ? "Could not load sessions. Retrying…" : "Loading sessions…"}</div>
                ) : <EmptyState onNewSession={p.onNewSession} windowDays={windowDays} />}
              </>
            ) : (
              <>
                <div className="flex flex-col gap-3">
                  <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
                    {p.onWindowDays ? <BoardScope windowDays={windowDays} sessions={totals.sessions} costUsd={totals.costUsd} onWindowDays={p.onWindowDays} /> : <span />}
                    <div className="flex shrink-0 items-center gap-2">
                      {p.onNewGroup ? (
                        <Button size="sm" variant="outline" onClick={p.onNewGroup} title="Show sessions from several repositories in one lane" data-new-group>
                          <Layers aria-hidden="true" />
                          New group
                        </Button>
                      ) : null}
                      <CollapseAllButton epics={epics} collapsed={lanes.collapsed} onSetAll={lanes.setAll} />
                    </div>
                  </div>
                  <BoardFilter filter={filter} options={filterOptions(p.sessions, p.now, windowDays)} shown={shown} total={total} onChange={setFilter} />
                </div>
                {epics.length === 0 ? <NoMatches onClear={() => setFilter(EMPTY_FILTER)} /> : null}
                <Board
                  epics={epics}
                  foldFinished={!isFiltering(filter)}
                  now={p.now}
                  windowDays={windowDays}
                  collapsed={lanes.collapsed}
                  onToggle={lanes.toggle}
                  onTogglePin={pins.toggle}
                  onOpen={p.onOpen}
                  onNewSessionIn={p.onNewSessionIn}
                  launchingDir={p.launchingDir}
                  onEditGroup={p.onEditGroup}
                />
              </>
            )}
          </>
        )}
      </main>
      {/* Outside the inert board, so "a session needs you" is still announced while a modal is open. */}
      <div aria-live="polite" className="sr-only" data-announcement>
        {p.announcement}
      </div>
    </div>
  );
}
