import { Check, Copy, GitBranch, Layers, Maximize2, SquareTerminal, Terminal } from "lucide-react";
import { useState, type MouseEvent } from "react";
import type { Group, SessionState } from "../../../src/core/types";
import { GroupSelect } from "../GroupSelect";
import { folderNote, storyTitle } from "../../lib/board";
import { sessionHref, type SessionTab } from "../../lib/route";
import { cn } from "../../lib/utils";
import { formatCost, permissionModeBadge, relative, terminalAvailability, waitingFor } from "../../lib/view";
import { CloseSessionButton } from "../CloseSessionButton";
import { ModeSelect } from "../ModeSelect";
import { CloseButton } from "../Modal";
import { ContextRingIcon } from "../SessionCard";
import { StatusBadge } from "../StatusBadge";
import { Badge } from "../ui/badge";
import { Button, buttonVariants } from "../ui/button";
import { ErrorText } from "../ui/error-text";

export interface ResumeState {
  busy: boolean;
  error?: string;
}

interface Props {
  session: SessionState;
  now: number;
  layout: "modal" | "page";
  tab: SessionTab;
  terminalShown: boolean;
  resume: ResumeState;
  /** A request this view can answer is waiting: its Approve (or Send answer) is the view's one filled action. */
  answering?: boolean;
  onOpenTerminal(): void;
  onCloseTerminal(): void;
  onResume(): void;
  /** Modal only. */
  onClose?(): void;
  onOpenPage?(e: MouseEvent<HTMLAnchorElement>): void;
  /** The Group picker: shown with both. */
  groups?: Group[];
  onNewGroup?(sessionId: string): void;
  onSessionMoved?(session: SessionState): void;
}

function timing(s: SessionState, now: number): string {
  if (s.status === "ended") return `ended ${relative(now - Date.parse(s.endedAt ?? s.statusTs))} ago`;
  return waitingFor(s, now) ?? `updated ${relative(now - Date.parse(s.updatedAt))} ago`;
}

/** The session id, copied to the clipboard on click; the icon confirms for 1.5s. */
function CopySessionId({ id }: { id: string }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(id);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      /* clipboard denied: the id stays visible and selectable */
    }
  };
  return (
    <button
      type="button"
      onClick={copy}
      title="Copy session id"
      aria-label={copied ? "Session id copied" : `Copy session id ${id}`}
      className="inline-flex min-w-0 items-center gap-1.5 rounded-md px-2 py-1 font-mono text-xs text-muted-foreground select-all hover:bg-muted hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
      data-copy-session-id
    >
      <span className="truncate">{id}</span>
      {copied ? <Check aria-hidden="true" className="size-3.5 shrink-0" /> : <Copy aria-hidden="true" className="size-3.5 shrink-0" />}
      <span className="sr-only" aria-live="polite">{copied ? "Copied" : ""}</span>
    </button>
  );
}

/**
 * The one primary action: open (or close) the terminal, or resume an ended session in tmux. While a request this
 * view can answer is waiting, answering it is the primary action, so Open terminal steps back to outlined.
 */
function PrimaryAction({ session: s, terminalShown, resume, answering, onOpenTerminal, onCloseTerminal, onResume }: Pick<Props, "session" | "terminalShown" | "resume" | "answering" | "onOpenTerminal" | "onCloseTerminal" | "onResume">) {
  const availability = terminalAvailability(s);
  if (availability === "open") {
    return terminalShown ? (
      <Button size="sm" variant="outline" onClick={onCloseTerminal} data-close-terminal>
        <SquareTerminal aria-hidden="true" />
        Close terminal
      </Button>
    ) : (
      <Button size="sm" variant={answering ? "outline" : "default"} onClick={onOpenTerminal} data-open-terminal>
        <SquareTerminal aria-hidden="true" />
        Open terminal
      </Button>
    );
  }
  if (availability === "resume") {
    return (
      <Button size="sm" onClick={onResume} disabled={resume.busy} data-resume>
        <SquareTerminal aria-hidden="true" />
        {resume.busy ? "Starting…" : "Resume in tmux"}
      </Button>
    );
  }
  return null;
}

/**
 * Always visible above the sections: status and wait, the session's name under its project, where it runs,
 * and the primary action. A live session has Close session (to Done); the modal also has Open page (a real link) and its own Close.
 */
export function SessionHeader(p: Props) {
  const s = p.session;
  const project = s.project || "session";
  const asked = storyTitle(s);
  const mode = permissionModeBadge(s.permissionMode);
  const where = [s.gitBranch ?? "no branch", folderNote(s)].filter(Boolean).join(" · ");
  const Heading = p.layout === "page" ? "h1" : "h2";
  return (
    <div className={cn("flex shrink-0 flex-col gap-3", p.layout === "modal" ? "border-b px-6 py-4" : "pb-2")} data-session-header>
      {/* Wraps when narrow (at 320px everything stays in view); the modal's Close keeps the top-right corner. */}
      <div className="flex items-start gap-2">
        <div className="flex min-h-10 min-w-0 flex-1 flex-wrap items-center gap-x-3 gap-y-2">
          <StatusBadge status={s.status} />
          <span className="text-sm text-muted-foreground tabular-nums">{timing(s, p.now)}</span>
          <CopySessionId id={s.sessionId} />
          <div className="ml-auto flex flex-wrap items-center justify-end gap-2">
            {s.status === "ended" ? null : <CloseSessionButton variant="labeled" sessionId={s.sessionId} title={asked} />}
            {p.layout === "modal" ? (
              <a href={sessionHref(s.sessionId, p.tab)} onClick={p.onOpenPage} className={buttonVariants({ variant: "outline", size: "sm" })} data-open-page>
                <Maximize2 aria-hidden="true" />
                Open page
              </a>
            ) : null}
          </div>
        </div>
        {p.layout === "modal" && p.onClose ? <CloseButton label="Close session details" onClose={p.onClose} /> : null}
      </div>
      {/* The session's name is the heading, as on its card; the project above it is context, as the board's lane is.
          The page's breadcrumb already names the project, so only the modal shows it here. */}
      <div className="min-w-0">
        {p.layout === "modal" && asked !== project ? (
          <p id="panel-subtitle" className="mb-1 truncate text-sm text-muted-foreground" title={project} data-panel-subtitle>
            {project}
          </p>
        ) : null}
        <Heading
          id={p.layout === "page" ? "session-page-title" : "panel-title"}
          tabIndex={p.layout === "page" ? -1 : undefined}
          className={cn("leading-tight font-semibold text-balance break-words focus-visible:outline-none", p.layout === "page" ? "text-2xl tracking-tight" : "text-xl")}
          data-page-heading={p.layout === "page" ? true : undefined}
        >
          {asked}
        </Heading>
      </div>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-sm text-muted-foreground">
        <span className="inline-flex min-w-0 items-center gap-1.5">
          <GitBranch aria-hidden="true" className="size-4 shrink-0" />
          <span className="truncate">{where}</span>
        </span>
        {s.model ? <span>{s.model}</span> : null}
        {p.groups && p.onNewGroup ? (
          <span className="inline-flex min-w-0 items-center gap-1.5">
            <Layers aria-hidden="true" className="size-4 shrink-0" />
            <GroupSelect session={s} groups={p.groups} title={asked} onNewGroup={p.onNewGroup} onMoved={p.onSessionMoved} />
          </span>
        ) : null}
        {s.status !== "ended" && s.tmuxPane ? (
          <ModeSelect sessionId={s.sessionId} mode={s.permissionMode} title={asked} disabled={s.status === "needs_approval"} />
        ) : mode ? (
          <Badge variant={mode.risky ? "attention-outline" : "neutral"}>{mode.label}</Badge>
        ) : null}
        <span className="inline-flex items-center gap-1.5">
          <Terminal aria-hidden="true" className="size-4 shrink-0" />
          {s.tmuxPane ? `tmux ${s.tmuxPane}` : "not in tmux"}
        </span>
        {s.usage ? (
          <span className="inline-flex items-center gap-1.5 tabular-nums">
            {formatCost(s.usage.costUsd)}
            {s.usage.contextPct !== undefined ? (
              <>
                <ContextRingIcon pct={s.usage.contextPct} />
                {Math.round(s.usage.contextPct)}% context
              </>
            ) : null}
          </span>
        ) : null}
        <span className="ml-auto">
          <PrimaryAction {...p} />
        </span>
      </div>
      {p.resume.error ? (
        <ErrorText role="alert" className="text-sm" data-resume-error>
          {p.resume.error}
        </ErrorText>
      ) : null}
    </div>
  );
}
