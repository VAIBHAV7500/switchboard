import { HARNESS_DESCRIPTORS } from "../../core/harnesses";
import { sessionSkills } from "../../server/skills";
import { transcriptTimeline } from "../../server/timeline";
import { scanTranscript } from "../../server/transcript";
import type { HarnessAdapter } from "../types";

export const claudeAdapter: HarnessAdapter = {
  descriptor: HARNESS_DESCRIPTORS.claude,
  normalize: (rec) => [rec],
  identity: "pid",
  launch: {
    binName: "claude",
    binEnvVar: "SWITCHBOARD_CLAUDE_BIN",
    sessionIdRe: /^[0-9a-f-]{8,64}$/i,
    resumeArgs: (id) => ["--resume", id],
  },
  terminal: { dialogRe: /Do you want to proceed\?|trust this folder|❯\s*\d+\.\s|Esc to cancel/i },
  controls: { rename: (name) => `/rename ${name}`, setting: (setting, value) => `/${setting} ${value}` },
  transcript: { scan: scanTranscript, timeline: transcriptTimeline, skills: sessionSkills, reconcile: true },
};
