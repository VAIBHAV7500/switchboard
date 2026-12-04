/**
 * Light or dark, chosen in the dashboard and remembered per browser. Dark is the default: index.html
 * ships `data-theme="dark"`, and only a stored "light" changes it.
 */
export type Theme = "dark" | "light";

export const THEME_KEY = "sb.theme";
export const DEFAULT_THEME: Theme = "dark";

interface KeyValueStore {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export function readTheme(storage: Pick<KeyValueStore, "getItem"> | undefined): Theme {
  try {
    return storage?.getItem(THEME_KEY) === "light" ? "light" : DEFAULT_THEME;
  } catch {
    return DEFAULT_THEME;
  }
}

export function writeTheme(storage: Pick<KeyValueStore, "setItem"> | undefined, theme: Theme): void {
  try {
    storage?.setItem(THEME_KEY, theme);
  } catch {
    // Storage full or blocked: the theme still applies for this visit.
  }
}

/** The theme the page is showing (the `data-theme` on <html>). */
export const shownTheme = (root: { dataset: DOMStringMap }): Theme => (root.dataset.theme === "light" ? "light" : DEFAULT_THEME);

interface ThemeRoot {
  dataset: DOMStringMap;
  readonly offsetHeight: number;
}

/**
 * Switches the theme without every colour transition firing at once (a smear): transitions are off
 * (`data-theme-switching`, see styles.css) while the new colours resolve, and come back two frames later.
 */
export function applyTheme(root: ThemeRoot, theme: Theme, nextFrame: (run: () => void) => unknown = requestAnimationFrame): void {
  if (root.dataset.theme === theme) return;
  root.dataset.themeSwitching = "";
  root.dataset.theme = theme;
  void root.offsetHeight; // forces a style flush while transitions are off
  nextFrame(() => nextFrame(() => delete root.dataset.themeSwitching));
}
