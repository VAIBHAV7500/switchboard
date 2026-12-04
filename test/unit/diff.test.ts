import { describe, expect, test } from "bun:test";
import { editDiff, lineDiff, parsePatch, type DiffLine } from "../../web/lib/diff";

/** Lines as "+text", "-text" or " text", with the new-file line number when there is one: compact to compare. */
const show = (lines: DiffLine[]) => lines.map((l) => `${l.line ?? ""}${{ add: "+", del: "-", ctx: " " }[l.type]}${l.text}`);

// The edit from GroupDialog.tsx: one tag swapped around an unchanged line.
const OLD = '            <p role="alert" className="text-sm font-medium" data-group-error>\n              {serverError}\n            </p>';
const NEW = '            <ErrorText role="alert" className="text-sm" data-group-error>\n              {serverError}\n            </ErrorText>';

describe("parsePatch: the patch kept as a file edit's output", () => {
  test("reads hunk lines as context, removed and added; numbers are lines of the edited file, removed lines have none", () => {
    const diff = parsePatch(["@@ -139,5 +139,5 @@", "           </Choices>", "-            <p>", "+            <ErrorText>", "               {serverError}", "-            </p>", "+            </ErrorText>"].join("\n"));
    expect(show(diff!.hunks[0]!)).toEqual(["139           </Choices>", "-            <p>", "140+            <ErrorText>", "141               {serverError}", "-            </p>", "142+            </ErrorText>"]);
    expect(diff!.note).toBeUndefined();
  });

  test("each hunk starts counting from its own header", () => {
    const diff = parsePatch("@@ -1,2 +1,2 @@\n-a\n+b\n c\n@@ -40 +40,2 @@\n x\n+y");
    expect(diff!.hunks.map(show)).toEqual([
      ["-a", "1+b", "2 c"],
      ["40 x", "41+y"],
    ]);
  });

  test("a new file is all added lines from line 1", () => {
    expect(show(parsePatch("@@ -0,0 +1,2 @@\n+one\n+two")!.hunks[0]!)).toEqual(["1+one", "2+two"]);
  });

  test("'No newline at end of file' and blank rows are not lines of the change; an empty line of the file is", () => {
    expect(show(parsePatch("@@ -1 +1 @@\n-a\n\\ No newline at end of file\n+a\n \n")!.hunks[0]!)).toEqual(["-a", "1+a", "2 "]);
  });

  test("the note that the stored output was cut is kept, after the lines before it", () => {
    const diff = parsePatch("@@ -1,3 +1,3 @@\n a\n-b\n+B\n… (cut at 4000 characters)");
    expect(show(diff!.hunks[0]!)).toEqual(["1 a", "-b", "2+B"]);
    expect(diff!.note).toBe("… (cut at 4000 characters)");
  });

  test("text that isn't a patch is not one: no output, plain text, the JSON stored before patches were kept", () => {
    for (const text of [undefined, "", "plain output", '{\n  "filePath": "/a.ts",\n  "oldString": "x"', " @@ -1 +1 @@", "@@ nope @@"]) expect(parsePatch(text)).toBeUndefined();
  });
});

describe("lineDiff: an edit's old and new strings", () => {
  test("an unchanged line between changes stays as context; each change reads removed, then added", () => {
    expect(show(lineDiff(OLD, NEW))).toEqual([
      '-            <p role="alert" className="text-sm font-medium" data-group-error>',
      '+            <ErrorText role="alert" className="text-sm" data-group-error>',
      "               {serverError}",
      "-            </p>",
      "+            </ErrorText>",
    ]);
  });

  test("a replaced block is all its removals before all its additions", () => {
    expect(show(lineDiff("x\ny", "p\nq"))).toEqual(["-x", "-y", "+p", "+q"]);
  });

  test("the same text is all context; nothing before is all added; nothing after is all removed", () => {
    expect(show(lineDiff("a\nb", "a\nb"))).toEqual([" a", " b"]);
    expect(show(lineDiff("", "a\nb"))).toEqual(["+a", "+b"]);
    expect(show(lineDiff("a", ""))).toEqual(["-a"]);
    expect(lineDiff("", "")).toEqual([]);
  });

  test("past the size limit, all old lines removed then all new lines added: every line still shown, none lost", () => {
    const many = (prefix: string) => Array.from({ length: 300 }, (_, i) => `${prefix}${i}`).join("\n");
    const lines = lineDiff(many("old"), many("new"));
    expect(lines).toHaveLength(600);
    expect(lines.slice(0, 300).every((l) => l.type === "del")).toBe(true);
    expect(lines.slice(300).every((l) => l.type === "add")).toBe(true);
  });
});

describe("editDiff: what an edit asks for, before (or without) its patch", () => {
  test("Edit: its old and new strings as one hunk, without line numbers", () => {
    const diff = editDiff("Edit", { file_path: "/a.ts", old_string: OLD, new_string: NEW, replace_all: false });
    expect(diff!.hunks).toHaveLength(1);
    expect(diff!.hunks[0]!.some((l) => l.line !== undefined)).toBe(false);
    expect(show(diff!.hunks[0]!)).toEqual(show(lineDiff(OLD, NEW)));
  });

  test("MultiEdit: one hunk per edit, skipping any edit without both strings", () => {
    const diff = editDiff("MultiEdit", { file_path: "/a.ts", edits: [{ old_string: "a", new_string: "b" }, "junk", { old_string: "c" }, { old_string: "", new_string: "d" }] });
    expect(diff!.hunks.map(show)).toEqual([["-a", "+b"], ["+d"]]);
  });

  test("nothing for other tools, for input that isn't an edit, or for an edit that changes nothing", () => {
    expect(editDiff("Write", { file_path: "/a", content: "x" })).toBeUndefined();
    expect(editDiff("Bash", { command: "ls" })).toBeUndefined();
    expect(editDiff("Edit", undefined)).toBeUndefined();
    expect(editDiff("Edit", "old → new")).toBeUndefined();
    expect(editDiff("Edit", { file_path: "/a", old_string: "x" })).toBeUndefined();
    expect(editDiff("Edit", { old_string: "", new_string: "" })).toBeUndefined();
    expect(editDiff("MultiEdit", { edits: "none" })).toBeUndefined();
  });
});
