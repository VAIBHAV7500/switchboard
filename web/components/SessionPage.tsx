import { ChevronRight } from "lucide-react";
import { useEffect } from "react";
import type { SessionState } from "../../src/core/types";
import { useMediaQuery } from "../hooks/useMediaQuery";
import { storyTitle } from "../lib/board";
import { BOARD_HREF } from "../lib/route";
import { WIDE_QUERY } from "../lib/session-tabs";
import { shortId } from "../lib/view";
import { AppHeader, type AppHeaderProps } from "./AppHeader";
import { SessionView, type SessionViewProps } from "./session/SessionView";
import { UpdateBanner } from "./UpdateBanner";
import { UpdateAvailableBanner } from "./UpdateAvailableBanner";
import { buttonVariants } from "./ui/button";

interface Props extends AppHeaderProps {
  sessionId: string;
  /** Undefined while loading, or when this machine has no record of it (`missing`). */
  session?: SessionState;
  missing: boolean;
  view: Omit<SessionViewProps, "session" | "onClose" | "onOpenPage">;
  announcement: string;
  updateAvailable?: boolean;
  onReload?(): void;
  onApplyUpdate?(): void;
  updateError?: string;
}

const crumb = "rounded-sm hover:text-foreground hover:underline underline-offset-2 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring";

/** Board › project › what it was asked. "Board" is also where Ctrl+] in the terminal sends focus (data-close). */
function Breadcrumb({ session: s }: { session?: SessionState }) {
  return (
    <nav aria-label="Breadcrumb" className="min-w-0">
      <ol className="flex min-w-0 items-center gap-1.5 text-sm text-muted-foreground">
        <li className="shrink-0">
          <a href={BOARD_HREF} className={crumb} data-close>
            Board
          </a>
        </li>
        {s ? (
          <>
            <li className="flex shrink-0 items-center gap-1.5">
              <ChevronRight aria-hidden="true" className="size-3.5" />
              {s.project || "session"}
            </li>
            <li aria-current="page" className="flex min-w-0 items-center gap-1.5 text-foreground">
              <ChevronRight aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
              <span className="truncate">{storyTitle(s)}</span>
            </li>
          </>
        ) : null}
      </ol>
    </nav>
  );
}

function NotFound({ id }: { id: string }) {
  return (
    <div className="flex flex-col items-start gap-3 rounded-[20px] bg-track p-8" data-session-missing>
      <p className="font-medium">No record of this session</p>
      <p className="max-w-prose text-sm text-muted-foreground">
        SwitchBoard on this machine has no session <span className="font-mono">{shortId(id)}</span>. Check the link, or go back to the board.
      </p>
      <a href={BOARD_HREF} className={buttonVariants({ variant: "outline", size: "sm" })}>
        Back to board
      </a>
    </div>
  );
}

/**
 * A session's own page (`#/sessions/<id>`): the terminal and timeline get the window, and from 1280px the right pane
 * (Artifacts, progress, Usage, Details) sits beside them, as in the modal. From 1024px each section scrolls on its own.
 */
export function SessionPage({ sessionId, session: s, missing, view, announcement, updateAvailable, onReload, onApplyUpdate, updateError, ...header }: Props) {
  const wide = useMediaQuery(WIDE_QUERY);
  const inert = header.inert || undefined;
  const ready = !!s;
  // Arriving on a page (or another session's), screen readers and keyboard users start at its heading.
  useEffect(() => {
    if (ready) document.querySelector<HTMLElement>("[data-page-heading]")?.focus({ preventScroll: true });
  }, [sessionId, ready]);
  return (
    <div className="flex min-h-screen flex-col lg:h-dvh lg:min-h-0">
      <UpdateBanner show={!!updateAvailable} onReload={onReload ?? (() => window.location.reload())} />
      <UpdateAvailableBanner info={header.updateInfo ?? null} error={updateError} onUpdate={() => onApplyUpdate?.()} />
      <AppHeader variant="page" {...header} />
      <main inert={inert} className="mx-auto flex w-full max-w-[96rem] flex-1 flex-col gap-4 px-4 py-4 lg:min-h-0" data-session-page={sessionId}>
        <Breadcrumb session={s} />
        {s ? (
          <SessionView layout="page" wide={wide} session={s} {...view} />
        ) : missing ? (
          <NotFound id={sessionId} />
        ) : (
          <p className="text-sm text-muted-foreground">Loading the session…</p>
        )}
      </main>
      <div aria-live="polite" className="sr-only" data-announcement>
        {announcement}
      </div>
    </div>
  );
}
