import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { REPO } from "../helpers";

/**
 * The colour system's contract, read from web/styles.css and measured (WCAG 2 contrast from OKLCH, both themes):
 * text pairs reach 4.5:1, field outlines and the focus ring 3:1, focus borrows neither status accent, and every
 * value is inside sRGB so it renders (and measures) the same on any display.
 */
const css = readFileSync(join(REPO, "web", "styles.css"), "utf8");
const block = (selector: string): Record<string, string> => {
  const start = css.indexOf(`${selector} {`);
  const body = css.slice(start, css.indexOf("}", start));
  return Object.fromEntries([...body.matchAll(/--([a-z-]+):\s*([^;]+);/g)].map((m) => [m[1] as string, (m[2] as string).trim()]));
};
const light = block(":root");
const THEMES = { light, dark: { ...light, ...block(':root[data-theme="dark"]') } };
type Theme = keyof typeof THEMES;
type Oklch = [number, number, number];

function token(theme: Theme, name: string): Oklch {
  let value = THEMES[theme][name];
  for (let i = 0; value?.startsWith("var(") && i < 5; i++) value = THEMES[theme][value.slice(6, -1)];
  const m = value?.match(/^oklch\(([\d.]+) ([\d.]+) ([\d.]+)\)$/);
  if (!m) throw new Error(`--${name} (${theme}) is not an oklch() value: ${value}`);
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

function linearSrgb([L, C, h]: Oklch): Oklch {
  const a = C * Math.cos((h * Math.PI) / 180);
  const b = C * Math.sin((h * Math.PI) / 180);
  const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s = (L - 0.0894841775 * a - 1.291485548 * b) ** 3;
  return [4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s, -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s, -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s];
}
const luminance = (c: Oklch) => {
  const [r, g, b] = linearSrgb(c).map((v) => Math.min(1, Math.max(0, v)));
  return 0.2126 * (r as number) + 0.7152 * (g as number) + 0.0722 * (b as number);
};
const contrast = (theme: Theme, fg: string, bg: string) => {
  const [hi, lo] = [luminance(token(theme, fg)), luminance(token(theme, bg))].sort((x, y) => y - x) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
};

describe("colour tokens (web/styles.css), measured in both themes", () => {
  const themes: Theme[] = ["light", "dark"];

  test("every colour is inside sRGB, so no display has to guess (clip) it", () => {
    for (const theme of themes) {
      for (const name of Object.keys(THEMES[theme]).filter((n) => n !== "ring")) {
        const outside = linearSrgb(token(theme, name)).some((v) => v < -1e-4 || v > 1 + 1e-4);
        expect({ theme, name, outside }).toEqual({ theme, name, outside: false });
      }
    }
  });

  test("text reaches 4.5:1 on every surface it sits on", () => {
    const TEXT: [string, string][] = [
      ["foreground", "background"],
      ["card-foreground", "card"],
      ["muted-foreground", "background"],
      ["muted-foreground", "card"],
      ["muted-foreground", "muted"],
      ["muted-foreground", "track"],
      ["attention-foreground", "attention"],
      ["attention-soft-foreground", "attention-soft"],
      ["attention-soft-foreground", "card"],
      ["attention-soft-foreground", "background"],
      ["active-foreground", "active"],
      ["active-soft-foreground", "active-soft"],
      ["active-soft-foreground", "card"],
    ];
    for (const theme of themes) for (const [fg, bg] of TEXT) expect({ theme, fg, bg, ok: contrast(theme, fg, bg) >= 4.5 }).toEqual({ theme, fg, bg, ok: true });
  });

  test("a field's or select's outline reaches 3:1 against the card and the page", () => {
    for (const theme of themes) for (const bg of ["card", "background"]) expect({ theme, bg, ok: contrast(theme, "input", bg) >= 3 }).toEqual({ theme, bg, ok: true });
  });

  test("the focus ring reaches 3:1 and is neutral: it never wears a status accent's hue", () => {
    for (const theme of themes) {
      for (const bg of ["card", "background"]) expect(contrast(theme, "ring", bg)).toBeGreaterThanOrEqual(3);
      const [, chroma, hue] = token(theme, "ring");
      for (const accent of ["attention", "active"]) {
        const apart = Math.min(Math.abs(hue - token(theme, accent)[2]), 360 - Math.abs(hue - token(theme, accent)[2]));
        expect({ theme, accent, distinct: chroma < 0.02 || apart >= 15 }).toEqual({ theme, accent, distinct: true });
      }
    }
  });
});

describe("components use each colour only in its role", () => {
  const files = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(join(dir, e.name)) : e.name.endsWith(".tsx") ? [join(dir, e.name)] : []));
  const sources = files(join(REPO, "web", "components")).map((path) => ({ path: path.slice(REPO.length + 1), text: readFileSync(path, "utf8") }));

  test("the solid accents are fills, never text: text uses the -soft-foreground tokens", () => {
    const misuse = sources.flatMap(({ path, text }) => [...text.matchAll(/\btext-(attention|active)(?![-\w])/g)].map((m) => `${path}: ${m[0]}`));
    expect(misuse).toEqual([]);
  });

  test("focus is drawn with an outline (kept by forced colors), never a box-shadow ring that forced colors removes", () => {
    const shadowFocus = sources.filter(({ text }) => /focus-visible:ring-/.test(text)).map(({ path }) => path);
    expect(shadowFocus).toEqual([]);
  });
});
