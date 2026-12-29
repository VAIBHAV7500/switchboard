import type { HarnessDescriptor } from "../core/harnesses";
import type { SpoolRecord } from "../core/types";
import type { sessionSkills } from "../server/skills";
import type { transcriptTimeline } from "../server/timeline";
import type { scanTranscript } from "../server/transcript";

export interface HarnessAdapter {
  /** Static capabilities and options. */
  descriptor: HarnessDescriptor;
  /** Convert a native spool record into canonical hook records. */
  normalize(rec: SpoolRecord): SpoolRecord[];
  /** How the session's process is identified. */
  identity: "pid" | "binding";
  /** Binary lookup and resume arguments. */
  launch: { binName: string; binEnvVar: string; sessionIdRe: RegExp; resumeArgs(sessionId: string): string[] };
  /** Detect dialogs that block typing. */
  terminal: { dialogRe: RegExp };
  /** Commands for live session controls. */
  controls: { rename?(name: string): string; setting?(setting: "model" | "effort", value: string): string };
  /** Transcript readers and permission reconciliation. */
  transcript?: { scan: typeof scanTranscript; timeline: typeof transcriptTimeline; skills: typeof sessionSkills; reconcile: boolean };
}
