import { useSyncExternalStore } from "react";
import { DEFAULT_THEME, shownTheme, type Theme } from "../lib/theme";

function subscribe(onChange: () => void): () => void {
  const observer = new MutationObserver(onChange);
  observer.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
  return () => observer.disconnect();
}

/** The theme <html> is showing, kept current when the toggle switches it: for drawings that can't follow CSS variables. */
export function useShownTheme(): Theme {
  return useSyncExternalStore(subscribe, () => shownTheme(document.documentElement), () => DEFAULT_THEME);
}
