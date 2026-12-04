import type { Diff, DiffLine } from "../../lib/diff";
import { cn } from "../../lib/utils";

/** The sign and the words say what changed; the colour only repeats it. */
const LINE_STYLE: Record<DiffLine["type"], { sign: string; said: string; tone: string }> = {
  add: { sign: "+", said: "Added: ", tone: "bg-active-soft text-active-soft-foreground" },
  del: { sign: "−", said: "Removed: ", tone: "bg-attention-soft text-attention-soft-foreground" },
  ctx: { sign: " ", said: "", tone: "" },
};

function Row({ line, gutter }: { line: DiffLine; gutter?: string }) {
  const style = LINE_STYLE[line.type];
  return (
    <div className={cn("flex gap-2 px-3", style.tone)} data-diff-line={line.type}>
      {gutter ? (
        <span className="shrink-0 text-right text-muted-foreground tabular-nums select-none" style={{ width: gutter }}>
          {line.line}
        </span>
      ) : null}
      <span aria-hidden="true" className="shrink-0 select-none">
        {style.sign}
      </span>
      <span className="min-w-0 break-words whitespace-pre-wrap">
        {style.said ? <span className="sr-only">{style.said}</span> : null}
        {line.text}
      </span>
    </div>
  );
}

/** A file edit as lines removed, added and around them, with line numbers in the edited file when the patch gave them. */
export function DiffView({ label, diff }: { label: string; diff: Diff }) {
  const last = Math.max(0, ...diff.hunks.flat().map((l) => l.line ?? 0));
  const gutter = last ? `${String(last).length}ch` : undefined;
  return (
    <div className="flex flex-col gap-1" data-diff>
      <span className="text-xs font-medium text-muted-foreground">{label}</span>
      <div className="max-h-80 overflow-auto rounded-md bg-muted py-2 font-mono text-xs">
        {diff.hunks.map((hunk, i) => (
          <div key={i} className={cn(i > 0 && "mt-2 border-t pt-2")} data-diff-hunk>
            {hunk.map((line, j) => (
              <Row key={j} line={line} gutter={gutter} />
            ))}
          </div>
        ))}
        {diff.note ? <p className="px-3 pt-2 text-muted-foreground">{diff.note}</p> : null}
      </div>
    </div>
  );
}
