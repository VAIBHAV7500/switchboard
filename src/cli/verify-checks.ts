import type { SessionState } from "../core/types";
import type { TimelineEvent } from "../server/timeline";

export interface VerifyCheck {
  id: "session" | "prompt" | "tool" | "reply" | "ended";
  label: string;
  ok: boolean;
  hint: string;
}

export interface VerifyCheckInput {
  session: SessionState | undefined;
  events: TimelineEvent[];
  harness: string;
  startedAt: string;
  nonce: string;
  waitingObserved: boolean;
}

/** Evaluate the recorded lifecycle of one verification session. */
export function verifyChecks({ session, events, harness, startedAt, nonce, waitingObserved }: VerifyCheckInput): VerifyCheck[] {
  const sessionOk = !!session && session.harness === harness && Number.isFinite(Date.parse(startedAt)) && Number.isFinite(Date.parse(session.startedAt)) &&
    Date.parse(session.startedAt) >= Date.parse(startedAt);
  const prompts = events.filter((e) => e.event === "UserPromptSubmit" && typeof e.payload.prompt === "string" &&
    nonce.length > 0 && e.payload.prompt.includes(nonce) && typeof e.payload.prompt_id === "string" && e.payload.prompt_id.length > 0);
  const promptIds = new Set(prompts.map((e) => e.payload.prompt_id));
  const toolPromptIds = new Set(events.filter((pre, i) => pre.event === "PreToolUse" && pre.payload.tool_name === "Bash" &&
    promptIds.has(pre.payload.prompt_id) && typeof pre.payload.tool_use_id === "string" && pre.payload.tool_use_id.length > 0 &&
    events.slice(i + 1).some((post) => post.event === "PostToolUse" && post.payload.tool_name === "Bash" &&
      post.payload.prompt_id === pre.payload.prompt_id && post.payload.tool_use_id === pre.payload.tool_use_id &&
      typeof post.payload.tool_output === "string" && post.payload.tool_output.includes(nonce))).map((pre) => pre.payload.prompt_id));
  const toolOk = toolPromptIds.size > 0;
  const replyOk = waitingObserved && events.some((e) => e.event === "Stop" && toolPromptIds.has(e.payload.prompt_id) &&
    e.payload.last_assistant_message === `${nonce}-DONE`);
  const endedOk = session?.status === "ended" && events.some((e) => e.event === "SessionEnd");
  return [
    { id: "session", label: "Session registered", ok: sessionOk, hint: "Expected the registered harness and a session started at or after the verification start time." },
    { id: "prompt", label: "Prompt captured", ok: prompts.length > 0, hint: "Emit a UserPromptSubmit hook with the nonce in prompt and a prompt_id." },
    { id: "tool", label: "Bash tool captured", ok: toolOk, hint: "Emit Bash PreToolUse and PostToolUse hooks with the same prompt_id and tool_use_id; include the nonce in the tool output." },
    { id: "reply", label: "Reply and waiting status captured", ok: replyOk, hint: "Emit Stop for the same prompt with last_assistant_message exactly nonce-DONE, and observe waiting_for_input." },
    { id: "ended", label: "Session ended", ok: endedOk, hint: "Emit SessionEnd to close the session and confirm its status is ended." },
  ];
}
