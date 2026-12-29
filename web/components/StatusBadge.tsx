import { Circle, CircleAlert, CircleSlash, Hourglass, Layers, Loader, MessageSquare, ShieldAlert, type LucideIcon } from "lucide-react";
import type { SessionStatus } from "../../src/core/types";
import { cn } from "../lib/utils";
import { STATUS_META, type IconName } from "../lib/view";
import { Badge } from "./ui/badge";

const ICONS: Record<IconName, LucideIcon> = {
  "shield-alert": ShieldAlert,
  "circle-alert": CircleAlert,
  "message-square": MessageSquare,
  loader: Loader,
  hourglass: Hourglass,
  layers: Layers,
  circle: Circle,
  "circle-slash": CircleSlash,
};

/** In a tight row (pass `min-w-0`), the label ellipsizes before the row wraps; the icon keeps its size. */
export function StatusBadge({ status, className }: { status: SessionStatus; className?: string }) {
  const meta = STATUS_META[status];
  const Icon = ICONS[meta.icon];
  return (
    <Badge variant={meta.tone} data-status-badge={status} title={meta.label} className={className}>
      <Icon aria-hidden="true" className={cn("shrink-0", status === "working" && "motion-safe:animate-spin")} />
      <span className="truncate">{meta.label}</span>
    </Badge>
  );
}
