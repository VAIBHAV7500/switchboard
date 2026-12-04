import { Bell, BellOff } from "lucide-react";
import { cn } from "../lib/utils";
import { Badge } from "./ui/badge";
import { Button } from "./ui/button";
import { iconHidden as hidden, iconLayer as layer, iconShown as shown } from "./ui/icon-swap";

export type AlertPermission = "default" | "granted" | "denied" | "unsupported";

interface Props {
  enabled: boolean;
  permission: AlertPermission;
  onToggle(): void;
}

/**
 * A toggle button, outlined in both states: the filled fill belongs to the header's one primary action (New session).
 * On is said three ways besides `aria-pressed`: the words, the bell (crossed out when off) and a foreground edge.
 */
export function AlertsToggle({ enabled, permission, onToggle }: Props) {
  if (permission === "unsupported") return <Badge variant="muted">Alerts unavailable in this browser</Badge>;
  if (permission === "denied") return <Badge variant="muted">Alerts blocked in browser settings</Badge>;
  return (
    <Button variant="outline" size="sm" aria-pressed={enabled} onClick={onToggle} className="aria-pressed:border-foreground" data-alerts-toggle>
      <span className="grid place-items-center">
        <Bell aria-hidden="true" className={cn(layer, enabled ? shown : hidden)} />
        <BellOff aria-hidden="true" className={cn(layer, enabled ? hidden : shown)} />
      </span>
      {enabled ? "Alerts on" : "Alerts off"}
    </Button>
  );
}
