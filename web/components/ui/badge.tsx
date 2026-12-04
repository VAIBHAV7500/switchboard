import { cva, type VariantProps } from "class-variance-authority";
import type { HTMLAttributes } from "react";
import { cn } from "../../lib/utils";

export const badgeVariants = cva(
  "inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-xs font-medium whitespace-nowrap [&_svg]:size-3.5",
  {
    variants: {
      variant: {
        attention: "border-transparent bg-attention text-attention-foreground",
        "attention-outline": "border-attention bg-transparent text-foreground",
        "attention-soft": "border-transparent bg-attention-soft text-attention-soft-foreground",
        active: "border-transparent bg-active text-active-foreground",
        "active-soft": "border-transparent bg-active-soft text-active-soft-foreground",
        neutral: "bg-muted text-foreground",
        muted: "border-transparent bg-transparent text-muted-foreground",
      },
    },
    defaultVariants: { variant: "neutral" },
  },
);

export type BadgeProps = HTMLAttributes<HTMLSpanElement> & VariantProps<typeof badgeVariants>;

export function Badge({ className, variant, ...props }: BadgeProps) {
  return <span className={cn(badgeVariants({ variant }), className)} {...props} />;
}
