import { DEFAULT_HARNESS, descriptorFor, HARNESS_DESCRIPTORS } from "../../src/core/harnesses";
import type { SessionState, UsageSummary } from "../../src/core/types";
import { cn } from "../lib/utils";
import { useHarnesses } from "../lib/harnesses";
import { formatCost, resetLabel, windowLabel } from "../lib/view";

interface Props {
  usage: UsageSummary | undefined;
  now: number;
  sessions?: SessionState[];
}

const QUOTA_HIGH_PCT = 80;

/** Today's estimated spend and, when Claude Code provides them (subscribers, gateway spend limits), quota meters. */
export function UsageHeader({ usage, now, sessions = [] }: Props) {
  const harnesses = useHarnesses();
  if (!usage) return null;
  const windows = usage.rateLimits.filter((w) => w.resetsAt === undefined || w.resetsAt * 1000 > now);
  const qualifier = sessions.some((s) => !descriptorFor(s).caps.costUsd)
    ? (harnesses.length ? harnesses : Object.values(HARNESS_DESCRIPTORS)).filter((d) => d.caps.costUsd).map((d) => d.label).join(" + ")
    : "";
  return (
    <div className="flex flex-wrap items-center gap-4 text-sm" data-usage-header>
      <span title={qualifier ? `Reported costs across sessions (${qualifier})` : "Estimated at list price by Claude Code, across sessions with the SwitchBoard statusline"}>
        <span className="text-muted-foreground">Today </span>
        <span className="font-medium tabular-nums" data-today>
          {formatCost(usage.todayUsd)}
        </span>
        {qualifier ? <span className="text-xs text-muted-foreground"> ({qualifier})</span> : null}
      </span>
      {windows.map((w) => {
        const pct = Math.min(100, Math.max(0, Math.round(w.usedPct)));
        const label = windowLabel(w.window);
        const reset = resetLabel(w.resetsAt, now);
        return (
          <span key={`${w.harness ?? DEFAULT_HARNESS}-${w.window}`} className="flex items-center gap-2" data-quota={w.window}>
            <span className="text-muted-foreground">{w.harness && w.harness !== DEFAULT_HARNESS ? `${descriptorFor(w).label} ` : ""}{label.short}</span>
            <span
              role="meter"
              aria-label={w.harness && w.harness !== DEFAULT_HARNESS ? `${descriptorFor(w).label} ${label.long}` : label.long}
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={pct}
              aria-valuetext={`${pct}% used${reset ? `, ${reset}` : ""}`}
              className="h-2 w-20 overflow-hidden rounded-full bg-muted"
            >
              <span className={cn("block h-full rounded-full", w.usedPct >= QUOTA_HIGH_PCT ? "bg-attention" : "bg-foreground/60")} style={{ width: `${pct}%` }} />
            </span>
            <span className="tabular-nums">{pct}%</span>
            {reset ? <span className="text-xs text-muted-foreground">{reset}</span> : null}
          </span>
        );
      })}
    </div>
  );
}
