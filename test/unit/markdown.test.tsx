import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { Markdown } from "../../web/components/ui/markdown";

const html = (text: string) => renderToStaticMarkup(<Markdown text={text} />);

describe("Markdown in turns", () => {
  test("renders emphasis, inline code, lists and headings", () => {
    const out = html("## Plan\n\n**Bold** and `code`\n\n- one\n- two");
    expect(out).toContain("<h2>Plan</h2>");
    expect(out).toContain("<strong>Bold</strong>");
    expect(out).toContain("<code>code</code>");
    expect(out).toContain("<li>one</li>");
  });

  test("renders fenced code blocks and GFM tables", () => {
    const out = html("```ts\nconst a = 1;\n```\n\n| a | b |\n|---|---|\n| 1 | 2 |");
    expect(out).toContain("<pre");
    expect(out).toContain("const a = 1;");
    expect(out).toContain("<table>");
  });

  test("links open in a new tab safely", () => {
    expect(html("[x](https://example.com)")).toContain('rel="noreferrer noopener"');
    // react-markdown's syntax-tree prop must not reach the DOM as node="[object Object]".
    expect(html("[x](https://example.com)")).not.toContain("node=");
  });

  test("never renders raw HTML from the transcript", () => {
    const out = html('<img src=x onerror="alert(1)"><script>alert(1)</script>');
    expect(out).not.toContain("<img");
    expect(out).not.toContain("<script");
  });

  test("plain text and empty input are safe", () => {
    expect(html("just words")).toContain("<p>just words</p>");
    expect(() => html("")).not.toThrow();
  });
});
