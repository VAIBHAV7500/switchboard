import type { SessionState } from "./types";
import { oneLine } from "./text";

export const STORY_TITLE_MAX = 80;
export const SESSION_NAME_MAX = 200;

/** A name is one line and cannot contain terminal control characters. */
export function sessionName(raw: string): string {
  return raw.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, "").replace(/\s+/g, " ").trim();
}

/** A Story's title: Claude Code's title for the session (/rename first), else what it was last asked, else its folder. */
export function storyTitle(s: SessionState): string {
  const prompt = s.currentPrompt?.split("\n").find((l) => l.trim());
  return oneLine(s.customTitle || s.aiTitle || s.title || prompt || s.project || "Session", STORY_TITLE_MAX);
}

