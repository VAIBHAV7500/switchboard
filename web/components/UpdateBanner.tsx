import { RefreshCw } from "lucide-react";
import { Button } from "./ui/button";

export const UPDATE_TEXT = "SwitchBoard was updated. Reload to use the new dashboard.";

/**
 * Shown when this tab runs an older dashboard than the server now serves (left open across an
 * update), which can garble the terminal. The status region is always present so the change is announced.
 */
export function UpdateBanner({ show, onReload }: { show: boolean; onReload(): void }) {
  return (
    <div role="status" data-update-banner={show ? true : undefined}>
      {show ? (
        <div className="flex flex-wrap items-center justify-center gap-4 border-b bg-muted px-4 py-2 text-sm">
          <span>{UPDATE_TEXT}</span>
          <Button size="sm" onClick={onReload} data-reload>
            <RefreshCw aria-hidden="true" />
            Reload
          </Button>
        </div>
      ) : null}
    </div>
  );
}
