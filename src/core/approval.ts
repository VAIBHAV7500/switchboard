import { QUESTION_TOOL } from "./questions";

/** Maximum characters in feedback attached to a denial. */
export const DENY_NOTE_MAX = 2000;
export const PERMISSION_RULES_MAX = 8;
export const PERMISSION_TOOL_NAME_MAX = 200;
export const PERMISSION_RULE_CONTENT_MAX = 1000;
export const PERMISSION_SUGGESTIONS_MAX = 4;

/** Optional approval details shared by dashboard and chat. */
export interface DecideOptions {
  message?: string;
  suggestion?: number;
  mode?: "default" | "acceptEdits";
}

/** Whether a waiting approval can accept a denial note. */
export function noteProblem(approval: { toolName: string; caps?: readonly string[] }, purpose: "plan_note" | "deny_note"): string | undefined {
  if (!approval.caps?.includes("deny_message") || approval.toolName === QUESTION_TOOL || (purpose === "plan_note") !== (approval.toolName === "ExitPlanMode")) return "That request cannot take a note.";
}
