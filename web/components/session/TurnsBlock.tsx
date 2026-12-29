import { Ban, Bot, CheckCircle2, ChevronRight, CircleDashed, FileText, Globe, Info, Loader, MessageSquareText, Plug, RotateCcw, SquareTerminal, Wrench, XCircle, type LucideIcon } from "lucide-react";
import { memo, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import type { SaidText, TurnDetails } from "../../../src/core/types";
import { promptParts, promptTitle } from "../../lib/prompt";
import { toolView } from "../../lib/tool-view";
import { callCount, duration, retryText, turnReply, KIND_LABELS, kindCounts, turnTimeline, type Entry, type Step, type StepKind, type Turn } from "../../lib/turns";
import { cn } from "../../lib/utils";
import { Button } from "../ui/button";
import { CopyButton } from "../ui/copy-button";
import { ErrorText } from "../ui/error-text";
import { Markdown } from "../ui/markdown";
import { ToggleChip } from "../ui/toggle-chip";
import { DiffView } from "./DiffView";
import { Excerpt, ToolInput, ToolOutput } from "./ToolView";

const KIND_ICONS: Record<StepKind, LucideIcon> = { shell: SquareTerminal, mcp: Plug, files: FileText, web: Globe, agents: Bot, other: Wrench };

const clock = (iso: string) => new Date(iso).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });

/** Status always has an icon and words; color only repeats it. */
function TurnStatusLine({ turn }: { turn: Turn }) {
  if (turn.status === "running") {
    return (
      <span className="flex items-center gap-1 text-active-soft-foreground">
        <Loader aria-hidden="true" className="size-3.5 motion-safe:animate-spin" />
        Working
      </span>
    );
  }
  if (turn.status === "interrupted") {
    return (
      <span className="flex items-center gap-1 text-muted-foreground">
        <CircleDashed aria-hidden="true" className="size-3.5" />
        Didn’t finish
      </span>
    );
  }
  const took = duration(turn.startedAt, turn.endedAt);
  return (
    <span className="flex items-center gap-1 text-muted-foreground">
      <CheckCircle2 aria-hidden="true" className="size-3.5 text-active-soft-foreground" />
      {took ? `Done in ${took}` : "Done"}
    </span>
  );
}

function KindChips({ steps }: { steps: Step[] }) {
  const failed = steps.filter((s) => s.status === "failed").length;
  const blocked = steps.filter((s) => s.status === "blocked").length;
  return (
    <>
      {kindCounts(steps).map(([kind, n]) => {
        const Icon = KIND_ICONS[kind];
        return (
          <span key={kind} className="flex items-center gap-1 rounded-md bg-muted px-1.5 py-0.5 tabular-nums" data-kind-count={kind}>
            <Icon aria-hidden="true" className="size-3.5" />
            {n} {KIND_LABELS[kind]}
          </span>
        );
      })}
      {failed ? (
        <span className="flex items-center gap-1 rounded-md bg-attention-soft px-1.5 py-0.5 text-attention-soft-foreground tabular-nums" data-failed-count>
          <XCircle aria-hidden="true" className="size-3.5" />
          {failed} failed
        </span>
      ) : null}
      {blocked ? (
        <span className="flex items-center gap-1 rounded-md bg-muted px-1.5 py-0.5 tabular-nums" data-blocked-count>
          <Ban aria-hidden="true" className="size-3.5" />
          {blocked} blocked
        </span>
      ) : null}
    </>
  );
}

function StepIcon({ step }: { step: Step }) {
  if (step.status === "running") return <Loader aria-hidden="true" className="size-4 shrink-0 text-active-soft-foreground motion-safe:animate-spin" />;
  if (step.status === "failed") return <XCircle aria-hidden="true" className="size-4 shrink-0 text-attention-soft-foreground" />;
  if (step.status === "blocked") return <Ban aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />;
  const Icon = KIND_ICONS[step.kind];
  return <Icon aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />;
}

const STEP_STATUS: Record<Step["status"], string> = { running: "Running", ok: "Done", failed: "Failed", blocked: "Blocked", unfinished: "No result", note: "" };

const ROW =
  "grid cursor-pointer list-none grid-cols-[auto_auto_minmax(0,1fr)_auto] items-center gap-2 rounded-md px-3 py-2 text-sm hover:bg-muted focus-visible:outline-2 focus-visible:outline-ring [&::-webkit-details-marker]:hidden";
/** Turns only when its own details is open, not an outer one (an Agent call's steps sit inside it). */
const CHEVRON = "size-3.5 motion-safe:transition-transform [details[open]>summary_&]:rotate-90";
const stepsLabel = (n: number) => `${n} ${n === 1 ? "step" : "steps"}`;

/** One call. `agent`: the rows of the subagent this Agent call started; `via`: the subagent that made it, in a flat list. */
const StepRow = memo(function StepRow({ step, agent, via, label }: { step: Step; agent?: Entry[]; via?: string; label: string }) {
  const view = useMemo(() => toolView(step), [step]);
  if (step.status === "note") {
    return (
      <li className="flex items-center gap-2 px-3 py-2 text-xs text-muted-foreground" data-step-note>
        <Info aria-hidden="true" className="size-4 shrink-0" />
        <span className="min-w-0 break-words">{step.summary}</span>
      </li>
    );
  }
  const took = duration(step.startedAt, step.endedAt);
  const calls = agent ? callCount(agent) : 0;
  const blocked = step.status === "blocked";
  // A blocked call never ran: why it was stopped matters more than what it was given, so it comes first.
  const why = step.error ? <Excerpt label={blocked ? "Why it was blocked" : "Error"} what={blocked ? "reason" : "error"} text={step.error} tone={blocked ? undefined : "error"} /> : null;
  return (
    <li data-step={step.kind} data-step-status={step.status}>
      <details>
        <summary className={ROW}>
          <StepIcon step={step} />
          <span className="font-mono text-xs font-medium">
            {step.name}
            {via ? <span className="ml-1.5 font-normal text-muted-foreground">in {via}</span> : null}
          </span>
          <span className="truncate font-mono text-xs text-muted-foreground" title={step.summary || undefined}>
            {step.summary}
          </span>
          <span className="flex items-center gap-1 text-xs text-muted-foreground tabular-nums">
            {agent ? <span data-agent-calls>{stepsLabel(calls)} ·</span> : null}
            <span className={cn(step.status === "failed" && "font-medium text-attention-soft-foreground")}>{STEP_STATUS[step.status]}</span>
            {took ? <span>· {took}</span> : null}
            <ChevronRight aria-hidden="true" className={CHEVRON} />
          </span>
        </summary>
        <div className="flex flex-col gap-3 px-3 pt-1 pb-3 pl-9">
          {blocked ? why : null}
          {/* A file edit's diff says what its input and output would, readably; until it ran, it is only what was asked for. */}
          {step.diff ? <DiffView label={step.status === "ok" ? "Changes" : "Proposed change"} diff={step.diff} /> : null}
          {/* Any other call shows in its tool's form (tool-view.ts); with no input recorded to read, the stored text. */}
          {view.input ? <ToolInput view={view.input} /> : !step.diff && step.input ? <Excerpt label={step.kind === "shell" ? "Command" : "Input"} text={step.input} /> : null}
          {blocked ? null : why}
          {agent ? (
            <div className="flex flex-col gap-1" data-subagent-steps>
              <span className="text-xs font-medium text-muted-foreground">Subagent steps ({calls})</span>
              <EntryList entries={agent} label={label} />
            </div>
          ) : null}
          {view.output ? <ToolOutput view={view.output} /> : null}
          {!step.diff && !view.output && !step.error && step.status === "ok" ? <p className="text-xs text-muted-foreground">No output recorded for this step.</p> : null}
        </div>
      </details>
    </li>
  );
});

/** A subagent whose Agent call isn't loaded: its calls stay together, closed, so they don't read as Claude's own. */
function AgentGroupRow({ name, entries, label }: { name: string; entries: Entry[]; label: string }) {
  return (
    <li data-subagent-group>
      <details>
        <summary className={ROW}>
          <Bot aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
          <span className="font-mono text-xs font-medium">Subagent</span>
          <span className="truncate font-mono text-xs text-muted-foreground">{name}</span>
          <span className="flex items-center gap-1 text-xs text-muted-foreground tabular-nums">
            {stepsLabel(callCount(entries))}
            <ChevronRight aria-hidden="true" className={CHEVRON} />
          </span>
        </summary>
        <div className="px-3 pt-1 pb-3 pl-9">
          <EntryList entries={entries} label={label} />
        </div>
      </details>
    </li>
  );
}

/** Text Claude wrote between calls: prose (calls are monospace), cut to about three lines with Read more. */
function SaidRow({ text, label }: { text: string; label: string }) {
  const [expanded, setExpanded] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const overflowing = useOverflowing(ref, [text], !expanded);
  const id = useId();
  return (
    <li className="grid grid-cols-[auto_minmax(0,1fr)] gap-2 px-3 py-2" data-said>
      <MessageSquareText aria-hidden="true" className="mt-0.5 size-4 text-muted-foreground" />
      <div className="flex min-w-0 flex-col gap-1">
        <span className="sr-only">{label} wrote:</span>
        <div ref={ref} id={id} className={cn(!expanded && "max-h-16 overflow-hidden", !expanded && overflowing && "[mask-image:linear-gradient(to_bottom,black_60%,transparent)]")}>
          <Markdown text={text} />
        </div>
        {expanded || overflowing ? (
          <Button size="sm" variant="ghost" className="-ml-2 self-start" aria-expanded={expanded} aria-controls={id} onClick={() => setExpanded((v) => !v)} data-said-toggle>
            {expanded ? "Show less" : "Read more"}
          </Button>
        ) : null}
      </div>
    </li>
  );
}

/** A turn's (or a subagent's) rows in order: Claude's text, calls, subagents. */
function EntryList({ entries, label }: { entries: Entry[]; label: string }) {
  return (
    <ol className="-mx-3 flex flex-col" data-steps>
      {entries.map((e) => {
        if (e.type === "said") return <SaidRow key={e.key} text={e.text} label={label} />;
        if (e.type === "agent") return <AgentGroupRow key={e.key} name={e.name} entries={e.entries} label={label} />;
        return <StepRow key={e.step.key} step={e.step} agent={e.agent} label={label} />;
      })}
    </ol>
  );
}

/**
 * True when the element's content is taller than its box (i.e. it is being cut off). Measured only while `cut`: an
 * expanded box keeps the answer it had, so its Show less button isn't unmounted (and focus lost) on collapse.
 */
function useOverflowing(ref: RefObject<HTMLElement | null>, deps: unknown[], cut: boolean): boolean {
  const [overflowing, setOverflowing] = useState(false);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || !cut) return;
    const check = () => setOverflowing(el.scrollHeight > el.clientHeight + 1);
    check();
    const ro = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(check);
    ro?.observe(el);
    return () => ro?.disconnect();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [...deps, cut]);
  return overflowing;
}

/** The reply's Read more / Show less button: only while the turn is collapsed and the reply is (or was) cut off. */
export function replyToggleLabel(open: boolean, expanded: boolean, overflowing: boolean): "Read more" | "Show less" | undefined {
  if (open) return undefined;
  if (expanded) return "Show less";
  return overflowing ? "Read more" : undefined;
}

/** Sends a turn's prompt again. */
export type RetryHandler = (text: string) => Promise<void>;

type RetryState = { kind: "idle" | "sending" | "sent" } | { kind: "error"; message: string };

/** What a screen reader hears as Retry goes (and, when it fails, what everyone sees). */
export function retryMessage(state: RetryState): string {
  if (state.kind === "sending") return "Sending the prompt again…";
  if (state.kind === "sent") return "Sent the prompt again.";
  if (state.kind === "error") return `Not sent (${state.message}). Try again.`;
  return "";
}

/** A 24px icon button beside Copy that sends the turn's prompt again; it can't send twice while one is on its way. */
function RetryButton({ text, onRetry }: { text: string; onRetry: RetryHandler }) {
  const [state, setState] = useState<RetryState>({ kind: "idle" });
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  const sending = state.kind === "sending";
  const settle = (next: RetryState, ms: number) => {
    setState(next);
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setState({ kind: "idle" }), ms);
  };
  const retry = async () => {
    if (sending) return;
    clearTimeout(timer.current);
    setState({ kind: "sending" });
    try {
      await onRetry(text);
      settle({ kind: "sent" }, 2000);
    } catch (err) {
      settle({ kind: "error", message: err instanceof Error ? err.message : String(err) }, 6000);
    }
  };
  return (
    <>
      <span role="status" className={state.kind === "error" ? "min-w-0" : "sr-only"}>
        {state.kind === "error" ? <ErrorText>{retryMessage(state)}</ErrorText> : retryMessage(state)}
      </span>
      <Button
        variant="ghost"
        size="icon-xs"
        className="aria-disabled:cursor-default aria-disabled:opacity-50 aria-disabled:hover:bg-transparent"
        aria-label="Send this prompt again"
        title="Send this prompt again"
        aria-disabled={sending || undefined}
        onClick={() => void retry()}
        data-retry-turn
      >
        {sending ? <Loader aria-hidden="true" className="motion-safe:animate-spin" /> : <RotateCcw aria-hidden="true" />}
      </Button>
    </>
  );
}

/** Claude's reply: always visible under the turn, cut to about four lines (with Read more) while the turn is collapsed. */
function TurnReply({ turn, reply, open, onRetry, label }: { turn: Turn; reply: string; open: boolean; onRetry?: RetryHandler; label: string }) {
  const [expanded, setExpanded] = useState(false);
  const clamped = !open && !expanded;
  const ref = useRef<HTMLDivElement>(null);
  const overflowing = useOverflowing(ref, [reply], clamped);
  const id = useId();
  const toggle = replyToggleLabel(open, expanded, overflowing);
  const again = onRetry ? retryText(turn) : undefined;
  return (
    <section className={cn("flex flex-col gap-1 px-4 pb-4", open && "border-t pt-4")} data-turn-reply-section>
      {/* As a code block's strip: the label on the left, its actions on the right, so they show even while the reply is cut. */}
      <div className="flex min-h-6 items-center gap-1" data-turn-reply-actions>
        <h4 tabIndex={-1} data-turn-reply-heading className="me-auto scroll-mt-4 rounded-sm text-xs font-medium text-muted-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring">{turn.origin === "command" ? "Output" : turn.status === "running" ? `${label}, so far` : `${label} replied`}</h4>
        <CopyButton text={reply} what={turn.origin === "command" ? "output" : "reply"} />
        {again && onRetry ? <RetryButton text={again} onRetry={onRetry} /> : null}
      </div>
      <div ref={ref} id={id} data-turn-reply className={cn(clamped && "max-h-24 overflow-hidden [mask-image:linear-gradient(to_bottom,black_60%,transparent)]")}>
        <Markdown text={reply} />
      </div>
      {toggle ? (
        <Button size="sm" variant="ghost" className="-ml-2 self-start" aria-expanded={expanded} aria-controls={id} onClick={() => setExpanded((v) => !v)} data-reply-toggle>
          {toggle}
        </Button>
      ) : null}
    </section>
  );
}

interface StepsProps {
  label?: string;
  steps: Step[];
  /** A kind filter is on: only the matching calls, flat, each naming the subagent that made it. */
  filtered: boolean;
  said?: SaidText[];
  agents: Record<string, string>;
  reply?: string;
}

/** Unfiltered, the turn as it happened: Claude's text between the calls, and each subagent's calls inside its Agent call. */
export function TurnSteps({ steps, filtered, said, agents, reply, label = "Claude" }: StepsProps) {
  if (filtered) {
    return (
      <ol className="-mx-3 flex flex-col" data-steps>
        {steps.map((s) => (
          <StepRow key={s.key} step={s} label={label} via={s.agentId ? (s.agentType ?? "subagent") : undefined} />
        ))}
      </ol>
    );
  }
  const entries = turnTimeline(steps, said, agents, reply);
  return entries.length ? <EntryList entries={entries} label={label} /> : <p className="text-sm text-muted-foreground">No tools used.</p>;
}

const TurnSlab = memo(function TurnSlab({ turn, reply, defaultOpen, onRetry, label, ...rest }: { turn: Turn; reply?: string; defaultOpen?: boolean; onRetry?: RetryHandler; label: string } & Omit<StepsProps, "reply">) {
  const [initialOpen] = useState(!!defaultOpen);
  const [open, setOpen] = useState(initialOpen);
  const { steps } = rest;
  const title = turn.origin === "report" ? (turn.reportFrom ? `Report from ${turn.reportFrom}` : "Subagent report") : turn.prompt ? promptTitle(turn.prompt) : "Prompt not loaded";
  return (
    <li data-turn={turn.id} data-turn-status={turn.status} className="rounded-lg border bg-card">
      <details className="group" open={initialOpen} onToggle={(e) => setOpen(e.currentTarget.open)}>
        <summary className="grid cursor-pointer list-none grid-cols-[auto_minmax(0,1fr)_auto] items-start gap-x-3 gap-y-2 rounded-lg p-4 hover:bg-muted/50 focus-visible:outline-2 focus-visible:outline-ring [&::-webkit-details-marker]:hidden">
          <ChevronRight aria-hidden="true" className="mt-0.5 size-4 text-muted-foreground motion-safe:transition-transform group-open:rotate-90" />
          <span className="line-clamp-2 text-sm font-medium break-words" title={title}>
            {title}
          </span>
          <time dateTime={turn.startedAt} className="font-mono text-xs text-muted-foreground tabular-nums">
            {clock(turn.startedAt)}
          </time>
          <span className="col-start-2 col-end-4 flex flex-wrap items-center gap-2 text-xs">
            <TurnStatusLine turn={turn} />
            <KindChips steps={turn.steps} />
          </span>
        </summary>
        <div className="flex flex-col gap-4 border-t p-4">
          {turn.prompt ? (
            <section className="flex flex-col gap-1">
              <h4 className="text-xs font-medium text-muted-foreground">{turn.origin === "report" ? "Subagent reported" : "You asked"}</h4>
              {turn.origin === "report" ? (
                <details data-report>
                  <summary className="cursor-pointer text-sm text-muted-foreground">Report · {turn.prompt.split("\n").length} lines</summary>
                  <div className="max-h-96 overflow-y-auto"><Markdown text={turn.prompt} /></div>
                </details>
              ) : promptParts(turn.prompt).map((part, index) => part.type === "text" ? (
                <Markdown key={index} text={part.text} />
              ) : (
                <details key={index} data-pasted>
                  <summary className="cursor-pointer text-sm text-muted-foreground">Pasted text · {part.lines} lines</summary>
                  <pre className="max-h-80 overflow-y-auto rounded-md bg-muted p-3 font-mono text-xs whitespace-pre-wrap break-words">{part.text}</pre>
                </details>
              ))}
            </section>
          ) : null}
          <section className="flex flex-col gap-1">
            <h4 className="text-xs font-medium text-muted-foreground">{steps.length === turn.steps.length ? `Steps (${steps.length})` : `Steps (${steps.length} of ${turn.steps.length})`}</h4>
            <TurnSteps {...rest} reply={reply} label={label} />
          </section>
        </div>
      </details>
      {reply ? <TurnReply turn={turn} reply={reply} open={open} onRetry={onRetry} label={label} /> : null}
    </li>
  );
});

type Filter = StepKind | "all";

interface Props {
  turns: Turn[];
  label?: string;
  /** From the transcript: replies, Claude's text between calls, and the Agent call behind each subagent. */
  details: Pick<TurnDetails, "replies" | "said" | "agents">;
  /** Claude's latest sentence, for a turn still running whose reply isn't in the transcript yet. */
  liveMessage?: string;
  canLoadMore: boolean;
  onMore?(): void;
  /** Sends a turn's prompt again; left out where the session can't take a message (ended, or waiting on an approval). */
  onRetry?: RetryHandler;
}

/** One slab per prompt, oldest first as Claude Code shows them; the newest starts open. */
export const TurnsBlock = memo(function TurnsBlock({ turns, details, liveMessage, canLoadMore, onMore, onRetry, label = "Claude" }: Props) {
  const [filter, setFilter] = useState<Filter>("all");
  const kinds = kindCounts(turns.flatMap((t) => t.steps)).map(([k]) => k);
  const match = (s: Step) => filter === "all" || s.kind === filter;
  const shown = filter === "all" ? turns : turns.filter((t) => t.steps.some(match));
  return (
    <section aria-labelledby="turns-title" className="flex flex-col gap-3" data-turns>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 id="turns-title" className="text-sm font-semibold">
          Turns
        </h3>
        {kinds.length > 1 ? (
          // The board's toggle chips: pressed fills and shows a check (a pale fill alone was ~1.1:1). Pressing the shown kind again shows all.
          <div role="group" aria-label="Show steps of one kind" className="flex flex-wrap gap-2">
            {(["all", ...kinds] as Filter[]).map((k) => (
              <ToggleChip key={k} pressed={filter === k} onPressedChange={(on) => setFilter(on ? k : "all")} data-kind-filter={k}>
                {k === "all" ? "All" : KIND_LABELS[k]}
              </ToggleChip>
            ))}
          </div>
        ) : null}
      </div>
      {canLoadMore && onMore ? (
        <Button size="sm" variant="ghost" className="self-start" onClick={onMore} data-more-events>
          Show older
        </Button>
      ) : null}
      {turns.length === 0 ? (
        <p className="text-sm text-muted-foreground">No turns loaded yet.</p>
      ) : shown.length === 0 ? (
        <p className="text-sm text-muted-foreground">No {KIND_LABELS[filter as StepKind]} steps in the loaded turns.</p>
      ) : (
        <ol className="flex flex-col gap-2">
          {[...shown].reverse().map((t) => (
            <TurnSlab
              key={t.id}
              turn={t}
              label={label}
              defaultOpen={t === turns[0]}
              steps={t.steps.filter(match)}
              filtered={filter !== "all"}
              said={details.said[t.id]}
              agents={details.agents}
              reply={turnReply(t, details.replies, liveMessage, t === turns[0])}
              onRetry={onRetry}
            />
          ))}
        </ol>
      )}
    </section>
  );
});
