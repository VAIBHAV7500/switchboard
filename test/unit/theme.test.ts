import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { applyTheme, DEFAULT_THEME, readTheme, shownTheme, THEME_KEY, writeTheme } from "../../web/lib/theme";
import { REPO } from "../helpers";

class MemoryStorage {
  data = new Map<string, string>();
  getItem = (k: string) => this.data.get(k) ?? null;
  setItem = (k: string, v: string) => void this.data.set(k, v);
}

const throwing = {
  getItem: (): string | null => {
    throw new Error("SecurityError");
  },
  setItem: () => {
    throw new Error("QuotaExceededError");
  },
};

/** A fake <html>: records what the page looked like at the style flush, and queues animation frames. */
function fakeRoot(theme?: string) {
  const frames: Array<() => void> = [];
  const flushes: Array<{ theme?: string; switching: boolean }> = [];
  const dataset: DOMStringMap = theme ? { theme } : {};
  const root = {
    dataset,
    get offsetHeight() {
      flushes.push({ theme: dataset.theme, switching: "themeSwitching" in dataset });
      return 0;
    },
  };
  const nextFrame = (run: () => void) => frames.push(run);
  const runFrame = () => frames.splice(0).forEach((run) => run());
  return { root, frames, flushes, nextFrame, runFrame };
}

describe("the stored theme", () => {
  test("dark is the default: nothing stored, empty, 'dark', an unknown value or blocked storage", () => {
    expect(DEFAULT_THEME).toBe("dark");
    const storage = new MemoryStorage();
    expect(readTheme(undefined)).toBe("dark");
    expect(readTheme(storage)).toBe("dark");
    for (const value of ["", "dark", "blue", "LIGHT"]) {
      storage.setItem(THEME_KEY, value);
      expect(readTheme(storage)).toBe("dark");
    }
    expect(readTheme(throwing)).toBe("dark");
  });

  test("light only when the browser remembers light", () => {
    const storage = new MemoryStorage();
    storage.setItem(THEME_KEY, "light");
    expect(readTheme(storage)).toBe("light");
  });

  test("the choice is remembered under sb.theme, and a full or blocked store doesn't break the switch", () => {
    const storage = new MemoryStorage();
    writeTheme(storage, "light");
    expect(storage.data.get("sb.theme")).toBe("light");
    writeTheme(storage, "dark");
    expect(readTheme(storage)).toBe("dark");
    expect(() => writeTheme(throwing, "light")).not.toThrow();
    expect(() => writeTheme(undefined, "light")).not.toThrow();
  });

  test("the page's theme reads light only when <html> says light", () => {
    expect(shownTheme({ dataset: { theme: "light" } })).toBe("light");
    for (const dataset of [{ theme: "dark" }, {}, { theme: "sepia" }]) expect(shownTheme({ dataset })).toBe("dark");
  });
});

describe("applyTheme", () => {
  test("switches <html> with transitions frozen while the new colours resolve, and unfreezes them two frames later", () => {
    const f = fakeRoot("dark");
    applyTheme(f.root, "light", f.nextFrame);
    expect(f.root.dataset.theme).toBe("light");
    expect(f.flushes).toEqual([{ theme: "light", switching: true }]);
    expect("themeSwitching" in f.root.dataset).toBe(true);
    f.runFrame();
    expect("themeSwitching" in f.root.dataset).toBe(true);
    f.runFrame();
    expect("themeSwitching" in f.root.dataset).toBe(false);
    expect(f.root.dataset.theme).toBe("light");
  });

  test("asking for the theme already shown changes nothing", () => {
    const f = fakeRoot("dark");
    applyTheme(f.root, "dark", f.nextFrame);
    expect(f.flushes).toHaveLength(0);
    expect(f.frames).toHaveLength(0);
    expect("themeSwitching" in f.root.dataset).toBe(false);
  });

  test("two quick toggles end on the last theme, with transitions back on", () => {
    const f = fakeRoot("dark");
    applyTheme(f.root, "light", f.nextFrame);
    applyTheme(f.root, "dark", f.nextFrame);
    expect(f.flushes.every((x) => x.switching)).toBe(true);
    f.runFrame();
    f.runFrame();
    expect(f.root.dataset.theme).toBe("dark");
    expect("themeSwitching" in f.root.dataset).toBe(false);
  });

  test("a stored light theme applies over index.html's dark default before the first render", () => {
    const f = fakeRoot("dark");
    const storage = new MemoryStorage();
    storage.setItem(THEME_KEY, "light");
    applyTheme(f.root, readTheme(storage), f.nextFrame);
    expect(f.root.dataset.theme).toBe("light");
  });
});

describe("one theme switch in the stylesheet and page", () => {
  const css = readFileSync(join(REPO, "web", "styles.css"), "utf8");
  const html = readFileSync(join(REPO, "web", "index.html"), "utf8");
  const block = (selector: string) => css.slice(css.indexOf(`${selector} {`), css.indexOf("}", css.indexOf(`${selector} {`)));

  test("the OS preference no longer decides: no prefers-color-scheme anywhere in the stylesheet", () => {
    expect(css).not.toContain("prefers-color-scheme");
  });

  test("light tokens on :root, dark tokens under data-theme=dark, each declaring its colour scheme", () => {
    expect(block(":root")).toContain("color-scheme: light;");
    expect(block(":root")).toContain("--background: oklch(0.985 0 0);");
    const dark = block(':root[data-theme="dark"]');
    expect(dark).toContain("color-scheme: dark;");
    expect(dark).toContain("--background: oklch(0.18 0 0);");
    expect(dark).toContain("--track: oklch(0.2 0 0);");
  });

  test("Tailwind's dark: variant follows the same switch", () => {
    expect(css).toContain('@custom-variant dark (&:where([data-theme="dark"], [data-theme="dark"] *));');
  });

  test("while switching, transitions are off everywhere except the toggle's own icon cross-fade", () => {
    expect(css).toMatch(/\[data-theme-switching\] \*:not\(\[data-theme-icon\]\),\s*\[data-theme-switching\] \*::before,\s*\[data-theme-switching\] \*::after \{\s*transition: none !important;/);
  });

  test("the page ships dark, so a first visit (or a failed script) is dark", () => {
    expect(html).toContain('<html lang="en" data-theme="dark">');
    expect(html).toContain('<meta name="color-scheme" content="dark" />');
  });
});
