/** The parts of a markdown syntax-tree node read here (hast, as react-markdown passes it to a component). */
export interface HastNode {
  type: string;
  value?: string;
  tagName?: string;
  properties?: { className?: unknown };
  children?: HastNode[];
}

export interface CodeBlockSource {
  /** The code exactly as written in the fence. */
  text: string;
  /** The fence's language (```ts → "ts"), as written. */
  lang?: string;
}

const textOf = (n: HastNode): string => n.value ?? (n.children ?? []).map(textOf).join("");

/**
 * A fenced block's code and language, from the `pre` node react-markdown renders. The parser ends every block with
 * a newline; it's dropped, so a command pasted into a terminal doesn't run before it's read.
 */
export function codeBlockOf(pre: HastNode | undefined): CodeBlockSource {
  const code = pre?.children?.find((c) => c.type === "element" && c.tagName === "code");
  const classes = code?.properties?.className;
  const lang = (Array.isArray(classes) ? classes : [])
    .map(String)
    .find((c) => c.startsWith("language-"))
    ?.slice("language-".length);
  return { text: (pre ? textOf(code ?? pre) : "").replace(/\n$/, ""), lang: lang || undefined };
}

/** True for a ```mermaid block, whatever its case: it's drawn as a diagram. */
export const isMermaid = (lang: string | undefined): boolean => lang?.toLowerCase() === "mermaid";
