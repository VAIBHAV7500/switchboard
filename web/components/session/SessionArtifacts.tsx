import { BookOpen, ChevronRight, Copy, ExternalLink, X } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import { documentFormat } from "../../../src/core/documents";
import type { DetectedArtifact, DetectedKind, DetectedOrigin } from "../../../src/core/types";
import { homeRelative, relative } from "../../lib/view";
import { cn } from "../../lib/utils";
import { Button } from "../ui/button";
import { Count } from "../ui/count";
import { ToggleChip } from "../ui/toggle-chip";
import { BrandIcon } from "./BrandIcon";
import { DocumentReader } from "./DocumentReader";

export const KIND_LABEL: Record<DetectedKind, string> = {
  pr: "PR",
  issue: "Issue",
  slack: "Slack",
  jira: "Jira",
  confluence: "Confluence",
  doc: "Doc",
  link: "Link",
  plan: "Plan",
  file: "File",
};
export const SOURCE_ORDER: DetectedOrigin[] = ["prompt", "reply", "tool", "write"];
export const SOURCE_LABEL: Record<DetectedOrigin, string> = {
  prompt: "Your prompts",
  reply: "Claude's replies",
  tool: "Tool output",
  write: "Files Claude wrote",
};

export const sourceOptions = (list: DetectedArtifact[]) =>
  SOURCE_ORDER.map((origin) => ({
    origin,
    count: list.filter((a) => a.origin === origin).length,
  })).filter(({ count }) => count > 0);

export const bySource = (list: DetectedArtifact[], selected: DetectedOrigin[]) =>
  selected.length === 0 ? list : list.filter((a) => selected.includes(a.origin));

interface SourceFilterProps {
  label?: string;
  options: { origin: DetectedOrigin; count: number }[];
  selected: DetectedOrigin[];
  shown: number;
  total: number;
  onChange(next: DetectedOrigin[]): void;
}

export function ArtifactSourceFilter({
  options, selected, shown, total, onChange, label = "Claude",
}: SourceFilterProps) {
  const group = useRef<HTMLDivElement>(null);
  const clear = () => {
    onChange([]);
    group.current?.querySelector("button")?.focus();
  };
  return (
    <div className="mb-1 flex flex-wrap items-center gap-x-4 gap-y-2" data-artifact-filter>
      <div ref={group} role="group" aria-label="Source" className="flex flex-wrap items-center gap-2">
        {options.map(({ origin, count }) => (
          <ToggleChip
            key={origin}
            pressed={selected.includes(origin)}
            onPressedChange={(pressed) => onChange(
              SOURCE_ORDER.filter((item) =>
                item === origin ? pressed : selected.includes(item),
              ),
            )}
            data-artifact-source={origin}
          >
            {SOURCE_LABEL[origin].replace("Claude", label)}
            <span className="tabular-nums opacity-70">{count}</span>
          </ToggleChip>
        ))}
      </div>
      <div className="ms-auto flex items-center gap-2">
        <span aria-live="polite" className="text-sm text-muted-foreground tabular-nums" data-artifact-filter-count>
          {selected.length > 0 ? `${shown} of ${total} artifacts` : ""}
        </span>
        {selected.length > 0 ? (
          <Button size="sm" variant="ghost" onClick={clear} data-clear-artifact-filter>
            <X aria-hidden="true" />
            Clear
          </Button>
        ) : null}
      </div>
    </div>
  );
}

const ORIGIN_LABEL = {
  prompt: "from your prompt",
  reply: "from Claude's reply",
  tool: "from tool output",
  write: "written by Claude",
} as const;

const isUrl = (a: DetectedArtifact) => a.value.startsWith("http");
const what = (a: DetectedArtifact) => (isUrl(a) ? "link" : "path");
/** How to copy by hand when the clipboard fails: a link's row is clickable, so its text can't be drag-selected. */
const byHand = (a: DetectedArtifact) =>
  isUrl(a) ? "right-click the link and copy its address" : documentFormat(a.value) && (a.kind === "plan" || a.kind === "file") ? "open the document and select the path" : "select the path";

/**
 * Most recently seen first (then most recently found), whatever order the server capped them in, so a link that
 * just came up is at the top.
 */
export const newestFirst = (list: DetectedArtifact[]): DetectedArtifact[] =>
  [...list].sort(
    (a, b) =>
      (b.lastSeen ?? "").localeCompare(a.lastSeen ?? "") ||
      (b.firstSeen ?? "").localeCompare(a.firstSeen ?? ""),
  );

interface Props {
  /** Links and documents found in the session's transcript; shown most recently seen first. */
  label?: string;
  detected: DetectedArtifact[];
  now: number;
  /** In the right pane: the list stops at a fixed height and scrolls on its own, so what's under it stays in reach. */
  contained?: boolean;
  /** In the right pane: the heading becomes a button that opens the Artifacts tab, where the whole list has the width. */
  onOpenTab?(): void;
  sessionId?: string;
  openDocument?: string;
  onReadDocument?(value: string): void;
  onCloseDocument?(): void;
}

/**
 * Artifacts: links (PRs, Slack, Jira, …) and documents (plans, files written) detected in the session, each copyable;
 * clicking a link's row opens it in a new tab. A label cut short by the width shows in full on hover. The tab (not the
 * pane) can filter by source when there is more than one.
 */
export function SessionArtifacts({ label = "Claude", detected, now, contained = false, onOpenTab, sessionId, openDocument, onReadDocument, onCloseDocument }: Props) {
  const section = useRef<HTMLElement>(null);
  const returnTo = useRef<string | null>(null);
  const reading = !contained && sessionId && openDocument
    ? detected.find((a) => a.value === openDocument && !isUrl(a) && (a.kind === "plan" || a.kind === "file") && documentFormat(a.value))
    : undefined;
  useEffect(() => {
    if (reading || !returnTo.current) return;
    const target = Array.from(section.current?.querySelectorAll<HTMLButtonElement>("[data-read-document]") ?? [])
      .find((button) => button.dataset.readDocument === returnTo.current);
    target?.focus();
    returnTo.current = null;
  }, [reading]);
  const titleId = useId();
  const [status, setStatus] = useState("");
  const [sources, setSources] = useState<DetectedOrigin[]>([]);
  const options = sourceOptions(detected);
  const showFilter = !contained && options.length > 1;
  const selected = showFilter
    ? sources.filter((source) => options.some(({ origin }) => origin === source))
    : [];
  const shown = newestFirst(bySource(detected, selected));
  const copy = (a: DetectedArtifact) => {
    if (!navigator.clipboard)
      return setStatus(`Copying isn't available here; ${byHand(a)} instead.`);
    navigator.clipboard.writeText(a.value).then(
      () => setStatus(`Copied the ${what(a)} to ${a.label}.`),
      () => setStatus(`Couldn't copy the ${what(a)}; ${byHand(a)} instead.`),
    );
  };
  const count = detected.length > 0 ? <Count n={detected.length} /> : null;
  return (
    <section
      ref={section}
      aria-labelledby={titleId}
      className="flex flex-col gap-3"
      data-session-artifacts
    >
      <h3
        id={titleId}
        className="flex items-center gap-2 text-sm font-semibold"
        data-artifacts-title
      >
        {onOpenTab ? (
          <button
            type="button"
            onClick={onOpenTab}
            title="Open the Artifacts tab"
            className="group -mx-1 flex min-h-6 items-center gap-2 rounded-md px-1 outline-none focus-visible:outline-2 focus-visible:outline-ring"
            data-open-artifacts-tab
          >
            <span className="underline-offset-2 group-hover:underline">
              Artifacts
            </span>
            {count}
            <ChevronRight
              aria-hidden="true"
              className="size-4 text-muted-foreground group-hover:text-foreground"
            />
          </button>
        ) : (
          <>
            Artifacts
            {count}
          </>
        )}
      </h3>
      {reading && sessionId ? (
        <DocumentReader label={label} sessionId={sessionId} artifact={reading} now={now} onBack={() => {
          returnTo.current = reading.value;
          if (selected.length > 0 && !selected.includes(reading.origin)) setSources([]);
          onCloseDocument?.();
        }} />
      ) : <>
      {showFilter ? (
        <ArtifactSourceFilter
          label={label}
          options={options}
          selected={selected}
          shown={shown.length}
          total={detected.length}
          onChange={setSources}
        />
      ) : null}
      {detected.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          No links or documents yet. PRs, Slack and Jira links, plans and
          documents {label} writes show up here.
        </p>
      ) : (
        <ul
          role="list"
          className={cn(
            "flex flex-col divide-y rounded-xl border",
            contained ? "max-h-80 overflow-y-auto" : "overflow-hidden",
          )}
          data-artifact-list
        >
          {shown.map((a) => {
            const readable = !isUrl(a) && (a.kind === "plan" || a.kind === "file") && !!documentFormat(a.value);
            return (
            <li
              key={a.value}
              className={cn(
                "flex items-center justify-between gap-4 px-4 py-3",
                (isUrl(a) || readable) && "relative hover:bg-muted/50",
              )}
              data-detected-artifact={a.kind}
            >
              <span className="flex min-w-0 flex-col gap-1">
                <span className="flex min-w-0 items-center gap-2">
                  {isUrl(a) ? <BrandIcon url={a.value} /> : null}
                  <span className="shrink-0 rounded-md border px-1.5 text-xs text-muted-foreground">
                    {KIND_LABEL[a.kind]}
                  </span>
                  {isUrl(a) ? (
                    // The label is the row's one link; its ::after covers the row, so a click anywhere opens it.
                    // Its title shows the whole label on hover; the ::after makes that anywhere on the row.
                    <a
                      href={a.value}
                      target="_blank"
                      rel="noopener noreferrer"
                      title={a.label}
                      className="truncate text-sm font-medium underline-offset-2 outline-none after:absolute after:inset-0 hover:underline focus-visible:after:outline-2 focus-visible:after:-outline-offset-2 focus-visible:after:outline-ring"
                      data-artifact-link
                    >
                      {a.label}
                      <span className="sr-only"> (opens in a new tab)</span>
                    </a>
                  ) : readable ? (
                    <button
                      type="button"
                      title={a.label}
                      className="truncate text-start text-sm font-medium underline-offset-2 outline-none after:absolute after:inset-0 hover:underline focus-visible:after:outline-2 focus-visible:after:-outline-offset-2 focus-visible:after:outline-ring"
                      data-read-document={a.value}
                      onClick={() => onReadDocument?.(a.value)}
                    >
                      {a.label}<span className="sr-only"> (read it here)</span>
                    </button>
                  ) : (
                    <span
                      className="truncate text-sm font-medium"
                      title={a.label}
                    >
                      {a.label}
                    </span>
                  )}
                </span>
                <span
                  className="truncate font-mono text-xs text-muted-foreground"
                  title={a.value}
                >
                  {isUrl(a) ? a.value : homeRelative(a.value)}
                </span>
                <span className="text-xs text-muted-foreground">
                  {ORIGIN_LABEL[a.origin].replace("Claude", label)}
                  {a.lastSeen
                    ? ` · ${relative(now - Date.parse(a.lastSeen))} ago`
                    : ""}
                </span>
              </span>
              <span className="flex shrink-0 items-center gap-1">
                {isUrl(a) ? (
                  <span
                    aria-hidden="true"
                    className="flex size-8 items-center justify-center"
                    data-artifact-opens
                  >
                    <ExternalLink className="size-4" />
                  </span>
                ) : readable ? (
                  <span aria-hidden="true" className="flex size-8 items-center justify-center">
                    <BookOpen className="size-4" />
                  </span>
                ) : null}
                <Button
                  variant="ghost"
                  size="icon-sm"
                  aria-label={`Copy the ${what(a)} to ${a.label}`}
                  onClick={() => copy(a)}
                  className="relative z-10"
                  data-copy-artifact={a.value}
                >
                  <Copy aria-hidden="true" />
                </Button>
              </span>
            </li>
          ); })}
        </ul>
      )}
      </>}
      <p
        role="status"
        aria-live="polite"
        className="text-xs text-muted-foreground"
      >
        {status}
      </p>
    </section>
  );
}
