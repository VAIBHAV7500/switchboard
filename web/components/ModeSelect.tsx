import { ChevronDown } from "lucide-react";
import { useId, useState, type ChangeEvent } from "react";
import { setMode } from "../lib/api";
import { cn } from "../lib/utils";
import { MODE_OPTIONS, modeShortLabel } from "../lib/view";
import { ErrorText } from "./ui/error-text";

interface Props {
  sessionId: string;
  mode: string | undefined;
  title: string;
  className?: string;
  disabled?: boolean;
}

/** What a failed switch says: the reason, and the two ways to try again. */
export const modeFailedText = (reason: string) => `Couldn’t change the mode (${reason}). Pick it again, or press Shift+Tab in the terminal.`;

/**
 * Picks the session's permission mode. The server presses Shift+Tab until the session shows it; a mode outside
 * that session's cycle (auto, bypass) comes back as an error, said under the picker, and the picker keeps the real mode.
 * Amber marks only the risky bypass mode, so a failure never looks like it.
 */
export function ModeSelect({ sessionId, mode, title, className, disabled = false }: Props) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const errorId = useId();
  const current = mode ?? "default";
  const options = MODE_OPTIONS.includes(current as never) ? MODE_OPTIONS : [...MODE_OPTIONS, current];
  const onChange = async (e: ChangeEvent<HTMLSelectElement>) => {
    setBusy(true);
    setError(undefined);
    try {
      await setMode(sessionId, e.target.value);
    } catch (err) {
      setError(modeFailedText(err instanceof Error ? err.message : String(err)));
    } finally {
      setBusy(false);
    }
  };
  return (
    <span className={cn("inline-flex max-w-72 min-w-0 flex-col items-start gap-1", className)}>
      <span className="relative inline-flex max-w-full min-w-0">
        <select
          value={current}
          onChange={onChange}
          disabled={busy || disabled}
          aria-label={`Permission mode of ${title}`}
          aria-invalid={error ? true : undefined}
          aria-describedby={error ? errorId : undefined}
          title="Permission mode (Shift+Tab in the terminal)"
          data-mode-select
          className={cn(
            "h-6 w-full min-w-0 truncate appearance-none rounded-md border border-input bg-card pr-6 pl-2 text-xs font-medium text-foreground transition-colors duration-150 hover:bg-muted focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring disabled:cursor-wait",
            current === "bypassPermissions" && "border-attention",
          )}
        >
          {options.map((m) => (
            <option key={m} value={m}>
              {busy && m === current ? "Switching…" : modeShortLabel(m)}
            </option>
          ))}
        </select>
        <ChevronDown aria-hidden="true" className="pointer-events-none absolute top-1/2 right-1.5 size-3.5 -translate-y-1/2 text-muted-foreground" />
      </span>
      {disabled ? <span className="text-xs text-muted-foreground">Answer the prompt first.</span> : null}
      <span id={errorId} role="alert" className="empty:hidden" data-mode-error>
        {error ? <ErrorText>{error}</ErrorText> : null}
      </span>
    </span>
  );
}
