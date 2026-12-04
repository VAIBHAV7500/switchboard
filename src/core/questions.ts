/**
 * AskUserQuestion, answered from the dashboard. The answers go to the waiting hook by position; the hook
 * pairs them with its own (unshortened) question text as `updatedInput.answers`, which Claude takes as the
 * user's answers (verified against Claude Code 2.1.326).
 */
import { isRecord } from "./json";

export const QUESTION_TOOL = "AskUserQuestion";
/** One answer's limit; the hook enforces the same. */
export const ANSWER_MAX = 1000;
/** How Claude's own dialog joins several picks. */
export const MULTI_SEPARATOR = ", ";

export interface QuestionOption {
  label: string;
  description?: string;
}

export interface Question {
  question: string;
  header?: string;
  multiSelect: boolean;
  options: QuestionOption[];
}

function toOption(v: unknown): QuestionOption | undefined {
  if (!isRecord(v) || typeof v.label !== "string" || v.label === "") return undefined;
  return typeof v.description === "string" && v.description !== "" ? { label: v.label, description: v.description } : { label: v.label };
}

/** The questions in an AskUserQuestion input, or undefined if it isn't a well-formed one. */
export function questionsOf(input: unknown): Question[] | undefined {
  if (!isRecord(input) || !Array.isArray(input.questions) || input.questions.length === 0) return undefined;
  const out: Question[] = [];
  for (const q of input.questions) {
    if (!isRecord(q) || typeof q.question !== "string" || q.question === "" || !Array.isArray(q.options)) return undefined;
    const options = q.options.map(toOption);
    if (options.some((o) => !o)) return undefined;
    out.push({ question: q.question, ...(typeof q.header === "string" && q.header !== "" ? { header: q.header } : {}), multiSelect: q.multiSelect === true, options: options as QuestionOption[] });
  }
  return out;
}

/** Why these answers can't go to these questions, or undefined if they can. */
export function answersError(questions: Question[], answers: unknown): string | undefined {
  if (new Set(questions.map((q) => q.question)).size !== questions.length) return "two questions have the same text; answer them in the terminal";
  if (!Array.isArray(answers) || answers.length !== questions.length) return `answers must be a list of ${questions.length}`;
  for (const [i, a] of answers.entries()) {
    if (typeof a !== "string" || a.trim() === "") return `question ${i + 1} has no answer`;
    if (a.length > ANSWER_MAX) return `question ${i + 1}'s answer is longer than ${ANSWER_MAX} characters`;
  }
  return undefined;
}

/** One question's answer as Claude's own dialog gives it: the picks, then any typed answer, joined. */
export function composeAnswer(picked: readonly string[], other = ""): string {
  const typed = other.trim();
  return [...picked, ...(typed ? [typed] : [])].join(MULTI_SEPARATOR);
}
