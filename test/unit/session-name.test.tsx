import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { sessionName } from "../../src/core/story";
import { EMPTY_NAME_TEXT, nameDraft, RENAME_PENDING_TEXT, renameFailedText, SessionName } from "../../web/components/session/SessionName";
import { session } from "../helpers";

const s = session({ title: "A session" });

describe("session name", () => {
  test("shows an accessible pencil only when renaming is available", () => {
    const render = (canRename: boolean, disabled = false) => renderToStaticMarkup(<SessionName session={s} layout="modal" canRename={canRename} disabled={disabled} />);
    expect(render(true)).toContain('aria-label="Rename session: A session"');
    expect(render(false)).not.toContain("data-rename-session");
    expect(render(true, true)).toMatch(/<button[^>]*disabled=""[^>]*data-rename-session/);
  });
  test("keeps the page and modal heading targets", () => {
    const page = renderToStaticMarkup(<SessionName session={s} layout="page" canRename />);
    const modal = renderToStaticMarkup(<SessionName session={s} layout="modal" canRename />);
    expect(page).toMatch(/<h1 id="session-page-title" tabindex="-1"[^>]*data-page-heading="true"/);
    expect(modal).toContain('<h2 id="panel-title"');
  });
  test("copy and untruncated prefill", () => {
    expect(renameFailedText("bad pane")).toBe("Couldn’t rename the session (bad pane). Try again.");
    expect(EMPTY_NAME_TEXT).toBe("Enter a name for the session.");
    expect(RENAME_PENDING_TEXT).toBe("Sent. The new name shows once Claude saves it.");
    expect(nameDraft(session({ customTitle: "custom", aiTitle: "AI", title: "title" }))).toBe("custom");
    expect(nameDraft(session({ aiTitle: "AI", title: "title" }))).toBe("AI");
    expect(nameDraft(session({ title: "title" }))).toBe("title");
    expect(nameDraft(session({ title: undefined }))).toBe("");
  });
  test("normalizes names without clipping", () => {
    expect(sessionName("  one\u0001\t two\nthree\u007f  ")).toBe("one two three");
    expect(sessionName(" \t\n ")).toBe("");
  });
});
