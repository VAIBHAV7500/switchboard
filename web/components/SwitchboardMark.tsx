import { cn } from "../lib/utils";

/**
 * The Switchboard mark: one jack patched through to the middle of three, as an operator routes a call.
 * Decorative: it sits beside the name, which already says what it is. web/favicon.svg draws the same mark.
 * Stroke 2.75 on the 24px grid at 22px renders about 2.5px, matching the bold title beside it.
 */
export function SwitchboardMark({ className }: { className?: string }) {
  return (
    <span aria-hidden="true" className={cn("grid size-9 shrink-0 place-items-center rounded-[10px] bg-foreground text-background", className)} data-logo>
      <svg viewBox="0 0 24 24" className="size-[22px]" fill="none" stroke="currentColor" strokeWidth={2.75} strokeLinecap="round" strokeLinejoin="round">
        <circle cx="5.5" cy="12" r="3" />
        <circle cx="18.5" cy="12" r="3" />
        <path d="M8.5 12h7" />
        <circle cx="18.5" cy="4.5" r="2" fill="currentColor" stroke="none" />
        <circle cx="18.5" cy="19.5" r="2" fill="currentColor" stroke="none" />
      </svg>
    </span>
  );
}
