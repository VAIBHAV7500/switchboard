import { Moon, Sun } from "lucide-react";
import type { Theme } from "../lib/theme";
import { cn } from "../lib/utils";
import { Button } from "./ui/button";
import { iconHidden as hidden, iconLayer as layer, iconShown as shown } from "./ui/icon-swap";

/**
 * A toggle button: its name stays "Dark mode" and `aria-pressed` carries the state; the moon shows while dark
 * is on. `data-theme-icon` exempts the cross-fade from the transition freeze while the theme switches.
 */
export function ThemeToggle({ theme, onToggle }: { theme: Theme; onToggle(): void }) {
  const dark = theme === "dark";
  return (
    <Button variant="outline" size="icon-sm" aria-label="Dark mode" aria-pressed={dark} title={dark ? "Switch to light mode" : "Switch to dark mode"} onClick={onToggle} data-theme-toggle>
      <span className="grid place-items-center">
        <Moon aria-hidden="true" className={cn(layer, dark ? shown : hidden)} data-theme-icon />
        <Sun aria-hidden="true" className={cn(layer, dark ? hidden : shown)} data-theme-icon />
      </span>
    </Button>
  );
}
