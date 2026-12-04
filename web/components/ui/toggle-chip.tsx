import { Check, Plus } from "lucide-react";
import type { ButtonHTMLAttributes } from "react";
import { cn } from "../../lib/utils";
import { iconHidden, iconLayer, iconShown } from "./icon-swap";

export interface ToggleChipProps extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, "onClick" | "type"> {
  pressed: boolean;
  onPressedChange(next: boolean): void;
  /** Stays focusable and announced but ignores presses, e.g. the last choice of a group that needs one. */
  locked?: boolean;
}

/**
 * One choice of several: a toggle button (`aria-pressed`) shaped like the board's filter pills. Pressed fills with
 * the foreground and shows a check; unpressed shows a plus, so state never rests on the fill alone.
 */
export function ToggleChip({ pressed, onPressedChange, locked = false, className, children, ...props }: ToggleChipProps) {
  return (
    <button
      type="button"
      aria-pressed={pressed}
      aria-disabled={locked || undefined}
      onClick={() => locked || onPressedChange(!pressed)}
      className={cn(
        "inline-flex h-8 items-center gap-1.5 rounded-full border ps-2.5 pe-3 text-sm font-medium whitespace-nowrap transition-[color,background-color,border-color,scale] duration-150 ease-out focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring [&_svg]:size-4",
        pressed ? "border-foreground bg-foreground text-background" : "bg-card text-foreground hover:bg-muted",
        locked ? "cursor-not-allowed" : "active:scale-[0.96]",
        className,
      )}
      {...props}
    >
      <span className="grid place-items-center">
        <Check aria-hidden="true" className={cn(iconLayer, pressed ? iconShown : iconHidden)} />
        <Plus aria-hidden="true" className={cn(iconLayer, "text-muted-foreground", pressed ? iconHidden : iconShown)} />
      </span>
      {children}
    </button>
  );
}
