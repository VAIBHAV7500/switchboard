import type { SessionTab } from "../lib/route";
import { useEffect, useId, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { foldsAway, STAGES, type Epic } from "../lib/board";
import { ChevronRight, ChevronsDownUp, ChevronsUpDown } from "lucide-react";
import { cn } from "../lib/utils";
import { Swimlane } from "./Swimlane";
import { Button } from "./ui/button";

/** Collapsed lanes, remembered per browser (repository paths; capped so it can't grow forever). */
export const COLLAPSED_KEY = "sb.collapsedEpics";
export const COLLAPSED_MAX = 100;
export const PINNED_KEY = "sb.pinnedLanes";
export const PINNED_MAX = 100;

type KeyValueStore = Pick<Storage, "getItem" | "setItem">;

const browserStorage = (): KeyValueStore | undefined => {
  try {
    return typeof localStorage === "undefined" ? undefined : localStorage;
  } catch {
    return undefined;
  }
};

function readKeySet(storage: KeyValueStore | undefined, key: string): Set<string> {
  try {
    const parsed: unknown = JSON.parse(storage?.getItem(key) ?? "[]");
    return new Set(Array.isArray(parsed) ? parsed.filter((k): k is string => typeof k === "string") : []);
  } catch {
    return new Set();
  }
}

function writeKeySet(storage: KeyValueStore | undefined, key: string, keys: Set<string>, max: number): void {
  try {
    storage?.setItem(key, JSON.stringify([...keys].slice(-max)));
  } catch {
    // Storage full or disabled: the change still lasts for this visit.
  }
}

export const readCollapsed = (storage: KeyValueStore | undefined) => readKeySet(storage, COLLAPSED_KEY);
export const writeCollapsed = (storage: KeyValueStore | undefined, keys: Set<string>) => writeKeySet(storage, COLLAPSED_KEY, keys, COLLAPSED_MAX);
export const readPinned = (storage: KeyValueStore | undefined) => readKeySet(storage, PINNED_KEY);
export const writePinned = (storage: KeyValueStore | undefined, keys: Set<string>) => writeKeySet(storage, PINNED_KEY, keys, PINNED_MAX);

/** Collapse (or expand) every listed lane, leaving remembered lanes not on the board untouched. */
export function setAllCollapsed(prev: Set<string>, keys: string[], collapse: boolean): Set<string> {
  const next = new Set(prev);
  for (const key of keys) {
    if (collapse) next.add(key);
    else next.delete(key);
  }
  return next;
}

/** Which lanes are collapsed, remembered in this browser. Owned by the page so the toolbar and the board share it. */
export function useCollapsedLanes() {
  const [collapsed, setCollapsed] = useState(() => readCollapsed(browserStorage()));
  useEffect(() => writeCollapsed(browserStorage(), collapsed), [collapsed]);
  const toggle = (key: string) =>
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (!next.delete(key)) next.add(key);
      return next;
    });
  const setAll = (keys: string[], collapse: boolean) => setCollapsed((prev) => setAllCollapsed(prev, keys, collapse));
  return { collapsed, toggle, setAll };
}

export function usePinnedLanes() {
  const [pinned, setPinned] = useState(() => readPinned(browserStorage()));
  useEffect(() => writePinned(browserStorage(), pinned), [pinned]);
  const toggle = (key: string) => setPinned((prev) => {
    const next = new Set(prev);
    if (!next.delete(key)) next.add(key);
    return next;
  });
  return { pinned, toggle };
}

/** Collapses every lane on the board, or expands them once all are collapsed. Hidden with fewer than two lanes. */
export function CollapseAllButton({ epics, collapsed, onSetAll }: { epics: Epic[]; collapsed: Set<string>; onSetAll(keys: string[], collapse: boolean): void }) {
  if (epics.length < 2) return null;
  const allCollapsed = epics.every((e) => collapsed.has(e.key));
  return (
    <Button size="sm" variant="outline" className="shrink-0" onClick={() => onSetAll(epics.map((e) => e.key), !allCollapsed)} data-toggle-all>
      {allCollapsed ? <ChevronsUpDown aria-hidden="true" /> : <ChevronsDownUp aria-hidden="true" />}
      {allCollapsed ? "Expand all" : "Collapse all"}
    </Button>
  );
}

/** The column headings, shown in the sticky page header (decorative: every cell's list names its stage). */
export function StageHeader({ epics }: { epics: Epic[] }) {
  return (
    <div aria-hidden="true" className="mx-auto hidden max-w-[96rem] grid-cols-5 gap-3 px-4 pb-2 lg:grid" data-stage-header>
      {STAGES.map((stage) => (
        // px-2 lines each heading up with the cards inside its column (the column's own padding).
        <span key={stage.id} className="flex items-center gap-2 px-2 text-xs font-semibold tracking-wider text-muted-foreground uppercase">
          {stage.label}
          <span className="tabular-nums">{epics.reduce((n, e) => n + e.stages[stage.id].length, 0)}</span>
        </span>
      ))}
    </div>
  );
}

/**
 * A card that changes column or lane is a new element. If the old one had focus, focus its new copy,
 * so keyboard users keep their place. Focus that moved elsewhere (the old card still exists) is left alone.
 */
function useKeepCardFocus(): void {
  const focused = useRef<HTMLElement | null>(null);
  useEffect(() => {
    const onFocusIn = (e: FocusEvent) => {
      focused.current = e.target instanceof Element ? e.target.closest<HTMLElement>("[data-session-id]") : null;
    };
    document.addEventListener("focusin", onFocusIn);
    return () => document.removeEventListener("focusin", onFocusIn);
  }, []);
  useLayoutEffect(() => {
    const old = focused.current;
    if (!old || old.isConnected || (document.activeElement && document.activeElement !== document.body)) return;
    const next = document.querySelector<HTMLElement>(`[data-session-id="${CSS.escape(old.dataset.sessionId ?? "")}"]`);
    focused.current = next;
    next?.focus({ preventScroll: true });
  });
}

/**
 * Esc hides the card tips (the context %) over the board until the pointer moves or focus changes, so a tip
 * covering a card's text can be dismissed without moving away (WCAG 1.4.13). See `data-tips-hidden` in styles.css.
 */
function useDismissTips(board: RefObject<HTMLElement | null>): void {
  useEffect(() => {
    const el = board.current;
    if (!el) return;
    const hide = (e: KeyboardEvent) => {
      if (e.key === "Escape") el.dataset.tipsHidden = "";
    };
    const show = () => delete el.dataset.tipsHidden;
    document.addEventListener("keydown", hide);
    el.addEventListener("pointermove", show);
    el.addEventListener("focusin", show);
    return () => {
      document.removeEventListener("keydown", hide);
      el.removeEventListener("pointermove", show);
      el.removeEventListener("focusin", show);
    };
  }, [board]);
}

interface Props {
  epics: Epic[];
  foldFinished?: boolean;
  now: number;
  /** The board's window (days), for the empty group's text. */
  windowDays?: number;
  /** Lanes collapsed in this browser (see useCollapsedLanes). */
  collapsed: Set<string>;
  onToggle(key: string): void;
  onOpen(sessionId: string, tab?: SessionTab): void;
  /** A lane's + starts a session in its folder (one of a group's); `returnTo` is where focus goes back to. */
  onNewSessionIn?(dir: string, returnTo?: string): void;
  /** The folder a + launch is starting in, if any. */
  launchingDir?: string;
  /** A group lane's ✎. */
  onEditGroup?(groupId: string): void;
  onTogglePin?(key: string): void;
}

type LaneProps = Omit<Props, "epics" | "foldFinished">;

function renderLane(epic: Epic, { now, windowDays, collapsed, onToggle, onOpen, onNewSessionIn, launchingDir, onEditGroup, onTogglePin }: LaneProps) {
  return (
    <Swimlane key={epic.key} epic={epic} now={now} windowDays={windowDays} collapsed={collapsed.has(epic.key)} onToggle={onToggle}
      onOpen={onOpen} onNewSessionIn={onNewSessionIn} launching={launchingDir !== undefined && epic.repos.includes(launchingDir)} onEditGroup={onEditGroup} onTogglePin={onTogglePin} />
  );
}

export function FinishedLanes({ epics, open, onToggle, ...laneProps }: Omit<LaneProps, "onToggle"> & {
  epics: Epic[];
  open: boolean;
  onToggle(): void;
  onToggleLane(key: string): void;
}) {
  const id = useId();
  return (
    <section aria-labelledby={`${id}-title`} className="flex flex-col gap-3" data-finished-lanes>
      <h2 id={`${id}-title`} className="text-base font-semibold">
        <button type="button" aria-expanded={open} aria-controls={`${id}-body`} onClick={onToggle}
          className="flex items-center gap-1 rounded-md focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring" data-finished-toggle>
          <ChevronRight aria-hidden="true" className={cn("size-4 motion-safe:transition-[rotate] motion-safe:duration-150 motion-safe:ease-out", open && "rotate-90")} />
          Finished <span className="tabular-nums">{epics.length}</span> <span className="text-sm font-normal text-muted-foreground">no open sessions</span>
        </button>
      </h2>
      <div id={`${id}-body`} hidden={!open} className="flex flex-col gap-6">
        {open ? epics.map((epic) => renderLane(epic, { ...laneProps, onToggle: laneProps.onToggleLane })) : null}
      </div>
    </section>
  );
}

/** After a pin toggle: the lane's pin wherever it now sits, else the Finished toggle it folded behind. */
export function pinFocusTarget(root: Pick<ParentNode, "querySelector" | "querySelectorAll">, key: string): HTMLElement | null {
  return [...root.querySelectorAll<HTMLElement>("[data-pin-lane]")].find((el) => el.getAttribute("data-pin-lane") === key) ?? root.querySelector<HTMLElement>("[data-finished-toggle]");
}

/** Kanban board: one swimlane per Epic (session group, then repository), five stage columns, a Story card per session. */
export function Board({ epics, foldFinished = true, ...laneProps }: Props) {
  const board = useRef<HTMLDivElement>(null);
  const [finishedOpen, setFinishedOpen] = useState(false);
  const pinToggled = useRef<string | undefined>(undefined);
  const onTogglePin = laneProps.onTogglePin && ((key: string) => { pinToggled.current = key; laneProps.onTogglePin!(key); });
  useLayoutEffect(() => {
    const key = pinToggled.current;
    pinToggled.current = undefined;
    if (key === undefined || !board.current) return;
    const target = pinFocusTarget(board.current, key);
    if (target && target !== document.activeElement) target.focus({ preventScroll: true });
  });
  useKeepCardFocus();
  useDismissTips(board);
  const finished = epics.filter(foldsAway);
  const folding = foldFinished && finished.length > 0 && finished.length < epics.length;
  const visible = folding ? epics.filter((epic) => !foldsAway(epic)) : epics;
  return (
    <div ref={board} className="flex flex-col gap-6" data-board>
      {visible.map((epic) => renderLane(epic, { ...laneProps, onTogglePin }))}
      {folding ? <FinishedLanes {...laneProps} onTogglePin={onTogglePin} epics={finished} open={finishedOpen} onToggle={() => setFinishedOpen((open) => !open)} onToggleLane={laneProps.onToggle} /> : null}
    </div>
  );
}
