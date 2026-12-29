import { ChevronLeft, Copy, RotateCw } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import type { DetectedArtifact } from "../../../src/core/types";
import { fetchDocument, type DocumentLoad } from "../../lib/api";
import { copyText } from "../../lib/clipboard";
import { formatBytes, homeRelative, relative } from "../../lib/view";
import { Button } from "../ui/button";
import { Markdown } from "../ui/markdown";

interface Props {
  label?: string;
  sessionId: string;
  artifact: DetectedArtifact;
  now: number;
  onBack(): void;
}

const ORIGIN_LABEL = { prompt: "from your prompt", reply: "from Claude's reply", tool: "from tool output", write: "written by Claude" } as const;

function DocumentBody({ outcome, value }: { outcome: DocumentLoad | undefined; value: string }) {
  if (!outcome) return <p className="text-sm text-muted-foreground">Loading…</p>;
  if (outcome.kind === "gone") return <p className="text-sm text-muted-foreground">This file is no longer at {homeRelative(value)}. It may have been moved or deleted.</p>;
  if (outcome.kind === "binary") return <p className="text-sm text-muted-foreground">This file isn't text, so it can't be shown here.</p>;
  if (outcome.kind === "error") return <p role="alert" className="text-sm font-medium">Couldn't load the file: {outcome.message}</p>;
  return (
    <>
      {outcome.doc.truncated ? <p className="text-sm text-muted-foreground">Showing the first 1 MB of {formatBytes(outcome.doc.size)}.</p> : null}
      {outcome.doc.format === "markdown" ? (
        <Markdown text={outcome.doc.text} variant="document" />
      ) : (
        <pre className="whitespace-pre-wrap break-words font-mono text-sm">{outcome.doc.text}</pre>
      )}
    </>
  );
}

export function DocumentReader({ label = "Claude", sessionId, artifact, now, onBack }: Props) {
  const heading = useRef<HTMLHeadingElement>(null);
  const headingId = useId();
  const [outcome, setOutcome] = useState<DocumentLoad>();
  const [revision, setRevision] = useState(0);
  const [status, setStatus] = useState("");
  useEffect(() => { heading.current?.focus(); }, []);
  useEffect(() => {
    let active = true;
    setOutcome(undefined);
    void fetchDocument(sessionId, artifact.value).then((result) => {
      if (!active) return;
      setOutcome(result);
      if (revision > 0 && result.kind === "ok") setStatus("Reloaded.");
    }).catch((error: unknown) => {
      if (active) setOutcome({ kind: "error", message: error instanceof Error ? error.message : String(error) });
    });
    return () => { active = false; };
  }, [sessionId, artifact.value, revision]);
  const copy = async () => {
    const result = await copyText(artifact.value);
    setStatus(result === "copied" ? "Copied the path." : result === "unavailable" ? "Copying isn't available here; select the path instead." : "Couldn't copy the path; select it instead.");
  };
  const doc = outcome?.kind === "ok" ? outcome.doc : undefined;
  const modified = doc ? Date.parse(doc.mtime) : NaN;
  return (
    <section aria-labelledby={headingId} className="flex flex-col gap-4" data-document-reader>
      <div>
        <Button variant="ghost" size="sm" className="-ms-3" onClick={onBack} aria-label="Back to Artifacts" data-document-back>
          <ChevronLeft aria-hidden="true" />
          Back
        </Button>
      </div>
      <header className="flex flex-wrap items-start justify-between gap-3 border-b pb-4">
        <div className="min-w-0">
          <h4 id={headingId} ref={heading} tabIndex={-1} className="break-words text-lg font-semibold outline-none">
            {artifact.label}
          </h4>
          <p className="truncate font-mono text-xs text-muted-foreground" title={artifact.value}>
            <bdi>{homeRelative(artifact.value)}</bdi>
          </p>
          <p className="mt-1 text-xs text-muted-foreground tabular-nums">
            {ORIGIN_LABEL[artifact.origin].replace("Claude", label)}
            {doc && Number.isFinite(modified) ? ` · modified ${relative(Math.max(0, now - modified))} ago` : ""}
            {doc ? ` · ${formatBytes(doc.size)}` : ""}
          </p>
        </div>
        <div className="flex items-center gap-2">
          <Button variant="outline" size="sm" onClick={() => void copy()}>
            <Copy aria-hidden="true" />
            Copy path
          </Button>
          <Button variant="outline" size="sm" onClick={() => { setStatus(""); setRevision((n) => n + 1); }}>
            <RotateCw aria-hidden="true" />
            Reload
          </Button>
        </div>
      </header>
      <p role="status" aria-live="polite" className="text-xs text-muted-foreground">{status}</p>
      <DocumentBody outcome={outcome} value={artifact.value} />
    </section>
  );
}
