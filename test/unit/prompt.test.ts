import { describe, expect, test } from "bun:test";
import { promptParts, promptTitle } from "../../web/lib/prompt";

describe("prompt display", () => {
  test("handles transcript blocks with attributes on closing tags", () => {
    const prompt = '\n\n<pasted_content id="1638">\nline one\nline two\n</pasted_content id="1638">';
    expect(promptTitle(prompt)).toBe("[Pasted text +2 lines]");
    expect(promptParts(prompt)).toEqual([{ type: "text", text: "\n\n" }, { type: "paste", text: "line one\nline two", lines: 2 }]);
    expect(promptTitle('<system-reminder id="1">secret</system-reminder id="1">visible')).toBe("visible");
    expect(promptParts('<task-notification id="1"><summary>Finished work</summary></task-notification id="1">')).toEqual([{ type: "text", text: "Background task: Finished work" }]);
  });
  test("keeps surrounding text and separates multiple pastes", () => {
    const prompt = 'Before <pasted_content name="a">one\ntwo\nthree</pasted_content> between <pasted_content>x</pasted_content> after';
    expect(promptParts(prompt)).toEqual([
      { type: "text", text: "Before " }, { type: "paste", text: "one\ntwo\nthree", lines: 3 },
      { type: "text", text: " between " }, { type: "paste", text: "x", lines: 1 }, { type: "text", text: " after" },
    ]);
    expect(promptTitle(prompt)).toBe("Before [Pasted text +3 lines] between [Pasted text +1 lines] after");
  });
  test("removes reminders and summarizes background notifications", () => {
    expect(promptTitle("  hello <system-reminder>secret</system-reminder>  world\n")).toBe("hello world");
    expect(promptParts("<task-notification><status>completed</status><summary>Finished work</summary></task-notification>")).toEqual([{ type: "text", text: "Background task: Finished work" }]);
    expect(promptTitle("<task-notification><status>failed</status></task-notification>")).toBe("Background task failed");
  });
  test("removes only one boundary newline from pasted text before counting lines", () => {
    const prompt = '<pasted_content id="1">\na\nb\n</pasted_content>';
    expect(promptParts(prompt)).toEqual([{ type: "paste", text: "a\nb", lines: 2 }]);
    expect(promptTitle(prompt)).toBe("[Pasted text +2 lines]");
    expect(promptParts("<pasted_content>\n\na\n\n</pasted_content>")).toEqual([{ type: "paste", text: "\na\n", lines: 3 }]);
    expect(promptParts("<pasted_content>\n</pasted_content>")).toEqual([{ type: "paste", text: "", lines: 0 }]);
  });
  test("leaves unclosed tags as text and handles empty prompts and pastes", () => {
    expect(promptTitle("start <pasted_content>unfinished")).toBe("start <pasted_content>unfinished");
    expect(promptParts("<system-reminder>unfinished")).toEqual([{ type: "text", text: "<system-reminder>unfinished" }]);
    expect(promptParts("")).toEqual([]);
    expect(promptParts("<pasted_content></pasted_content>")).toEqual([{ type: "paste", text: "", lines: 0 }]);
  });
});
