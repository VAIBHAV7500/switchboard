import { ArrowDown, CheckCircle2, Circle, CircleSlash, Loader } from "lucide-react";
import { memo, useCallback, useEffect, useMemo, useRef, useState, type ReactNode, type ComponentProps } from "react";
import { descriptorFor } from "../../../src/core/harnesses";
import type { SessionState, SessionStatus, SubagentItem, TurnDetails } from "../../../src/core/types";
import { useSuggestion } from "../../hooks/useSuggestion";
import { revealInScroller, useStickToBottom } from "../../hooks/useStickToBottom";
import { fetchTurnDetails, sendInput, type EventItem } from "../../lib/api";
import { subagentName } from "../../lib/board";
export const canApplyTurnDetails = (stopped: boolean, requestedSession: string, shownSession: string): boolean => !stopped && requestedSession === shownSession;
import { sessionHref } from "../../lib/route";
import { buildTurns, turnReply, withToolErrors } from "../../lib/turns";
import { cn } from "../../lib/utils";
import { cardLine, plainText, relative } from "../../lib/view";
import { Count } from "../ui/count";
import { Button } from "../ui/button";
import { PromptComposer } from "./PromptComposer";
import { TurnsBlock } from "./TurnsBlock";

/** A titled block inside a section; `id` names it for screen readers (aria-labelledby). */
export function Block({ id, title, aside, children }: { id: string; title: string; aside?: ReactNode; children: ReactNode }) {
  return (
    <section aria-labelledby={id} className="flex flex-col gap-2">
      <div className="flex items-baseline justify-between gap-4">
        <h3 id={id} className="text-sm font-semibold">
          {title}
        </h3>
        {aside ? <span className="text-xs text-muted-foreground tabular-nums">{aside}</span> : null}
      </div>
      {children}
    </section>
  );
}

const SUBAGENT_STATUS: Record<SubagentItem["status"], string> = { running: "Running", done: "Done", stopped: "Stopped" };

function subagentTiming(a: SubagentItem, now: number): string {
  if (a.status === "running") return `running ${relative(now - Date.parse(a.startedAt))}`;
  if (!a.endedAt) return SUBAGENT_STATUS[a.status].toLowerCase();
  const took = `took ${relative(Date.parse(a.endedAt) - Date.parse(a.startedAt))}`;
  return a.status === "stopped" ? `stopped · ${took}` : took;
}

function SubagentIcon({ status }: { status: SubagentItem["status"] }) {
  if (status === "done") return <CheckCircle2 aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-active-soft-foreground" />;
  if (status === "stopped") return <CircleSlash aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-muted-foreground" />;
  return <Loader aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-active-soft-foreground motion-safe:animate-spin" />;
}

/** The session's todo list, with how many are done. In Activity, or in the right pane beside it from 1280px. */
export const TasksBlock = memo(function TasksBlock({ tasks }: { tasks: SessionState["tasks"] }) {
  const done = tasks.filter((t) => t.done).length;
  return (
    <Block id="tasks-title" title="Tasks" aside={`${done} of ${tasks.length} done`}>
      <ul role="list" className="flex flex-col gap-1 text-sm">
        {tasks.map((t) => (
          <li key={t.id} className="flex items-start gap-2">
            {t.done ? <CheckCircle2 aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-active-soft-foreground" /> : <Circle aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-muted-foreground" />}
            <span className="sr-only">{t.done ? "Done:" : "To do:"}</span>
            <span className={t.done ? "break-words text-muted-foreground line-through" : "break-words"}>{t.subject}</span>
          </li>
        ))}
      </ul>
    </Block>
  );
});

/** Newest first: the most recently started, and for the same start, the most recently added. */
export const newestSubagentsFirst = (agents: SubagentItem[]): SubagentItem[] => [...agents].reverse().sort((a, b) => b.startedAt.localeCompare(a.startedAt));

/**
 * The Story's Tasks: subagents this session started, newest first, with how many beside the heading. A name wraps
 * rather than truncating, and its type and timing sit under it, so a whole name stays readable in the narrow right
 * pane, where the list (`contained`) stops at a fixed height and scrolls on its own.
 */
export function SubagentsBlock({ agents, now, contained = false }: { agents: SubagentItem[]; now: number; contained?: boolean }) {
  return (
    <section aria-labelledby="subagents-title" className="flex flex-col gap-2" data-subagents-section>
      <h3 id="subagents-title" className="flex items-center gap-2 text-sm font-semibold">
        Subagents
        <Count n={agents.length} />
      </h3>
      <ul role="list" className={cn("flex flex-col gap-3 text-sm", contained && "max-h-80 overflow-y-auto p-0.5")} data-subagent-list>
        {newestSubagentsFirst(agents).map((a) => (
          <li key={a.id} className="flex flex-col gap-1" data-subagent={a.id} data-subagent-status={a.status}>
            <span className="flex min-w-0 items-start gap-2">
              <SubagentIcon status={a.status} />
              <span className="sr-only">{SUBAGENT_STATUS[a.status]}:</span>
              <span className="flex min-w-0 flex-1 flex-col">
                {a.sessionId ? (
                  <a href={sessionHref(a.sessionId)} className="font-medium break-words underline-offset-2 hover:underline focus-visible:outline-2 focus-visible:outline-ring" data-child-session={a.sessionId}>
                    {subagentName(a)}
                  </a>
                ) : (
                  <span className="font-medium break-words">{subagentName(a)}</span>
                )}
                <span className="text-xs text-muted-foreground tabular-nums">{[a.type && a.description ? a.type : undefined, subagentTiming(a, now)].filter(Boolean).join(" · ")}</span>
              </span>
            </span>
            {a.status === "running" && a.activity ? <span className="truncate pl-6 font-mono text-xs text-muted-foreground">{a.activity}</span> : null}
            {a.lastMessage ? <span className="line-clamp-3 pl-6 text-xs text-muted-foreground">{plainText(a.lastMessage)}</span> : null}
          </li>
        ))}
      </ul>
    </section>
  );
}

/** What the session is doing now: for "your turn" the reply is the Last message block, so it isn't repeated here. */
const nowLine = (s: SessionState) => (s.status === "waiting_for_input" ? "Waiting for your next message" : cardLine(s));

/** Whether the Now line leaves out some of the reply. */
export function nowHasMore(status: SessionStatus, now: string, reply: string | undefined): boolean {
  return (status === "working" || status === "background" || status === "error") && !!reply?.trim() && plainText(reply).replace(/\s+/g, " ").trim() !== now.replace(/…$/, "").trim();
}

/** Retry sends as the composer does, so only where the composer shows and isn't held by an approval. */
export const canRetryTurns = (s: Pick<SessionState, "status" | "tmuxPane">): boolean => s.status !== "ended" && !!s.tmuxPane && s.status !== "needs_approval";

interface Props {
  session: SessionState;
  events: EventItem[];
  now: number;
  canLoadMore?: boolean;
  onMoreEvents?(): void;
  /** Tasks and Subagents here; false where the right pane shows them beside Activity (from 1280px). */
  progress?: boolean;
  surface?: "card" | "background";
}

const NO_DETAILS: TurnDetails = { replies: {}, said: {}, errors: {}, agents: {} };
/** While a turn runs, its transcript is re-read at most this often. */
export const DETAILS_REFRESH_MS = 1500;

/** How long to wait before the next fetch: none for the first, else whatever is left of DETAILS_REFRESH_MS since the last. */
export const refetchDelay = (lastFetch: number, now: number) => Math.max(0, lastFetch + DETAILS_REFRESH_MS - now);

/** Follow timeline polls only while the newest turn is running. */
export const detailsPoll = (newestStatus: string | undefined, events: EventItem[]): EventItem[] | undefined => newestStatus === "running" ? events : undefined;

/**
 * The transcript's side of each turn: refetched when a turn finishes or a running turn is polled,
 * at most every DETAILS_REFRESH_MS. A failed fetch keeps what was there.
 */
function useTurnDetails(sessionId: string, finished: number, poll: unknown): TurnDetails {
  const [details, setDetails] = useState(NO_DETAILS);
  const shown = useRef(sessionId);
  const last = useRef(0);
  useEffect(() => {
    shown.current = sessionId;
    last.current = 0;
    setDetails(NO_DETAILS);
  }, [sessionId]);
  useEffect(() => {
    let stopped = false;
    const timer = setTimeout(
      () => {
        last.current = Date.now();
        fetchTurnDetails(sessionId)
          .then((d) => {
            if (canApplyTurnDetails(stopped, sessionId, shown.current)) setDetails(d);
          })
          .catch(() => undefined);
      },
      refetchDelay(last.current, Date.now()),
    );
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [sessionId, finished, poll]);
  return details;
}

/** Keeps turn state scoped to its session. */
export function turnsForSession(sessionId: string, props: ComponentProps<typeof TurnsBlock>) {
  return <TurnsBlock key={sessionId} {...props} />;
}

/** Activity: progress, turns oldest first, and a sticky footer with the current status and composer. */
export function ActivitySection({ session: s, events, now, canLoadMore = false, onMoreEvents, progress = true, surface = "card" }: Props) {
  const suggestion = useSuggestion(s.sessionId, s.status, s.status !== "ended" && !!s.tmuxPane);
  const contentRef = useRef<HTMLDivElement>(null);
  const footerRef = useRef<HTMLDivElement>(null);
  const { pinned, jumpToLatest } = useStickToBottom(contentRef, footerRef, s.sessionId);
  const built = useMemo(() => buildTurns(events, s.status !== "ended"), [events, s.status]);
  // Refetch when a turn finishes, and on each timeline poll while it runs.
  const finished = built.filter((t) => t.status === "done").length;
  const details = useTurnDetails(s.sessionId, finished, detailsPoll(built[0]?.status, events));
  const turns = useMemo(() => withToolErrors(built, details.errors), [built, details.errors]);
  const newest = turns[0];
  const reply = newest ? turnReply(newest, details.replies, s.narration, true) : undefined;
  const line = nowLine(s);
  const canSend = canRetryTurns(s);
  const sessionId = s.sessionId;
  const retry = useCallback(async (text: string) => {
    await sendInput(sessionId, text);
    jumpToLatest();
  }, [sessionId, jumpToLatest]);
  const readReply = () => {
    if (!newest) return;
    const el = contentRef.current?.querySelector<HTMLElement>(`[data-turn="${CSS.escape(newest.id)}"] [data-turn-reply-heading]`);
    if (!el) {
      jumpToLatest();
      return;
    }
    revealInScroller(el);
    el.focus({ preventScroll: true });
  };
  return (
    <div ref={contentRef} className="flex flex-col gap-8" data-activity>
      {progress && s.tasks.length > 0 ? <TasksBlock tasks={s.tasks} /> : null}

      {progress && s.subagents?.length ? <SubagentsBlock agents={s.subagents} now={now} /> : null}

      {turnsForSession(s.sessionId, { turns, details, label: descriptorFor(s).shortLabel, liveMessage: s.narration, canLoadMore, onMore: onMoreEvents, onRetry: canSend ? retry : undefined })}
      <div ref={footerRef} className={cn("sticky bottom-0 z-10 -mx-6 flex flex-col gap-3 border-t px-6 pt-3 pb-4", surface === "card" ? "bg-card" : "bg-background")} data-activity-footer>
        <section aria-labelledby="now-title" className="flex flex-wrap items-baseline gap-2 text-sm">
          <h3 id="now-title" className="shrink-0 font-semibold">{s.status === "ended" ? "How it ended" : "Now"}</h3>
          <p className="min-w-0 flex-1 break-words text-muted-foreground">{line}</p>
          {nowHasMore(s.status, line, reply) ? <Button size="sm" variant="ghost" aria-label={`Read more of ${descriptorFor(s).shortLabel}'s reply`} data-now-more onClick={readReply}>Read more</Button> : null}
          {!pinned ? <Button size="sm" variant="outline" data-jump-latest onClick={jumpToLatest}><ArrowDown aria-hidden="true" />Jump to latest</Button> : null}
        </section>
        {/* Keyed, so attached files and the loaded skills never carry over to another session. */}
        {s.status !== "ended" && s.tmuxPane ? <PromptComposer key={s.sessionId} sessionId={s.sessionId} harness={s.harness} sessionStatus={s.status} suggestion={suggestion} blocked={s.status === "needs_approval"} onSent={jumpToLatest} /> : null}
      </div>
    </div>
  );
}
