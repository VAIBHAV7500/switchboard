import { Check, CircleSlash } from "lucide-react";
import { useId, useState } from "react";
import { closeSession } from "../lib/api";
import { cn } from "../lib/utils";
import { Button } from "./ui/button";
import { ErrorText } from "./ui/error-text";

interface Props {
  sessionId: string;
  title: string;
  /** icon: the card's corner tick (mark done). labeled: the session header's worded button. */
  variant: "icon" | "labeled";
  className?: string;
}

/** What a failed close says: the reason, and that pressing the button again retries. */
export const closeFailedText = (reason: string) => `Couldn’t close the session (${reason}). Try again.`;

/**
 * Moves a live session to Done, ending Claude if it runs in a tmux session Switchboard started. The server's broadcast moves it.
 * A failure is said in words under the button, in an alert region that stays mounted so it is announced.
 */
export function CloseSessionButton({ sessionId, title, variant, className }: Props) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const errorId = useId();
  const onClick = async () => {
    setBusy(true);
    setError(undefined);
    try {
      await closeSession(sessionId);
    } catch (e) {
      setError(closeFailedText(e instanceof Error ? e.message : String(e)));
      setBusy(false);
    }
  };
  const describedBy = error ? errorId : undefined;
  if (variant === "labeled") {
    return (
      <span className={cn("inline-flex max-w-64 flex-col items-end gap-1", className)}>
        <Button size="sm" variant="outline" onClick={onClick} disabled={busy} title="Move to Done" aria-describedby={describedBy} data-close-session>
          <CircleSlash aria-hidden="true" />
          {busy ? "Closing…" : "Close session"}
        </Button>
        <span id={errorId} role="alert" className="empty:hidden" data-close-error>
          {error ? <ErrorText>{error}</ErrorText> : null}
        </span>
      </span>
    );
  }
  // The card lays this button over its corner; the message flows under the card, so it covers nothing.
  return (
    <>
      <Button
        variant="outline"
        size="icon-xs"
        onClick={onClick}
        disabled={busy}
        aria-label={`Move to Done: ${title}`}
        aria-describedby={describedBy}
        title="Move to Done"
        data-close-session
        className={className}
      >
        <Check aria-hidden="true" />
      </Button>
      <span id={errorId} role="alert" className="block px-1 pt-1.5 empty:hidden" data-close-error>
        {error ? <ErrorText>{error}</ErrorText> : null}
      </span>
    </>
  );
}
