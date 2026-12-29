import { describe, expect, test } from "bun:test";
import { createRef } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { FolderCombobox } from "../../web/components/FolderCombobox";
import { initialHarness, NewSessionDialog } from "../../web/components/NewSessionDialog";
const folders = [{ dir: "~/alpha", name: "alpha", lastUsed: "2025-01-01T00:00:00Z" }];
const render = (value: string, initialDir = "") => renderToStaticMarkup(<FolderCombobox value={value} onChange={() => {}} folders={folders} inputRef={createRef<HTMLInputElement>()} initialDir={initialDir} />);
describe("folder combobox markup", () => {
  test("labels and links the expanded list, options and hint", () => {
    const html = render("");
    expect(html).toContain('role="combobox"'); expect(html).toContain('aria-expanded="true"');
    expect(html).toContain('aria-autocomplete="list"'); expect(html).toContain('role="listbox"');
    expect(html).toContain('role="option"'); expect(html).toContain("Pick a recent folder");
    expect(html).toMatch(/aria-controls="([^"]+)"[\s\S]*id="\1"/);
  });
  test("shows no match and starts closed for an initial folder", () => {
    expect(render("nomatch")).toContain("No recent folder matches”".replace("matches”", "matches “") + "nomatch”");
    expect(render("~/alpha", "~/alpha")).toContain('aria-expanded="false"');
  });
  test("no matches are plain text without listbox relationships", () => {
    const html = render("nomatch");
    expect(html).toContain('aria-expanded="false"');
    expect(html).not.toContain('aria-controls=');
    expect(html).not.toContain('role="listbox"');
    expect(html).toContain('aria-live="polite"');
  });
  test("folder precedes name and receives autofocus", () => {
    const html = renderToStaticMarkup(<NewSessionDialog onCancel={() => {}} onSubmit={async () => undefined} />);
    expect(html.indexOf('id="new-dir"')).toBeLessThan(html.indexOf('id="new-name"'));
    expect(html).toMatch(/id="new-dir"[^>]*data-autofocus/);
  });
});

describe("default coding agent", () => {
  test("uses the preferred installed agent and falls back to an installed agent", () => {
    const items = [{ id: "claude" as const, installed: true }, { id: "codex" as const, installed: true }];
    expect(initialHarness("codex", items)).toBe("codex");
    expect(initialHarness("opencode", [...items].reverse())).toBe("claude");
    expect(initialHarness("opencode", [{ id: "codex", installed: true }])).toBe("codex");
    expect(initialHarness("codex", [])).toBe("codex");
  });
});
