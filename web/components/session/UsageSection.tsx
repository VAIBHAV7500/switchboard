import type { ReactNode } from "react";
import type { SessionState } from "../../../src/core/types";
import { cn } from "../../lib/utils";
import { CONTEXT_HIGH_PCT, formatCost, formatTokens, relative } from "../../lib/view";

/** A large ring for the context used, with the number inside; amber from 80%, like the card's ring. */
function ContextMeter({ pct }: { pct: number }) {
  const value = Math.min(100, Math.max(0, Math.round(pct)));
  return (
    <span className="relative grid size-14 shrink-0 place-items-center" aria-hidden="true" data-context-meter={value}>
      <svg viewBox="0 0 56 56" className={cn("absolute inset-0 size-14 -rotate-90", pct >= CONTEXT_HIGH_PCT ? "text-attention-soft-foreground" : "text-muted-foreground")}>
        <circle cx="28" cy="28" r="24" fill="none" strokeWidth="6" className="stroke-border" />
        {value > 0 ? <circle cx="28" cy="28" r="24" fill="none" stroke="currentColor" strokeWidth="6" pathLength={100} strokeDasharray={`${value} 100`} /> : null}
      </svg>
      <span className="text-xs font-semibold tabular-nums">{value}%</span>
    </span>
  );
}

function Stat({ value, caption, children }: { value: string; caption: string; children?: ReactNode }) {
  return (
    <div className="flex min-w-0 items-center gap-3">
      {children}
      <div className="min-w-0">
        <p className="text-lg font-semibold tabular-nums">{value}</p>
        <p className="text-xs text-muted-foreground">{caption}</p>
      </div>
    </div>
  );
}

function Row({ term, value }: { term: string; value: string | undefined }) {
  return (
    <>
      <dt className="text-muted-foreground">{term}</dt>
      <dd className="min-w-0 break-words tabular-nums">{value ?? "—"}</dd>
    </>
  );
}

/**
 * Usage: what the statusline last reported for this session (one sample; there is no history to chart).
 * The cost is Claude Code's estimate at list price.
 */
export function UsageSection({ session: s, now }: { session: SessionState; now: number }) {
  const u = s.usage;
  return (
    <section aria-labelledby="usage-title" className="flex flex-col gap-4" data-usage-section>
      <h3 id="usage-title" className="text-sm font-semibold">
        Usage
      </h3>
      {!u ? (
        <p className="text-sm text-muted-foreground">
          Nothing reported yet. Cost and context come from the SwitchBoard statusline, which <code className="font-mono">sb install</code> sets up; sessions started before it don&apos;t report them.
        </p>
      ) : (
        <>
          <div className="grid grid-cols-[repeat(auto-fit,minmax(11rem,1fr))] gap-4">
            {u.contextPct !== undefined ? (
              <Stat value={`${Math.round(u.contextPct)}%${u.contextWindow ? ` of ${formatTokens(u.contextWindow)}` : ""}`} caption="context used">
                <ContextMeter pct={u.contextPct} />
              </Stat>
            ) : null}
            {u.costUsd !== undefined ? <Stat value={formatCost(u.costUsd)} caption="estimate at list price" /> : null}
          </div>
          <dl className="grid grid-cols-[8rem_minmax(0,1fr)] gap-x-4 gap-y-2 text-sm">
            <Row term="Tokens" value={u.inputTokens !== undefined || u.outputTokens !== undefined ? `${formatTokens(u.inputTokens ?? 0)} in / ${formatTokens(u.outputTokens ?? 0)} out` : undefined} />
            <Row term="Model" value={u.model ?? s.model} />
            <Row term="Reported" value={`${relative(now - Date.parse(u.sampleTs))} ago`} />
          </dl>
        </>
      )}
    </section>
  );
}
