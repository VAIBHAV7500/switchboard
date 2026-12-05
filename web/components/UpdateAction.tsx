import type { UpdateInfo } from "../../src/core/update";
import { Button } from "./ui/button";

/** The update control and its explanation, shared by the banner and settings. */
export function UpdateAction({ info, onUpdate }: { info: UpdateInfo | null; onUpdate(): void }) {
  if (!info) return null;
  const run = info.run;
  if (run?.state === "running") return <div role="status" className="flex flex-wrap items-center gap-3"><Button size="sm" disabled>Updating…</Button>{run.step && <span className="text-sm">{run.step}</span>}</div>;
  if (run?.state === "failed") return <>
    <p role="status" className="text-sm text-destructive whitespace-pre-wrap break-words">The update stopped at {run.step || "an unknown step"}: {run.error || "Unknown error"}. The old dashboard is still running.</p>
    {info.status === "available" && (info.blocker ? <p className="text-sm text-muted-foreground">{info.blocker}.</p> : <div className="flex flex-wrap items-center gap-3">
      <Button size="sm" onClick={onUpdate}>Try again</Button>
      <span className="text-sm text-muted-foreground">Restarts the dashboard. Claude sessions keep running.</span>
    </div>)}
  </>;
  if (info.status === "available" && info.blocker) return <p className="text-sm text-muted-foreground">{info.blocker}.</p>;
  if (info.status !== "available") return null;
  return (
    <div className="flex flex-wrap items-center gap-3">
      <Button size="sm" onClick={onUpdate}>Update and restart</Button>
      <span className="text-sm text-muted-foreground">Restarts the dashboard. Claude sessions keep running.</span>
    </div>
  );
}
