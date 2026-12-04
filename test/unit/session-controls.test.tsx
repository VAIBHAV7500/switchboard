import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { ModeSelect } from "../../web/components/ModeSelect";
import { PromptComposer, composerInputProps, attachButtonProps, remainingDraft } from "../../web/components/session/PromptComposer";

describe("controls while an approval is pending", () => {
  test("explains why sending and changing mode are unavailable", () => {
    const composer = renderToStaticMarkup(<PromptComposer sessionId="s" blocked />);
    expect(composer).toContain("Answer the prompt first.");
    expect(composer).toMatch(/<button[^>]*disabled=""[^>]*aria-label="Send message"/);
    const mode = renderToStaticMarkup(<ModeSelect sessionId="s" mode="default" title="session" disabled />);
    expect(mode).toContain("Answer the prompt first.");
    expect(mode).toMatch(/<select[^>]*disabled=""/);
  });
});


test("sending keeps the message field focusable and preserves a changed draft", () => {
  const markup = renderToStaticMarkup(<textarea {...composerInputProps(true)} defaultValue="hello" />);
  expect(markup).toContain('readOnly=""');
  expect(markup).toContain('aria-disabled="true"');
  expect(markup).not.toMatch(/\sdisabled=/);
  let picked = 0;
  const attach = attachButtonProps(true, () => picked++);
  expect(renderToStaticMarkup(<button {...attach}>Attach</button>)).toContain('aria-disabled="true"');
  attach.onClick();
  expect(picked).toBe(0);
  attachButtonProps(false, () => picked++).onClick();
  expect(picked).toBe(1);
  expect(remainingDraft("hello again", "hello")).toBe("hello again");
  expect(remainingDraft("hello", "hello")).toBe("");
});
