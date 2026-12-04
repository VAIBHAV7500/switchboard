import { useRef, type KeyboardEvent, type ReactNode } from "react";
import type { SessionTab } from "../../lib/route";
import { nextTabIndex, TAB_LABELS } from "../../lib/session-tabs";
import { cn } from "../../lib/utils";

export interface TabItem {
  id: SessionTab;
  count?: number;
}

export const tabId = (base: string, tab: SessionTab) => `${base}-tab-${tab}`;
export const panelId = (base: string, tab: SessionTab) => `${base}-panel-${tab}`;

/**
 * APG tabs with manual activation: ←/→, Home and End move focus; Enter or Space (a click) opens the tab.
 * Manual, because opening Terminal connects a tmux client. Only the open tab is in the Tab order.
 */
export function TabList({ base, tabs, active, label, onSelect }: { base: string; tabs: TabItem[]; active: SessionTab; label: string; onSelect(tab: SessionTab): void }) {
  const list = useRef<HTMLDivElement>(null);
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const buttons = [...(list.current?.querySelectorAll<HTMLButtonElement>('[role="tab"]') ?? [])];
    const from = buttons.findIndex((b) => b === document.activeElement);
    const next = nextTabIndex(e.key, Math.max(0, from), buttons.length);
    if (next === undefined) return;
    e.preventDefault();
    buttons[next]?.focus();
  };
  return (
    <div ref={list} role="tablist" aria-label={label} onKeyDown={onKeyDown} className="flex shrink-0 gap-1 overflow-x-auto border-b px-4" data-tabs>
      {tabs.map(({ id, count }) => {
        const selected = id === active;
        return (
          <button
            key={id}
            type="button"
            role="tab"
            id={tabId(base, id)}
            aria-selected={selected}
            aria-controls={panelId(base, id)}
            aria-label={count === undefined ? undefined : `${TAB_LABELS[id]} (${count})`}
            tabIndex={selected ? 0 : -1}
            onClick={() => onSelect(id)}
            className={cn(
              "-mb-px flex h-11 shrink-0 items-center gap-1.5 border-b-2 px-3 text-sm font-medium whitespace-nowrap focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring",
              selected ? "border-foreground text-foreground" : "border-transparent text-muted-foreground hover:text-foreground",
            )}
            data-tab={id}
          >
            {TAB_LABELS[id]}
            {count === undefined ? null : <span className="rounded-full bg-muted px-1.5 text-xs text-muted-foreground tabular-nums">{count}</span>}
          </button>
        );
      })}
    </div>
  );
}

/** A tab's panel; hidden ones stay in the DOM (their content is cheap), except what the caller chooses not to mount. */
export function TabPanel({ base, tab, active, className, children }: { base: string; tab: SessionTab; active: SessionTab; className?: string; children: ReactNode }) {
  return (
    <div role="tabpanel" id={panelId(base, tab)} aria-labelledby={tabId(base, tab)} tabIndex={0} hidden={tab !== active} className={className} data-tab-panel={tab}>
      {children}
    </div>
  );
}
