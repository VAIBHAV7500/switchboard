import { CircleAlert } from "lucide-react";
import type { HTMLAttributes } from "react";
import { cn } from "../../lib/utils";

/**
 * Something failed: said in words with an icon, never by a colour alone, beside what failed. The words name what
 * went wrong and what to do next. A span, so it fits inside labels, live regions and table cells; callers keep any
 * `role="alert"` region mounted (empty) so the message is announced when it appears.
 */
export function ErrorText({ className, children, ...props }: HTMLAttributes<HTMLSpanElement>) {
  return (
    <span className={cn("flex items-start gap-1.5 text-xs font-medium text-pretty text-attention-soft-foreground", className)} {...props}>
      <CircleAlert aria-hidden="true" className="mt-px size-3.5 shrink-0" />
      <span className="min-w-0 break-words">{children}</span>
    </span>
  );
}
