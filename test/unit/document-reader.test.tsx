import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { Markdown } from "../../web/components/ui/markdown";
import { SessionArtifacts } from "../../web/components/session/SessionArtifacts";
import type { DetectedArtifact } from "../../src/core/types";
import { fetchDocument } from "../../web/lib/api";

describe("document reader", () => {
  test("document markdown only links to HTTP(S), omits images and raw HTML", () => {
    const out = renderToStaticMarkup(<Markdown variant="document" text={'[web](https://example.com) [local](../secret) [bad](javascript:alert(1)) ![image](https://example.com/image.png) <script>bad</script>'} />);
    expect(out).toContain('href="https://example.com"');
    expect(out).not.toContain('href="../secret"');
    expect(out).not.toContain("javascript:");
    expect(out).not.toContain("<img");
    expect(out).toContain("image (image not shown)");
    expect(out).toContain("<span>local</span>");
    expect(out).not.toContain("<script");
  });

  test("explicit default markdown preserves existing rendering", () => {
    const text = "## Heading\n\n[link](https://example.com) and `code`";
    expect(renderToStaticMarkup(<Markdown text={text} variant="message" />)).toBe(renderToStaticMarkup(<Markdown text={text} />));
  });

  test("readable artifacts open the reader while links and other files retain their behavior", () => {
    const items: DetectedArtifact[] = [
      { kind: "plan", value: "/tmp/plan.md", label: "plan.md", origin: "write", count: 1 },
      { kind: "file", value: "/tmp/file.md", label: "file.md", origin: "write", count: 1 },
      { kind: "file", value: "/tmp/file.pdf", label: "file.pdf", origin: "write", count: 1 },
      { kind: "pr", value: "https://github.com/a/b/pull/1", label: "PR", origin: "reply", count: 1 },
    ];
    const props = { detected: items, now: Date.now(), sessionId: "s", onReadDocument: () => {}, onCloseDocument: () => {} };
    const list = renderToStaticMarkup(<SessionArtifacts {...props} />);
    expect(list).toContain('data-read-document="/tmp/plan.md"');
    expect(list).toContain('data-read-document="/tmp/file.md"');
    expect(list).not.toContain('data-read-document="/tmp/file.pdf"');
    const pdfRow = list.match(/<li\b[^>]*>.*?<\/li>/g)?.find((row) => row.includes('/tmp/file.pdf'));
    expect(pdfRow).toBeDefined();
    expect(pdfRow?.match(/^<li[^>]*>/)?.[0]).not.toContain("hover:");
    expect(list).toContain('href="https://github.com/a/b/pull/1"');
    expect(list).toContain('lucide-book-open');
    const reader = renderToStaticMarkup(<SessionArtifacts {...props} openDocument="/tmp/plan.md" />);
    expect(reader).toContain('data-document-reader');
    expect(reader).toMatch(/<button[^>]*aria-label="Back to Artifacts"[^>]*data-document-back/);
    expect(reader).toMatch(/<h4[^>]*>plan\.md<\/h4>/);
    expect(reader).not.toContain('data-artifact-list');
    const pane = renderToStaticMarkup(<SessionArtifacts {...props} contained openDocument="/tmp/plan.md" />);
    expect(pane).toContain('data-artifact-list');
    expect(pane).not.toContain('data-document-reader');
  });

  test("encodes the session and path and distinguishes unavailable documents", async () => {
    let requested = "";
    const missing = await fetchDocument("a/b", "/tmp/a b.md", async (path) => {
      requested = path;
      return new Response('{"gone":true}', { status: 404 });
    });
    expect(requested).toBe("/api/sessions/a%2Fb/document?path=%2Ftmp%2Fa%20b.md");
    expect(missing).toEqual({ kind: "gone" });
    expect(await fetchDocument("id", "/tmp/a", async () => new Response('{"binary":true}', { status: 415 }))).toEqual({ kind: "binary" });
    expect(await fetchDocument("id", "/tmp/a", async () => new Response('{"error":"Access denied"}', { status: 403 }))).toEqual({ kind: "error", message: "Access denied" });
  });
});
