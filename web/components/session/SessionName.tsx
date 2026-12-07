import { Pencil } from "lucide-react";
import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { SESSION_NAME_MAX, sessionName } from "../../../src/core/story";
import type { SessionState } from "../../../src/core/types";
import { renameSession } from "../../lib/api";
import { storyTitle } from "../../lib/board";
import { cn } from "../../lib/utils";
import { Button, buttonVariants } from "../ui/button";
import { ErrorText } from "../ui/error-text";

export const renameFailedText = (reason: string): string => `Couldn’t rename the session (${reason}). Try again.`;
export const RENAME_PENDING_TEXT = "Sent. The new name shows once Claude saves it.";
export const EMPTY_NAME_TEXT = "Enter a name for the session.";
export const nameDraft = (s: SessionState): string => s.customTitle || s.aiTitle || s.title || "";

interface Props {
  session: SessionState;
  layout: "modal" | "page";
  canRename: boolean;
  disabled?: boolean;
  rename?: typeof renameSession;
}

/** The heading stays available to the page and modal while its name is edited. */
export function SessionName({ session: s, layout, canRename, disabled, rename = renameSession }: Props) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [pendingTitle, setPendingTitle] = useState<string>();
  const input = useRef<HTMLInputElement>(null);
  const pencil = useRef<HTMLButtonElement>(null);
  const returnFocus = useRef(false);
  const request = useRef(0);
  const id = useId();
  const title = storyTitle(s);
  const active = editing && canRename;
  const Heading = layout === "page" ? "h1" : "h2";

  useEffect(() => {
    if (active) {
      input.current?.focus();
      input.current?.select();
    } else if (returnFocus.current && pencil.current) {
      pencil.current.focus();
      returnFocus.current = false;
    }
  }, [active]);
  useEffect(() => {
    if (pendingTitle !== undefined && pendingTitle !== title) setPendingTitle(undefined);
  }, [pendingTitle, title]);
  useEffect(() => () => {
    request.current++;
  }, []);

  function open() {
    setPendingTitle(undefined);
    setDraft(nameDraft(s));
    setError("");
    setEditing(true);
  }
  function close() {
    request.current++;
    returnFocus.current = true;
    setEditing(false);
    setBusy(false);
  }
  async function submit(e: FormEvent) {
    e.preventDefault();
    if (busy) return;
    const name = sessionName(draft);
    if (!name) {
      setError(EMPTY_NAME_TEXT);
      input.current?.focus();
      return;
    }
    if (name === s.customTitle) {
      close();
      return;
    }
    const current = ++request.current;
    setBusy(true);
    setError("");
    try {
      const result = await rename(s.sessionId, name);
      if (current !== request.current) return;
      if (result.pending) setPendingTitle(title);
      close();
    } catch (err) {
      if (current !== request.current) return;
      setBusy(false);
      setError(renameFailedText(err instanceof Error ? err.message : String(err)));
      input.current?.focus();
    }
  }

  return (
    <>
      <div className="flex min-w-0 items-start gap-2">
        <Heading
          id={layout === "page" ? "session-page-title" : "panel-title"}
          tabIndex={layout === "page" ? -1 : undefined}
          className={cn(
            "min-w-0 leading-tight font-semibold text-balance break-words focus-visible:outline-none",
            layout === "page" ? "text-2xl tracking-tight" : "text-xl",
            active && "sr-only",
          )}
          data-page-heading={layout === "page" ? true : undefined}
        >
          {title}
        </Heading>
        {!active && canRename ? (
          <button
            ref={pencil}
            type="button"
            className={cn(buttonVariants({ variant: "ghost", size: "icon-sm" }), "size-7 shrink-0", layout === "page" ? "mt-px" : "-mt-0.5")}
            aria-label={`Rename session: ${title}`}
            title="Rename session"
            disabled={disabled}
            onClick={open}
            data-rename-session
          >
            <Pencil aria-hidden="true" />
          </button>
        ) : null}
        {active ? (
          <form
            noValidate
            data-rename-form
            onSubmit={submit}
            className="flex min-w-0 flex-1 flex-wrap items-center gap-2"
          >
            <label htmlFor={`${id}-input`} className="sr-only">Session name</label>
            <input
              ref={input}
              id={`${id}-input`}
              data-rename-input
              autoComplete="off"
              maxLength={SESSION_NAME_MAX}
              placeholder="Fix the login bug"
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              readOnly={busy}
              aria-disabled={busy}
              aria-invalid={!!error}
              aria-describedby={`${id}-error`}
              onKeyDown={(e) => {
                if (e.key === "Escape") {
                  e.preventDefault();
                  e.stopPropagation();
                  close();
                }
              }}
              className={cn(
                "h-10 min-w-0 flex-1 rounded-md border border-input bg-card px-2 font-semibold focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring",
                layout === "page" ? "text-2xl tracking-tight" : "text-xl",
              )}
            />
            <Button type="submit" size="sm" aria-disabled={busy}>
              {busy ? "Saving…" : "Save"}
            </Button>
            <Button type="button" variant="outline" size="sm" onClick={close}>
              Cancel
            </Button>
            <span id={`${id}-error`} role="alert" className="empty:hidden">
              {error ? <ErrorText>{error}</ErrorText> : null}
            </span>
          </form>
        ) : null}
      </div>
      <p role="status" className="text-xs text-muted-foreground">{pendingTitle === title ? RENAME_PENDING_TEXT : ""}</p>
    </>
  );
}
