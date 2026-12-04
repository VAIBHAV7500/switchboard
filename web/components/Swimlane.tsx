import type { SessionTab } from "../lib/route";
import { ChevronRight, Layers, Loader, Pencil, Pin, Plus } from "lucide-react";
import { useId, useState, type ReactNode } from "react";
import type { SessionState } from "../../src/core/types";
import { lastSegment, STAGES, type Epic, type Stage } from "../lib/board";
import { DEFAULT_WINDOW_DAYS, windowOf } from "../lib/board-window";
import { cn } from "../lib/utils";
import { formatCost, homeRelative } from "../lib/view";
import { GroupLaunchMenu } from "./GroupLaunchMenu";
import { SessionCard } from "./SessionCard";
import { Badge } from "./ui/badge";
import { Button } from "./ui/button";

/** Done keeps recent sessions: show the newest few per lane, the rest on request. */
export const DONE_VISIBLE = 3;
export const BRANCHES_SHOWN = 3;
export const REPOS_SHOWN = 3;

interface Props {
  epic: Epic;
  now: number;
  /** The board's window (days); the empty group's text names it. */
  windowDays?: number;
  collapsed: boolean;
  onToggle(key: string): void;
  onOpen(sessionId: string, tab?: SessionTab): void;
  /** Starts a session in a folder (the lane's +); `returnTo` is where focus goes back to. No + without it. */
  onNewSessionIn?(dir: string, returnTo?: string): void;
  /** A session is being started in this lane's folder (one of a group's). */
  launching?: boolean;
  /** A group lane's ✎: edits the group. */
  onEditGroup?(groupId: string): void;
  onTogglePin?(key: string): void;
}

/** "api, sdk, docs +2": a group's repositories by name. */
export function repoNames(repos: string[]): string {
  const names = repos.map((r) => lastSegment(r) || r);
  const shown = names.slice(0, REPOS_SHOWN).join(", ");
  return names.length > REPOS_SHOWN ? `${shown} +${names.length - REPOS_SHOWN}` : shown;
}

/** "1 working · 1 your turn" for a collapsed lane. */
export function stageCounts(epic: Epic): string {
  return STAGES.filter((st) => epic.stages[st.id].length > 0)
    .map((st) => `${epic.stages[st.id].length} ${st.label.toLowerCase()}`)
    .join(" · ");
}

function branchText(branches: string[]): string | undefined {
  if (branches.length === 0) return undefined;
  const shown = branches.slice(0, BRANCHES_SHOWN).join(", ");
  return branches.length > BRANCHES_SHOWN ? `${shown} +${branches.length - BRANCHES_SHOWN}` : shown;
}

interface CellProps {
  stage: Stage;
  sessions: SessionState[];
  total: number;
  now: number;
  onOpen(sessionId: string, tab?: SessionTab): void;
  footer?: ReactNode;
  /** A group lane: cards name their repository. */
  showRepo: boolean;
}

/**
 * One stage of one lane. Each list carries its stage in its label, so the board's column header can stay decorative.
 * From 1024px every cell is a soft column (radius 20 = card 12 + padding 8), so an empty stage needs no outline.
 * Done is recent history: one line per session, so the live stages keep the room.
 */
function Cell({ stage, sessions, total, now, onOpen, footer, showRepo }: CellProps) {
  const label = `${stage.label} (${total})`;
  return (
    <div className="flex min-w-0 flex-col gap-2 lg:rounded-[20px] lg:bg-track lg:p-2" data-stage={stage.id}>
      {total > 0 ? (
        <>
          <p aria-hidden="true" className="text-xs font-semibold tracking-wider text-muted-foreground uppercase lg:hidden">
            {label}
          </p>
          <ul role="list" aria-label={label} className="flex flex-col gap-2">
            {sessions.map((s) => (
              <li key={s.sessionId}>
                <SessionCard session={s} now={now} onOpen={onOpen} compact={stage.id === "done"} showRepo={showRepo} />
              </li>
            ))}
          </ul>
          {footer}
        </>
      ) : (
        <div aria-hidden="true" className="hidden min-h-16 lg:block" />
      )}
    </div>
  );
}

interface LaunchProps {
  epic: Epic;
  launching: boolean;
  onNewSessionIn(dir: string, returnTo?: string): void;
}

/** The lane's +: a repository's folder at once; a group's one repository at once, or a menu of several; none for a group without repositories. */
function LaneLaunch({ epic, launching, onNewSessionIn }: LaunchProps) {
  if (epic.kind === "group" && epic.repos.length > 1) {
    return <GroupLaunchMenu groupId={epic.groupId ?? ""} groupName={epic.name} repos={epic.repos} launching={launching} onLaunch={onNewSessionIn} />;
  }
  const dir = epic.repos[0];
  if (!dir) return null;
  const where = epic.kind === "group" ? `${lastSegment(dir)} (${epic.name})` : epic.name;
  return (
    <Button
      variant="ghost"
      size="icon-sm"
      className="-mx-1 size-7"
      aria-label={`New session in ${where}`}
      title={`New session in ${homeRelative(dir)}`}
      disabled={launching}
      onClick={() => onNewSessionIn(dir)}
      data-new-session-in={dir}
    >
      {launching ? <Loader aria-hidden="true" className="motion-safe:animate-spin" /> : <Plus aria-hidden="true" />}
    </Button>
  );
}

/** Where the lane's sessions are: the repository's folder, or a group's repositories by name (all of them in the tooltip). */
function LaneLocation({ epic }: { epic: Epic }) {
  if (epic.kind === "repo") {
    return (
      <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground" title={epic.key}>
        {homeRelative(epic.key)}
      </span>
    );
  }
  return (
    <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground" title={epic.repos.map(homeRelative).join("\n")} data-group-repos>
      {epic.repos.length > 0 ? repoNames(epic.repos) : "No repositories: only sessions moved here"}
    </span>
  );
}

/** An Epic: every session of one repository (or folder), or of a session group, across the five stages. */
export function Swimlane({ epic, now, windowDays = DEFAULT_WINDOW_DAYS, collapsed, onToggle, onOpen, onNewSessionIn, launching = false, onEditGroup, onTogglePin }: Props) {
  const id = useId();
  const [allDone, setAllDone] = useState(false);
  const isGroup = epic.kind === "group";
  const done = epic.stages.done;
  const hiddenDone = done.length - DONE_VISIBLE;
  const branches = isGroup ? undefined : branchText(epic.branches);
  const doneFooter =
    hiddenDone > 0 ? (
      <Button size="sm" variant="ghost" aria-expanded={allDone} onClick={() => setAllDone(!allDone)} data-done-more>
        {allDone ? "Show fewer" : `Show ${hiddenDone} more`}
      </Button>
    ) : undefined;
  const empty = (
    <p className="rounded-[20px] bg-track px-4 py-3 text-sm text-muted-foreground" data-group-empty>
      No sessions in {windowOf(windowDays).phrase}.{epic.repos.length > 0 ? " Start one with +, or in any of its repositories." : " Add repositories with Edit, or move sessions here."}
    </p>
  );
  const cells = STAGES.map((stage) => {
    const list = epic.stages[stage.id];
    const shown = stage.id === "done" && !allDone ? list.slice(0, DONE_VISIBLE) : list;
    return <Cell key={stage.id} stage={stage} sessions={shown} total={list.length} now={now} onOpen={onOpen} footer={stage.id === "done" ? doneFooter : undefined} showRepo={isGroup} />;
  });
  return (
    <section aria-labelledby={`${id}-title`} className="flex flex-col gap-3" data-epic={epic.key} data-lane-kind={epic.kind}>
      {/* Identity first (name, what needs you), then metadata; the folder takes what room is left. */}
      <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
        <h2 id={`${id}-title`} className="text-base font-semibold">
          <button
            type="button"
            aria-expanded={!collapsed}
            aria-controls={`${id}-body`}
            onClick={() => onToggle(epic.key)}
            className="flex items-center gap-1 rounded-md focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
            data-epic-toggle
          >
            <ChevronRight aria-hidden="true" className={cn("size-4 motion-safe:transition-[rotate] motion-safe:duration-150 motion-safe:ease-out", !collapsed && "rotate-90")} />
            {isGroup ? <Layers aria-hidden="true" className="me-0.5 size-4 text-muted-foreground" /> : null}
            {epic.name}
            {isGroup ? <span className="sr-only"> (group)</span> : null}
          </button>
        </h2>
        {onNewSessionIn ? <LaneLaunch epic={epic} launching={launching} onNewSessionIn={onNewSessionIn} /> : null}
        {isGroup && epic.groupId && onEditGroup ? (
          <Button
            variant="ghost"
            size="icon-sm"
            className="-mx-1 size-7"
            aria-label={`Edit group ${epic.name}`}
            title="Edit group"
            onClick={() => onEditGroup(epic.groupId as string)}
            data-edit-group={epic.groupId}
          >
            <Pencil aria-hidden="true" />
          </Button>
        ) : null}
        {onTogglePin ? (
          <Button
            variant="ghost"
            size="icon-sm"
            className="-mx-1 size-7"
            aria-label={`Pin ${epic.name}`}
            aria-pressed={epic.pinned}
            title={epic.pinned ? "Unpin: let this lane fold into Finished when its sessions end" : "Pin: keep this lane open and first"}
            onClick={() => onTogglePin(epic.key)}
            data-pin-lane={epic.key}
          >
            <Pin aria-hidden="true" fill={epic.pinned ? "currentColor" : undefined} className={epic.pinned ? "text-foreground" : "text-muted-foreground"} />
          </Button>
        ) : null}
        {epic.waiting > 0 ? <Badge variant="attention-soft">{epic.waiting} need you</Badge> : null}
        {collapsed ? (
          <span className="text-xs text-muted-foreground" data-epic-counts>
            {stageCounts(epic)}
          </span>
        ) : null}
        {branches ? <span className="text-xs text-muted-foreground">{branches}</span> : null}
        <span className="text-xs text-muted-foreground tabular-nums">
          {epic.total} {epic.total === 1 ? "session" : "sessions"}
          {epic.costUsd > 0 ? ` · ${formatCost(epic.costUsd)}` : ""}
        </span>
        <LaneLocation epic={epic} />
      </div>
      <div id={`${id}-body`} hidden={collapsed} className={epic.total === 0 ? undefined : "grid grid-cols-1 gap-3 lg:grid-cols-5"}>
        {collapsed ? null : epic.total === 0 ? empty : cells}
      </div>
    </section>
  );
}
