import { useState } from "react";
import type { UpdateInfo } from "../../src/core/update";
import { UpdateAction } from "./UpdateAction";
import { Button } from "./ui/button";

const DISMISSED_KEY = "switchboard-dismissed-update";

function dismissedCommit(): string | null {
  try { return localStorage.getItem(DISMISSED_KEY); } catch { return null; }
}

/** Announces update progress even if the available-update notice was dismissed. */
export function UpdateAvailableBanner({ info, onUpdate, error }: { info: UpdateInfo | null; onUpdate(): void; error?: string }) {
  const [dismissed, setDismissed] = useState(dismissedCommit);
  const commit = info?.latest?.commit;
  const running = info?.run?.state === "running";
  const failed = info?.run?.state === "failed";
  const runKey = failed ? `run-${info.run!.startedAt}` : undefined;
  const failureShown = failed && dismissed !== runKey;
  const activeRun = running || failureShown;
  const show = !!info && (running || failureShown || (info.status === "available" && dismissed !== commit));
  const dismiss = () => {
    const key = failureShown ? runKey : commit;
    if (!key) return;
    setDismissed(key);
    try { localStorage.setItem(DISMISSED_KEY, key); } catch { /* Storage may be unavailable. */ }
  };
  return (
    <div role="status" data-update-available={show ? true : undefined}>
      {show && info ? (
        <div className="flex flex-wrap items-center justify-center gap-x-4 gap-y-2 border-b bg-muted px-4 py-3 text-sm">
          {!activeRun && <span className="font-medium">Switchboard {info.latest?.version ?? info.latest?.commit} is available · {info.behind} new changes</span>}
          <UpdateAction info={failed && !failureShown ? { ...info, run: undefined } : info} onUpdate={onUpdate} />
          {error && <p className="whitespace-pre-wrap break-words">{error}</p>}
          {!activeRun && (
            <details className="basis-full">
              <summary className="cursor-pointer font-medium">What's new</summary>
              <ul className="mt-2 list-disc pl-5 text-muted-foreground">{info.changes.map((change, index) => <li key={`${index}-${change}`}>{change}</li>)}</ul>
            </details>
          )}
          {!running && (failed || commit) && <Button variant="ghost" size="sm" onClick={dismiss}>Dismiss</Button>}
        </div>
      ) : null}
    </div>
  );
}
