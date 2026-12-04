import { Loader, Plus } from "lucide-react";
import { useId, useRef, useState, type FocusEvent, type KeyboardEvent } from "react";
import { lastSegment } from "../lib/board";
import { cn } from "../lib/utils";
import { homeRelative } from "../lib/view";
import { buttonVariants } from "./ui/button";

interface Props {
  groupId: string;
  groupName: string;
  /** The repositories the group claims; a session started in one of them joins the group. */
  repos: string[];
  launching: boolean;
  /** Starts a session in `dir`; focus comes back to this menu's button (`returnTo`). */
  onLaunch(dir: string, returnTo: string): void;
}

/**
 * A group's +: with several repositories, which one to start a session in. A disclosure (like the filter's
 * pickers): arrow keys move between repositories, Esc closes and returns focus, and focus leaving it closes it.
 */
export function GroupLaunchMenu({ groupId, groupName, repos, launching, onLaunch }: Props) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const listId = useId();
  const items = () => [...(root.current?.querySelectorAll<HTMLElement>("[data-new-session-in]") ?? [])];
  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key === "Escape" && open) {
      e.stopPropagation();
      setOpen(false);
      trigger.current?.focus();
      return;
    }
    if (!open || (e.key !== "ArrowDown" && e.key !== "ArrowUp")) return;
    e.preventDefault();
    const list = items();
    const at = list.indexOf(document.activeElement as HTMLElement);
    list[e.key === "ArrowDown" ? Math.min(at + 1, list.length - 1) : Math.max(at - 1, 0)]?.focus();
  };
  const onBlur = (e: FocusEvent<HTMLDivElement>) => {
    if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setOpen(false);
  };
  const launch = (dir: string) => {
    setOpen(false);
    onLaunch(dir, `[data-group-launch="${groupId}"]`);
  };

  return (
    <div ref={root} className="relative" onKeyDown={onKeyDown} onBlur={onBlur}>
      <button
        ref={trigger}
        type="button"
        className={cn(buttonVariants({ variant: "ghost", size: "icon-sm" }), "-mx-1 size-7")}
        aria-label={`New session in ${groupName}`}
        aria-expanded={open}
        aria-controls={listId}
        title={`New session in one of ${groupName}'s repositories`}
        disabled={launching}
        onClick={() => setOpen(!open)}
        data-group-launch={groupId}
      >
        {launching ? <Loader aria-hidden="true" className="motion-safe:animate-spin" /> : <Plus aria-hidden="true" />}
      </button>
      {open ? (
        <ul
          id={listId}
          role="list"
          aria-label={`Start a session in`}
          className="absolute start-0 top-full z-30 mt-1 flex max-h-72 w-max max-w-80 min-w-56 flex-col gap-0.5 overflow-y-auto overscroll-contain rounded-lg border bg-card p-1 shadow-lg"
        >
          {repos.map((repo) => (
            <li key={repo}>
              <button
                type="button"
                title={homeRelative(repo)}
                onClick={() => launch(repo)}
                className="flex w-full flex-col rounded-sm px-2 py-1.5 text-start text-sm hover:bg-muted focus-visible:outline-2 focus-visible:outline-ring"
                data-new-session-in={repo}
              >
                <span className="truncate">{lastSegment(repo) || repo}</span>
                <span className="truncate text-xs text-muted-foreground">{homeRelative(repo)}</span>
              </button>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}
