import type { SessionTab } from "../lib/route";
import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { STAGES, type Epic } from "../lib/board";
import { ChevronsDownUp, ChevronsUpDown } from "lucide-react";
import { Swimlane } from "./Swimlane";
import { Button } from "./ui/button";

/** Collapsed lanes, remembered per browser (repository paths; capped so it can't grow forever). */
export const COLLAPSED_KEY = "sb.collapsedEpics";
export const COLLAPSED_MAX = 100;

type KeyValueStore = Pick<Storage, "getItem" | "setItem">;

const browserStorage = (): KeyValueStore | undefined => (typeof localStorage === "undefined" ? undefined : localStorage);

export function readCollapsed(storage: KeyValueStore | undefined): Set<string> {
  try {
    const parsed: unknown = JSON.parse(storage?.getItem(COLLAPSED_KEY) ?? "[]");
    return new Set(Array.isArray(parsed) ? parsed.filter((k): k is string => typeof k === "string") : []);
  } catch {
    return new Set();
  }
}

export function writeCollapsed(storage: KeyValueStore | undefined, keys: Set<string>): void {
  try {
    storage?.setItem(COLLAPSED_KEY, JSON.stringify([...keys].slice(-COLLAPSED_MAX)));
  } catch {
    // Storage full or disabled: the lanes still collapse for this visit.
  }
}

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
}

/** Kanban board: one swimlane per Epic (session group, then repository), five stage columns, a Story card per session. */
export function Board({ epics, now, windowDays, collapsed, onToggle, onOpen, onNewSessionIn, launchingDir, onEditGroup }: Props) {
  const board = useRef<HTMLDivElement>(null);
  useKeepCardFocus();
  useDismissTips(board);
  return (
    <div ref={board} className="flex flex-col gap-6" data-board>
      {epics.map((epic) => (
        <Swimlane
          key={epic.key}
          epic={epic}
          now={now}
          windowDays={windowDays}
          collapsed={collapsed.has(epic.key)}
          onToggle={onToggle}
          onOpen={onOpen}
          onNewSessionIn={onNewSessionIn}
          launching={launchingDir !== undefined && epic.repos.includes(launchingDir)}
          onEditGroup={onEditGroup}
        />
      ))}
    </div>
  );
}
