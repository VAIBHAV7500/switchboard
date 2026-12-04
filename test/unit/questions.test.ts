import { describe, expect, test } from "bun:test";
import { answersError, composeAnswer, questionsOf } from "../../src/core/questions";

const Q = { question: "Pick one", header: "Pick", multiSelect: false, options: [{ label: "A", description: "first" }, { label: "B" }] };

describe("questionsOf", () => {
  test("reads well-formed questions; multiSelect defaults to false; empty header/description dropped", () => {
    expect(questionsOf({ questions: [Q, { question: "More?", header: "", options: [{ label: "X", description: "" }] }] })).toEqual([
      { question: "Pick one", header: "Pick", multiSelect: false, options: [{ label: "A", description: "first" }, { label: "B" }] },
      { question: "More?", multiSelect: false, options: [{ label: "X" }] },
    ]);
  });

  test("anything malformed is undefined", () => {
    for (const input of [null, "x", {}, { questions: [] }, { questions: "x" }, { questions: [{ options: [] }] }, { questions: [{ question: "", options: [] }] }, { questions: [{ question: "Q" }] }, { questions: [{ question: "Q", options: [{ label: "" }] }] }, { questions: [{ question: "Q", options: ["A"] }] }]) {
      expect(questionsOf(input)).toBeUndefined();
    }
  });
});

describe("answersError", () => {
  const qs = questionsOf({ questions: [Q, { ...Q, question: "Second" }] }) ?? [];
  test("one non-blank answer per question, up to 1000 characters, typed answers allowed", () => {
    expect(answersError(qs, ["A", "anything I typed"])).toBeUndefined();
    expect(answersError(qs, ["A", "x".repeat(1000)])).toBeUndefined();
  });
  test("wrong shape, count, blank, too long, non-string, duplicate questions", () => {
    expect(answersError(qs, "A")).toContain("list of 2");
    expect(answersError(qs, ["A"])).toContain("list of 2");
    expect(answersError(qs, ["A", ""])).toContain("question 2");
    expect(answersError(qs, ["  ", "B"])).toContain("question 1");
    expect(answersError(qs, ["A", "x".repeat(1001)])).toContain("longer than 1000");
    expect(answersError(qs, ["A", 1])).toContain("question 2");
    expect(answersError(questionsOf({ questions: [Q, Q] }) ?? [], ["A", "B"])).toContain("same text");
  });
});

describe("composeAnswer", () => {
  test("picks then the trimmed typed answer, joined as Claude does", () => {
    expect(composeAnswer(["A"])).toBe("A");
    expect(composeAnswer(["A", "B"], "  mine ")).toBe("A, B, mine");
    expect(composeAnswer([], "mine")).toBe("mine");
    expect(composeAnswer([], "   ")).toBe("");
  });
});
