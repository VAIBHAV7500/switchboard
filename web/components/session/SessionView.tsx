import { useEffect, useId, useState, type MouseEvent, type ReactNode } from "react";
import type { Approval, DetectedArtifact, Group, SessionState } from "../../../src/core/types";
import { fetchDetectedArtifacts, type EventItem } from "../../lib/api";
import type { SessionTab } from "../../lib/route";
import { isWide, layoutFor, shownTab, tabsFor } from "../../lib/session-tabs";
import { cn } from "../../lib/utils";
import { terminalAvailability } from "../../lib/view";
import { ApprovalSection, answerableHere } from "../ApprovalSection";
import { ActivitySection, SubagentsBlock, TasksBlock } from "./ActivitySection";
import { DetailsSection } from "./DetailsSection";
import { SessionArtifacts } from "./SessionArtifacts";
import { descriptorFor } from "../../../src/core/harnesses";
import { SessionHeader, type ResumeState } from "./SessionHeader";
import { TabList, TabPanel, tabId } from "./Tabs";
import { TerminalTab } from "./TerminalTab";
import { UsageSection } from "./UsageSection";

export type { ResumeState };

export interface SessionViewProps {
  session: SessionState;
  events: EventItem[];
  now: number;
  tab: SessionTab;
  onTab(tab: SessionTab): void;
  resume: ResumeState;
  onResume(): void;
  /** The session's permission request waiting for an answer from the dashboard, if any. */
  approval?: Approval;
  webApprovals?: boolean;
  canLoadMoreEvents?: boolean;
  onMoreEvents?(): void;
  /** Modal only. */
  onClose?(): void;
  onOpenPage?(e: MouseEvent<HTMLAnchorElement>): void;
  /** Session groups, for the header's Group picker (none without them and onNewGroup). */
  groups?: Group[];
  /** The picker's "New group…": opens the group dialog with this session ticked. */
  onNewGroup?(sessionId: string): void;
  /** The picker moved the session: the server's answer, applied at once. */
  onSessionMoved?(session: SessionState): void;
}

interface Props extends SessionViewProps {
  layout: "modal" | "page";
  /** From 1280px (modal or page): room for the right pane beside Activity and Terminal. */
  wide?: boolean;
}

/** Links and documents detected in the transcript; refetched when the loaded events change. */
function useDetectedArtifacts(sessionId: string, latest: string | undefined): DetectedArtifact[] {
  const [detected, setDetected] = useState<DetectedArtifact[]>([]);
  useEffect(() => setDetected([]), [sessionId]);
  useEffect(() => {
    let stopped = false;
    fetchDetectedArtifacts(sessionId)
      .then((d) => !stopped && setDetected(d))
      .catch(() => undefined);
    return () => {
      stopped = true;
    };
  }, [sessionId, latest]);
  return detected;
}

/**
 * One session: header and approval always visible, then its sections. Below 1280px all five are tabs. From 1280px,
 * in the modal and on the page alike, Activity, Terminal, Artifacts and Details are tabs and a right pane beside them
 * holds, in order of need, Artifacts (what the session made; its heading opens the tab), its progress (Tasks,
 * Subagents) and Usage.
 */
export function SessionView(p: Props) {
  const s = p.session;
  const base = useId();
  const [opened, setOpened] = useState<{ sessionId: string; value: string } | null>(null);
  const openDocument = opened?.sessionId === s.sessionId ? opened.value : undefined;
  const readDocument = (value: string) => {
    setOpened({ sessionId: s.sessionId, value });
    p.onTab("artifacts");
  };
  const sessionLayout = layoutFor(p.layout, !!p.wide);
  const wide = isWide(sessionLayout);
  const active = shownTab(p.tab, sessionLayout);
  const detected = useDetectedArtifacts(s.sessionId, `${p.events.length}:${p.events[0]?.ts}:${p.events.at(-1)?.ts}`);
  const tabs = tabsFor(sessionLayout).map((id) => ({ id, count: id === "artifacts" ? detected.length : undefined }));
  const scroll = p.layout === "modal" ? "min-h-0 flex-1 overflow-y-auto overscroll-contain p-6" : "p-6 lg:min-h-0 lg:flex-1 lg:overflow-y-auto lg:overscroll-contain";
  const sections: Record<SessionTab, ReactNode> = {
    activity: <ActivitySection session={s} events={p.events} now={p.now} canLoadMore={p.canLoadMoreEvents} onMoreEvents={p.onMoreEvents} progress={!wide} surface={p.layout === "modal" ? "background" : "card"} />,
    terminal: <TerminalTab session={s} shown={active === "terminal"} />,
    usage: <UsageSection session={s} now={p.now} />,
    artifacts: <SessionArtifacts key={s.sessionId} label={descriptorFor(s).shortLabel} detected={detected} now={p.now} sessionId={s.sessionId} openDocument={openDocument} onReadDocument={readDocument} onCloseDocument={() => setOpened(null)} />,
    details: <DetailsSection session={s} now={p.now} />,
  };
  // Activity's sticky footer ends the panel; Chrome sticks inside the scroller's padding, leaving content visible beneath it.
  const panels = tabs.map(({ id }) => (
    <TabPanel key={id} base={base} tab={id} active={active} className={id === "terminal" ? "flex min-h-[24rem] flex-1 flex-col p-4 lg:min-h-0" : cn(scroll, id === "activity" && "pb-0")}>
      {sections[id]}
    </TabPanel>
  ));
  const tabList = <TabList base={base} tabs={tabs} active={active} label={`${s.project || "Session"} sections`} onSelect={p.onTab} />;
  // The right pane, in order of need: what the session made, how far it has got, what it cost. Details is a tab.
  // Artifacts and Subagents stop at a fixed height there and scroll on their own, so the rest stays in reach.
  const progress =
    s.tasks.length > 0 || s.subagents?.length ? (
      <div className="flex flex-col gap-6">
        {s.tasks.length > 0 ? <TasksBlock tasks={s.tasks} /> : null}
        {s.subagents?.length ? <SubagentsBlock agents={s.subagents} now={p.now} contained /> : null}
      </div>
    ) : null;
  // The pane's Artifacts steps aside (still mounted) while its tab is open, rather than listing the same links twice;
  // so its heading hands focus to the tab instead of letting it drop to the page.
  const openArtifacts = () => {
    p.onTab("artifacts");
    document.getElementById(tabId(base, "artifacts"))?.focus();
  };
  const pane: { id: string; node: ReactNode; hidden?: boolean }[] = [
    { id: "artifacts", node: <SessionArtifacts key={s.sessionId} label={descriptorFor(s).shortLabel} detected={detected} now={p.now} contained onOpenTab={openArtifacts} onReadDocument={readDocument} />, hidden: active === "artifacts" },
    ...(progress ? [{ id: "progress", node: progress }] : []),
    { id: "usage", node: sections.usage },
  ];
  // The Terminal tab is only the terminal: the pane steps aside (kept mounted, so its scroll and state survive) and
  // the terminal takes the full width, refitting through its ResizeObserver.
  const paneShown = active !== "terminal";
  const columns = paneShown ? "grid-cols-[minmax(0,1fr)_22rem]" : "grid-cols-1";

  return (
    <div className="flex min-h-0 flex-1 flex-col" data-session-view={p.layout}>
      <SessionHeader
        session={s}
        now={p.now}
        layout={p.layout}
        tab={active}
        terminalShown={active === "terminal" && terminalAvailability(s) === "open"}
        resume={p.resume}
        answering={answerableHere(p.approval)}
        onOpenTerminal={() => p.onTab("terminal")}
        onCloseTerminal={() => p.onTab("activity")}
        onResume={p.onResume}
        onClose={p.onClose}
        onOpenPage={p.onOpenPage}
        groups={p.groups}
        onNewGroup={p.onNewGroup}
        onSessionMoved={p.onSessionMoved}
      />
      {/* Whatever the open section, a waiting request stays in view; empty (and hidden) when nothing waits. */}
      <div className={cn("shrink-0 overflow-y-auto empty:hidden", p.layout === "modal" ? "max-h-[40%] border-b px-6 py-4" : "mb-4 max-h-[40vh]")} data-approval-strip>
        <ApprovalSection key={s.sessionId} session={s} approval={p.approval} webApprovals={p.webApprovals} canOpenTerminal={terminalAvailability(s) === "open"} />
      </div>
      {sessionLayout === "page-wide" ? (
        <div className={cn("grid min-h-0 flex-1 gap-6", columns)}>
          <div className="flex min-h-0 flex-col overflow-hidden rounded-2xl border bg-card">
            {tabList}
            {panels}
          </div>
          {/* On the page each pane section is a card, like the main panel beside it. */}
          <aside aria-label="Session summary" hidden={!paneShown} className="flex min-h-0 flex-col gap-4 overflow-y-auto overscroll-contain" data-session-pane>
            {pane.map(({ id, node, hidden }) => (
              <div key={id} hidden={hidden} className="rounded-2xl border bg-card p-5" data-pane={id}>
                {node}
              </div>
            ))}
          </aside>
        </div>
      ) : sessionLayout === "modal-wide" ? (
        <div className={cn("grid min-h-0 flex-1", columns)}>
          <div className="flex min-h-0 min-w-0 flex-col">
            {tabList}
            {panels}
          </div>
          {/* In the modal the pane is a column of its own, set off by a rule, its sections grouped by space; it scrolls on its own. */}
          <aside aria-label="Session summary" hidden={!paneShown} className="flex min-h-0 flex-col gap-8 overflow-y-auto overscroll-contain border-s p-6" data-session-pane>
            {pane.map(({ id, node, hidden }) => (
              <div key={id} hidden={hidden} data-pane={id}>
                {node}
              </div>
            ))}
          </aside>
        </div>
      ) : p.layout === "page" ? (
        <div className="flex flex-col overflow-clip rounded-2xl border bg-card lg:min-h-0 lg:flex-1">
          {/* clip, not hidden: hidden makes a scroll container, so Activity's sticky footer wouldn't stick to the window here */}
          {tabList}
          {panels}
        </div>
      ) : (
        <>
          {tabList}
          {panels}
        </>
      )}
    </div>
  );
}
