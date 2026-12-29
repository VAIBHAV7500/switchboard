import { Bot, CircleSlash, Hourglass, Terminal } from "lucide-react";
import type { ReactNode } from "react";
import { descriptorFor } from "../../src/core/harnesses";
import type { SessionState } from "../../src/core/types";
import { backgroundJobs, epicKey, folderNote, lastSegment, storyTitle, subagentName, subagentSummary, type BackgroundJobsSummary, type SubagentSummary } from "../lib/board";
import { transitionName } from "../lib/motion";
import type { SessionTab } from "../lib/route";
import { cn } from "../lib/utils";
import { accessibleName, cardActivity, cardLine, contextLabel, CONTEXT_HIGH_PCT, formatCost, permissionModeBadge, relative, STATUS_META, taskProgress, waitingFor } from "../lib/view";
import { CloseSessionButton } from "./CloseSessionButton";
import { HarnessMark } from "./HarnessIcon";
import { StatusBadge } from "./StatusBadge";
import { Badge } from "./ui/badge";
import { Button } from "./ui/button";

interface Props {
  session: SessionState;
  now: number;
  onOpen(sessionId: string, tab?: SessionTab): void;
  /** One line (Done): the title and when it ended. Its panel has the rest. */
  compact?: boolean;
  /** In a group's lane, which doesn't name the repository: the card does. */
  showRepo?: boolean;
}

export const CARD_RUNNING_MAX = 3;

/** The Story's Tasks: its subagents, with the running ones named. Spans only: it sits inside the card's button. */
function SubagentLines({ summary }: { summary: SubagentSummary }) {
  const extra = summary.running.length - CARD_RUNNING_MAX;
  return (
    <span className="flex flex-col gap-1 rounded-md bg-muted px-2 py-2 text-xs" data-subagents>
      <span className="flex items-center gap-1 font-medium">
        <Bot aria-hidden="true" className="size-4 shrink-0" />
        {summary.label}
      </span>
      {summary.running.slice(0, CARD_RUNNING_MAX).map((a) => (
        <span key={a.id} className="flex min-w-0 items-center gap-2" data-subagent={a.id}>
          <span aria-hidden="true" className="size-2 shrink-0 rounded-full bg-active" />
          <span className="truncate">{subagentName(a)}</span>
        </span>
      ))}
      {extra > 0 ? <span className="text-muted-foreground">+{extra} more running</span> : null}
    </span>
  );
}

function BackgroundJobLines({ summary, now }: { summary: BackgroundJobsSummary; now: number }) {
  const extra = summary.jobs.length - CARD_RUNNING_MAX;
  return (
    <span className="flex flex-col gap-1 rounded-md bg-muted px-2 py-2 text-xs" data-background-jobs>
      <span className="flex items-center gap-1 font-medium">
        <Hourglass aria-hidden="true" className="size-4 shrink-0" />
        {summary.label}
      </span>
      {summary.jobs.slice(0, CARD_RUNNING_MAX).map((job) => (
        <span key={job.id} className="flex min-w-0 items-center gap-2" data-background-job={job.id} title={job.label}>
          <span aria-hidden="true" className="size-2 shrink-0 rounded-full bg-active" />
          <span className="truncate">{job.label}</span>
          <span className="ms-auto shrink-0 text-muted-foreground tabular-nums">{relative(now - Date.parse(job.startedAt))}</span>
        </span>
      ))}
      {extra > 0 ? <span className="text-muted-foreground">+{extra} more running</span> : null}
    </span>
  );
}

interface CardButtonProps {
  session: SessionState;
  label: string;
  className: string;
  onOpen(sessionId: string): void;
  children: ReactNode;
}

/** The card contract every e2e relies on: one button, its accessible name, data attributes and a unique transition name. */
function CardButton({ session: s, label, className, onOpen, children }: CardButtonProps) {
  return (
    <button
      type="button"
      onClick={() => onOpen(s.sessionId)}
      aria-label={label}
      data-session-id={s.sessionId}
      data-status={s.status}
      style={{ viewTransitionName: transitionName(s.sessionId) }}
      className={cn(
        "group w-full rounded-xl border bg-card text-left text-card-foreground transition-shadow duration-150 ease-out hover:shadow-md focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring",
        className,
      )}
    >
      {children}
    </button>
  );
}

/** The tip's motion: a small element, so 150ms, growing from the ring below it; reduced motion keeps only the fade. */
const TIP_HIDDEN = "invisible scale-[0.97] opacity-0";
const TIP_SHOWN = "group-hover/ctx:visible group-hover/ctx:scale-100 group-hover/ctx:opacity-100 group-focus-visible:visible group-focus-visible:scale-100 group-focus-visible:opacity-100";

/**
 * Context used, as a ring filling clockwise from 12 o'clock (amber from 80%). The number shows in a tip on
 * hover of the ring (a 24px target), and while the card has keyboard focus; screen readers get it in the
 * card's name. The tip's own padding bridges the gap, so the pointer can move onto it; Esc hides it (Board).
 */
const ringValue = (pct: number) => Math.min(100, Math.max(0, Math.round(pct)));

/** The ring alone (decorative: callers say the number in text or in a name). Also used in the session header. */
export function ContextRingIcon({ pct, className }: { pct: number; className?: string }) {
  const value = ringValue(pct);
  return (
    <svg viewBox="0 0 16 16" aria-hidden="true" className={cn("size-3.5 shrink-0 -rotate-90", pct >= CONTEXT_HIGH_PCT ? "text-attention-soft-foreground" : "text-muted-foreground", className)}>
      <circle cx="8" cy="8" r="6" fill="none" strokeWidth="2.5" className="stroke-border" />
      {value > 0 ? <circle cx="8" cy="8" r="6" fill="none" stroke="currentColor" strokeWidth="2.5" pathLength={100} strokeDasharray={`${value} 100`} /> : null}
    </svg>
  );
}

function ContextRing({ pct }: { pct: number }) {
  return (
    <span aria-hidden="true" className="group/ctx relative -m-1 inline-flex size-6 items-center justify-center" data-context-ring={ringValue(pct)}>
      <ContextRingIcon pct={pct} />
      <span
        className={cn(
          "absolute bottom-full left-1/2 origin-bottom -translate-x-1/2 pb-1 transition-[opacity,scale,visibility] duration-150 ease-out motion-reduce:scale-100",
          TIP_HIDDEN,
          TIP_SHOWN,
        )}
        data-context-tip
      >
        <span className="block rounded-md bg-foreground px-1.5 py-0.5 text-xs font-medium whitespace-nowrap text-background tabular-nums">{contextLabel(pct)}</span>
      </span>
    </span>
  );
}

function UsageText({ session: s }: { session: SessionState }) {
  if (!s.usage) return null;
  const pct = s.usage.contextPct;
  return (
    <span className="inline-flex items-center gap-1.5 tabular-nums" data-usage>
      {s.usage.costUsd !== undefined ? formatCost(s.usage.costUsd) : null}
      {pct !== undefined ? <ContextRing pct={pct} /> : null}
    </span>
  );
}

/** Opens the session straight on its Terminal tab. The shared 24px outline button, laid over the card's last row. */
function TerminalButton({ title, pane, onClick }: { title: string; pane: string; onClick(): void }) {
  return (
    <Button variant="outline" size="xs" onClick={onClick} aria-label={`Open terminal: ${title}`} title={`tmux ${pane}`} data-open-terminal className="absolute end-3.25 bottom-3.25">
      <Terminal aria-hidden="true" />
      Terminal
    </Button>
  );
}

/** A Story on the board: one session. Live stages get the full card; Done gets one line. */
export function SessionCard({ session: s, now, onOpen, compact = false, showRepo = false }: Props) {
  const title = storyTitle(s);
  // The visible title leads the accessible name (label in name), unless it is just the folder name already in it.
  const named = title === (s.project || "session") ? accessibleName(s) : `${title}, ${accessibleName(s)}`;
  // The icon sits inside the labelled button, so name the harness in the button label.
  const label = `${named}, ${descriptorFor(s).label}`;
  const repo = showRepo ? lastSegment(epicKey(s)) || undefined : undefined;

  if (compact) {
    return (
      <CardButton session={s} label={label} onOpen={onOpen} className="flex items-center gap-2 px-3 py-2 text-sm">
        <CircleSlash aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
        <span className="min-w-0 flex-1 truncate" data-story-title>
          {title}
        </span>
        {repo ? (
          <span className="max-w-[40%] shrink truncate text-xs text-muted-foreground" data-card-repo>
            {repo}
          </span>
        ) : null}
        <HarnessMark session={s} />
        <span className="shrink-0 text-xs text-muted-foreground tabular-nums">{relative(now - Date.parse(s.endedAt ?? s.updatedAt))} ago</span>
      </CardButton>
    );
  }

  const live = s.status !== "ended";
  const mode = descriptorFor(s).caps.mode ? permissionModeBadge(s.permissionMode) : undefined;
  const tasks = taskProgress(s);
  const activity = cardActivity(s);
  const agents = subagentSummary(s);
  const jobs = backgroundJobs(s);
  const where = [repo, s.gitBranch ?? "no branch", folderNote(s)].filter(Boolean).join(" · ");
  const updated = `${relative(now - Date.parse(s.updatedAt))} ago`;
  const timing = waitingFor(s, now) ?? updated;
  return (
    <div className="relative">
      <CardButton session={s} label={label} onOpen={onOpen} className={cn("flex flex-col gap-2 p-3 shadow-sm", STATUS_META[s.status].needsYou && "border-attention")}>
        {/* A live card's top-right corner stays free for the Close button laid over it. */}
        {/* One line at any width: the timestamp keeps its width, the status label ellipsizes if it must. */}
        <span className={cn("flex min-w-0 items-center gap-2", live && "pr-8")} data-card-header>
          <StatusBadge status={s.status} className="min-w-0" />
          <HarnessMark session={s} />
          <span className="ms-auto shrink-0 whitespace-nowrap text-xs text-muted-foreground tabular-nums" title={`updated ${updated}`}>{timing}</span>
        </span>
        <span className="min-w-0">
          <span className="line-clamp-2 font-medium break-words" data-story-title>
            {title}
          </span>
          {/* Facts about the session on one line: the branch gives way first, cost, context and tasks keep their width. */}
          <span className="flex min-w-0 items-center gap-3 text-xs text-muted-foreground" data-card-facts>
            <span className="min-w-0 truncate" title={where}>{where}</span>
            {s.usage || tasks ? (
              <span className="ms-auto flex shrink-0 items-center gap-3">
                <UsageText session={s} />
                {tasks ? <span>{tasks}</span> : null}
              </span>
            ) : null}
          </span>
        </span>
        <span className="flex min-w-0 flex-col gap-1">
          <span className="line-clamp-2 text-sm break-words" data-card-line>
            {cardLine(s)}
          </span>
          {activity ? (
            <span className="truncate font-mono text-xs text-muted-foreground" data-card-activity>
              {activity}
            </span>
          ) : null}
        </span>
        {jobs ? <BackgroundJobLines summary={jobs} now={now} /> : null}
        {agents ? <SubagentLines summary={agents} /> : null}
        {/* The mode is shown here and changed in the session view. With tmux, the row's end stays free for the Terminal button laid over it (buttons can't nest). */}
        <span className={cn("flex min-h-6 min-w-0 items-center gap-3 text-xs text-muted-foreground", s.tmuxPane && "pe-24")} data-card-mode-row>
          {mode ? (
            <Badge variant={mode.risky ? "attention-outline" : "neutral"} data-card-mode>
              {mode.label}
            </Badge>
          ) : null}
          {s.tmuxPane ? null : <span>no tmux</span>}
        </span>
      </CardButton>
      {s.tmuxPane ? <TerminalButton title={title} pane={s.tmuxPane} onClick={() => onOpen(s.sessionId, "terminal")} /> : null}
      {live ? <CloseSessionButton variant="icon" sessionId={s.sessionId} title={title} className="absolute top-3 right-3" /> : null}
    </div>
  );
}
