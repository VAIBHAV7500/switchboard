import type { Theme } from "./theme";

type Mermaid = (typeof import("mermaid"))["default"];

/** Mermaid's theme for each dashboard theme: neutral greys in light (the dashboard's own palette), its dark one in dark. */
export const MERMAID_THEME = { light: "neutral", dark: "dark" } as const satisfies Record<Theme, string>;

/**
 * Settings a diagram's own `%%{init}%%` or front matter can't change: mermaid's defaults, plus how labels are drawn.
 * `flowchart` is listed whole because some renderers read `flowchart.htmlLabels` rather than `htmlLabels`.
 */
export const LOCKED_SETTINGS = ["secure", "securityLevel", "startOnLoad", "maxTextSize", "suppressErrorRendering", "maxEdges", "htmlLabels", "flowchart"];

let loading: Promise<Mermaid> | undefined;
let drawn = 0;

/** Mermaid is large, so it's fetched (as its own chunks; see src/server/ui.ts) only when the first diagram is drawn. */
function load(): Promise<Mermaid> {
  loading ??= import("mermaid").then(
    (m) => m.default,
    (e: unknown) => {
      loading = undefined; // a later diagram may try again
      throw e;
    },
  );
  return loading;
}

/**
 * Draws a mermaid diagram as SVG markup. Labels are SVG text, never parsed as HTML: with HTML labels, mermaid puts a
 * label's markup in the page to measure it before it sanitises anything (an `<img onerror>` there was stopped only by
 * the CSP). `strict` turns off click handlers and sanitises the SVG (DOMPurify) before it's returned; a diagram can't
 * change either (LOCKED_SETTINGS). `sandbox` would isolate it further, but its data: iframe is blocked by the CSP.
 * Rejects on a syntax error, or when mermaid can't be fetched.
 */
export async function drawMermaid(source: string, theme: Theme): Promise<string> {
  const mermaid = await load();
  mermaid.initialize({
    startOnLoad: false,
    securityLevel: "strict",
    suppressErrorRendering: true,
    htmlLabels: false,
    flowchart: { htmlLabels: false },
    secure: LOCKED_SETTINGS,
    theme: MERMAID_THEME[theme],
  });
  const { svg } = await mermaid.render(`sb-mermaid-${++drawn}`, source);
  return svg;
}
