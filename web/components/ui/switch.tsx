import type { ButtonHTMLAttributes } from "react";
import { cn } from "../../lib/utils";

export interface SwitchProps extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, "onClick" | "role" | "type"> {
  checked: boolean;
  onCheckedChange(next: boolean): void;
}

/**
 * An on/off switch: a native button with `role="switch"`, so Space and Enter toggle it and a `<label for>` clicks it.
 * Off is a track outlined like any field (`--input`, 3:1 against the card; a pale filled track would be ~1.1:1) with a
 * muted thumb; on is the same filled foreground a pressed button uses. The thumb slides with `translate`, which reduced motion drops.
 */
export function Switch({ checked, onCheckedChange, className, ...props }: SwitchProps) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      onClick={() => onCheckedChange(!checked)}
      className={cn(
        "inline-flex h-6 w-10 shrink-0 items-center rounded-full border-2 p-0.5 transition-[background-color,border-color] duration-150 ease-out focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring disabled:cursor-not-allowed disabled:opacity-50",
        checked ? "border-foreground bg-foreground" : "border-input bg-card",
        className,
      )}
      {...props}
    >
      <span
        aria-hidden="true"
        className={cn(
          "size-4 rounded-full transition-[translate,background-color] duration-150 ease-[cubic-bezier(0.2,0,0,1)] motion-reduce:transition-[background-color] forced-colors:bg-[CanvasText]",
          checked ? "translate-x-4 bg-background rtl:-translate-x-4" : "bg-muted-foreground",
        )}
      />
    </button>
  );
}
