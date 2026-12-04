import { Copy } from "lucide-react";
import { useState, type ReactNode } from "react";
import type { SessionState } from "../../../src/core/types";
import { sessionHref } from "../../lib/route";
import { endedText, homeRelative, permissionModeBadge, relative, shortId } from "../../lib/view";
import { Button } from "../ui/button";

/** How the session began, when it wasn't a plain start (SessionStart's `source`). */
const STARTED_HOW: Record<string, string> = { resume: "resumed", clear: "after /clear", compact: "after compacting" };

function Row({ term, children }: { term: string; children: ReactNode }) {
  return (
    <>
      <dt className="text-muted-foreground">{term}</dt>
      <dd className="flex min-w-0 items-start gap-1">{children}</dd>
    </>
  );
}

const Value = ({ children, mono }: { children: ReactNode; mono?: boolean }) => <span className={mono ? "min-w-0 font-mono text-xs leading-5 break-all" : "min-w-0 break-words"}>{children}</span>;

export function CopyButton({ value, what, onCopy }: { value: string; what: string; onCopy(value: string, what: string): void }) {
  return (
    <Button variant="ghost" size="icon-sm" className="-my-1 size-7 shrink-0" aria-label={`Copy the ${what}`} onClick={() => onCopy(value, what)} data-copy={what}>
      <Copy aria-hidden="true" />
    </Button>
  );
}

export function copyButton(value: string, what: string, onCopy: (value: string, what: string) => void) {
  return <CopyButton value={value} what={what} onCopy={onCopy} />;
}

/** Details: where and how the session runs, with the long values copyable. */
export function DetailsSection({ session: s, now }: { session: SessionState; now: number }) {
  const [copied, setCopied] = useState("");
  const copy = (value: string, what: string) => {
    if (!navigator.clipboard) return setCopied(`Copying isn't available here; select the ${what} instead.`);
    navigator.clipboard.writeText(value).then(
      () => setCopied(`Copied the ${what}.`),
      () => setCopied(`Couldn't copy the ${what}; select it instead.`),
    );
  };
  const mode = permissionModeBadge(s.permissionMode);
  const how = s.source ? STARTED_HOW[s.source] : undefined;
  return (
    <section aria-labelledby="details-title" className="flex flex-col gap-3" data-details-section>
      <h3 id="details-title" className="text-sm font-semibold">
        Details
      </h3>
      <dl className="grid grid-cols-[7rem_minmax(0,1fr)] gap-x-4 gap-y-2 text-sm">
        <Row term="Folder">
          {/* Shown from ~ so it fits the sidebar; Copy gives the full path. */}
          <Value mono>{s.cwd ? homeRelative(s.cwd) : "—"}</Value>
          {s.cwd ? copyButton(s.cwd, "folder path", copy) : null}
        </Row>
        {s.repoRoot && s.repoRoot !== s.cwd ? (
          <Row term="Repository">
            <Value mono>{homeRelative(s.repoRoot)}</Value>
          </Row>
        ) : null}
        <Row term="Branch">
          <Value>{s.gitBranch ?? "—"}</Value>
        </Row>
        <Row term="Terminal">
          <Value>{s.tmuxPane ? `tmux pane ${s.tmuxPane}` : "not in tmux"}</Value>
        </Row>
        <Row term="Process">
          <Value>{s.pid !== undefined ? String(s.pid) : "—"}</Value>
        </Row>
        <Row term="Model">
          <Value>{s.model ?? s.usage?.model ?? "—"}</Value>
        </Row>
        <Row term="Permissions">
          <Value>{mode?.label ?? s.permissionMode ?? "default"}</Value>
        </Row>
        <Row term="Started">
          <Value>{`${relative(now - Date.parse(s.startedAt))} ago${how ? `, ${how}` : ""}`}</Value>
        </Row>
        {s.status === "ended" ? (
          <Row term="Ended">
            <Value>{`${endedText(s.endReason)}, ${relative(now - Date.parse(s.endedAt ?? s.statusTs))} ago`}</Value>
          </Row>
        ) : null}
        {s.previousSessionId ? (
          <Row term="Continued from">
            <a href={sessionHref(s.previousSessionId)} className="font-mono text-xs leading-5 underline underline-offset-2 hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring" data-previous-session>
              {shortId(s.previousSessionId)}
            </a>
          </Row>
        ) : null}
        {s.transcriptPath ? (
          <Row term="Transcript">
            <Value mono>{homeRelative(s.transcriptPath)}</Value>
            <CopyButton value={s.transcriptPath} what="transcript path" onCopy={copy} />
          </Row>
        ) : null}
        <Row term="Session">
          <Value mono>{s.sessionId}</Value>
          <CopyButton value={s.sessionId} what="session ID" onCopy={copy} />
        </Row>
      </dl>
      <p role="status" className="text-xs text-muted-foreground empty:hidden" data-copy-status>
        {copied}
      </p>
    </section>
  );
}
