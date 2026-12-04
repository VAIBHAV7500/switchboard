import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { ToolInput, ToolOutput, Excerpt } from "../../web/components/session/ToolView";
import { Markdown } from "../../web/components/ui/markdown";
import { useShownTheme } from "../../web/hooks/useShownTheme";
import { copyMessage, copyText } from "../../web/lib/clipboard";
import { codeBlockOf, isMermaid, type CodeBlockSource } from "../../web/lib/code-block";
import { LOCKED_SETTINGS, MERMAID_THEME } from "../../web/lib/mermaid";
import { matchesText } from "../../web/lib/tool-view";

/** The Copy buttons in some markup, by what each is named ("Copy the …"). */
const copyButtons = (html: string) => [...html.matchAll(/aria-label="Copy the ([^"]*)"/g)].map((m) => m[1]);
const md = (text: string) => renderToStaticMarkup(<Markdown text={text} />);

/** Each fenced block's source as the real markdown pipeline hands it to the `pre` component. */
function blocksOf(markdown: string): CodeBlockSource[] {
  const seen: CodeBlockSource[] = [];
  renderToStaticMarkup(
    <ReactMarkdown remarkPlugins={[remarkGfm]} components={{ pre: ({ node }) => (seen.push(codeBlockOf(node)), null) }}>
      {markdown}
    </ReactMarkdown>,
  );
  return seen;
}

describe("copyText: copies, or says why it couldn't", () => {
  test("hands the exact text to the clipboard and reports it copied", async () => {
    const written: string[] = [];
    expect(await copyText("git status\n  -s", { writeText: async (t) => void written.push(t) })).toBe("copied");
    expect(written).toEqual(["git status\n  -s"]);
  });

  test("with no Clipboard API (a page that isn't a secure context), it's unavailable", async () => {
    expect(await copyText("x", undefined)).toBe("unavailable");
  });

  test("a refusal, rejected or thrown, is a failure and never an exception", async () => {
    expect(await copyText("x", { writeText: () => Promise.reject(new Error("denied")) })).toBe("failed");
    expect(
      await copyText("x", {
        writeText: () => {
          throw new Error("denied");
        },
      }),
    ).toBe("failed");
  });

  test("each result has words for screen readers; a failure says how to copy by hand; nothing before a click", () => {
    expect(copyMessage("copied", "command")).toBe("Copied the command.");
    expect(copyMessage("unavailable", "command")).toBe("Copying isn't available here; select the command instead.");
    expect(copyMessage("failed", "command")).toBe("Couldn't copy the command; select it instead.");
    expect(copyMessage(undefined, "command")).toBe("");
  });
});

describe("codeBlockOf: a fenced block's code exactly as written, and its language", () => {
  test("keeps indentation and blank lines inside; drops only the newline the parser adds at the end", () => {
    expect(blocksOf("```ts\nif (a) {\n\n  b();\n}\n```")).toEqual([{ text: "if (a) {\n\n  b();\n}", lang: "ts" }]);
  });

  test("a block that ends in a blank line keeps it", () => {
    expect(blocksOf("```\na\n\n```")).toEqual([{ text: "a\n", lang: undefined }]);
  });

  test("no language, an empty fence, and an indented block are all blocks without one", () => {
    expect(blocksOf("```\nplain\n```")).toEqual([{ text: "plain", lang: undefined }]);
    expect(blocksOf("```sh\n```")).toEqual([{ text: "", lang: "sh" }]);
    expect(blocksOf("Para\n\n    indented code")).toEqual([{ text: "indented code", lang: undefined }]);
  });

  test("the language is the info string's first word; the rest is ignored", () => {
    expect(blocksOf("```mermaid title=Flow\ngraph TD\n```")).toEqual([{ text: "graph TD", lang: "mermaid" }]);
  });

  test("markup-looking code is text, character for character", () => {
    expect(blocksOf('```html\n<script>alert("x")</script>\n```')).toEqual([{ text: '<script>alert("x")</script>', lang: "html" }]);
  });

  test("with no node there's nothing to copy", () => {
    expect(codeBlockOf(undefined)).toEqual({ text: "", lang: undefined });
  });

  test("mermaid is recognised whatever its case; nothing else is", () => {
    expect(isMermaid("mermaid")).toBe(true);
    expect(isMermaid("Mermaid")).toBe(true);
    expect(isMermaid("ts")).toBe(false);
    expect(isMermaid(undefined)).toBe(false);
  });
});

describe("Markdown: every code block has Copy", () => {
  test("a fenced block shows its language and a Copy button named for it", () => {
    const html = md("Run this:\n\n```bash\nbun test\n```");
    expect(copyButtons(html)).toEqual(["bash code"]);
    expect(html).toContain('data-code-block="bash"');
    expect(html).toMatch(/<span[^>]*>bash<\/span>/);
    expect(html).toContain("bun test");
  });

  test("a block without a language is still copyable, as plain code", () => {
    expect(copyButtons(md("```\nnpm i\n```"))).toEqual(["code"]);
  });

  test("each block gets its own button; inline code gets none", () => {
    const html = md("Use `bun test` or:\n\n```ts\na()\n```\n\n```py\nb()\n```");
    expect(copyButtons(html)).toEqual(["ts code", "py code"]);
    expect(html).toContain("<code>bun test</code>");
  });

  test("code that looks like markup is escaped, never rendered", () => {
    const html = md("```html\n<img src=x onerror=alert(1)>\n```");
    expect(html).not.toContain("<img");
    expect(html).toContain("&lt;img src=x onerror=alert(1)&gt;");
  });

  test("the Copy button is a real button, not a submit, so it never submits a form it sits in", () => {
    expect(md("```\nx\n```")).toMatch(/<button type="button"[^>]*data-copy-button="code"/);
  });
});

describe("Mermaid blocks: copyable at once, drawn once mermaid loads", () => {
  test("before drawing (and without JavaScript), the source shows as code, with Copy", () => {
    const html = md("```mermaid\ngraph TD\n  A-->B\n```");
    expect(html).toContain('data-mermaid="code"');
    expect(html).toContain("A--&gt;B");
    expect(copyButtons(html)).toEqual(["mermaid code"]);
  });

  test("Show code appears only once there is a diagram to switch from", () => {
    expect(md("```mermaid\ngraph TD\n```")).not.toContain("data-mermaid-toggle");
  });

  test("a ```Mermaid block counts too", () => {
    expect(md("```Mermaid\ngraph TD\n```")).toContain("data-mermaid=");
  });

  test("a diagram can't loosen security or turn HTML labels back on (mermaid's own locks, plus the labels')", () => {
    for (const key of ["secure", "securityLevel", "startOnLoad", "maxTextSize", "suppressErrorRendering", "maxEdges", "htmlLabels", "flowchart"]) expect(LOCKED_SETTINGS).toContain(key);
  });

  test("diagrams follow the dashboard's theme", () => {
    expect(MERMAID_THEME).toEqual({ light: "neutral", dark: "dark" });
  });

  test("the theme is the default (dark) when there's no page to read it from", () => {
    function Probe() {
      return <span>{useShownTheme()}</span>;
    }
    expect(renderToStaticMarkup(<Probe />)).toBe("<span>dark</span>");
  });
});

describe("Activity tab: the boxes that hold code have Copy", () => {
  test("a command", () => {
    expect(copyButtons(renderToStaticMarkup(<ToolInput view={{ type: "command", command: "git status", description: "Status" }} />))).toEqual(["command"]);
  });

  test("printed output, an error, a stored command: each button is named by its box's label", () => {
    expect(copyButtons(renderToStaticMarkup(<ToolOutput view={{ type: "text", text: "On branch main" }} />))).toEqual(["output"]);
    expect(copyButtons(renderToStaticMarkup(<Excerpt label="Error" text="ENOENT" tone="error" />))).toEqual(["error"]);
    expect(copyButtons(renderToStaticMarkup(<Excerpt label="Command" text="make" />))).toEqual(["command"]);
    expect(copyButtons(renderToStaticMarkup(<Excerpt label="Why it was blocked" what="reason" text="Denied by hook" />))).toEqual(["reason"]);
  });

  test("a file's lines, only when some were kept", () => {
    expect(copyButtons(renderToStaticMarkup(<ToolOutput view={{ type: "lines", from: 1, lines: ["a", "b"], count: 2 }} />))).toEqual(["lines"]);
    expect(copyButtons(renderToStaticMarkup(<ToolOutput view={{ type: "lines", from: 1, lines: [], count: 0 }} />))).toEqual([]);
  });

  test("search matches, only when there are some", () => {
    const lines = [[{ text: "a.ts:1:", hit: false }, { text: "foo", hit: true }, { text: "()", hit: false }]];
    expect(copyButtons(renderToStaticMarkup(<ToolOutput view={{ type: "matches", lines }} />))).toEqual(["matches"]);
    expect(copyButtons(renderToStaticMarkup(<ToolOutput view={{ type: "matches", lines: [] }} />))).toEqual([]);
  });

  test("a long field value; short ones beside their key stay as they are", () => {
    const fields = [
      { key: "query", value: "SELECT 1\nFROM t", block: true },
      { key: "limit", value: "10", block: false },
    ];
    expect(copyButtons(renderToStaticMarkup(<ToolInput view={{ type: "fields", fields }} />))).toEqual(["query"]);
  });

  test("a path or a query isn't code in a box, so it gets no button", () => {
    expect(copyButtons(renderToStaticMarkup(<ToolInput view={{ type: "file", path: "/p/a.ts" }} />))).toEqual([]);
    expect(copyButtons(renderToStaticMarkup(<ToolInput view={{ type: "query", query: "bun docs", options: [] }} />))).toEqual([]);
  });
});

describe("matchesText: matches as the tool printed them", () => {
  test("joins each line's runs, highlighted or not, and the lines with newlines", () => {
    const lines = [
      [{ text: "a.ts:1:", hit: false }, { text: "foo", hit: true }, { text: "()", hit: false }],
      [{ text: "b.ts:9:", hit: false }, { text: "foo", hit: true }],
    ];
    expect(matchesText(lines)).toBe("a.ts:1:foo()\nb.ts:9:foo");
  });

  test("no lines, no text", () => {
    expect(matchesText([])).toBe("");
  });
});
