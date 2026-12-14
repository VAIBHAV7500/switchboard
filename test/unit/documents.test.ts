import { expect, test } from "bun:test";
import { documentFormat } from "../../src/core/documents";

test("document formats are selected by extension", () => {
  for (const path of ["a.md", "a.MDX", "a.markdown"]) expect(documentFormat(path)).toBe("markdown");
  for (const path of ["a.txt", "a.html", "a.csv", "a.rst", "a.adoc"]) expect(documentFormat(path)).toBe("text");
  for (const path of ["a.pdf", "a.ts", "README"]) expect(documentFormat(path)).toBeUndefined();
});
