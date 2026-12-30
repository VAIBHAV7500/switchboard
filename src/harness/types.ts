import type { Env } from "../core/env";
import type { Runner, StepReport } from "../cli/install";
import type { DoctorCheck, DoctorDeps } from "../cli/doctor";
import type { HarnessDescriptor } from "../core/harnesses";
import type { SessionState, StatusSample, SpoolRecord } from "../core/types";
import type { sessionSkills } from "../server/skills";
import type { transcriptTimeline } from "../server/timeline";
import type { scanTranscript } from "../server/transcript";

/** Dependencies for harness setup and diagnostics. */
export interface SetupCtx {
  repoRoot: string;
  env: Env;
  runner?: Runner;
  print?: (line: string) => void;
  doctorDeps?: DoctorDeps;
}

export interface HarnessAdapter {
  /** Static capabilities and options. */
  descriptor: HarnessDescriptor;
  /** Convert a native spool record into canonical hook records. */
  normalize(rec: SpoolRecord): SpoolRecord[];
  /** Whether missing prompt IDs are inferred from the active turn. */
  stampsPromptId?: boolean;
  /** sb-hook's ppid is the agent process; keep it instead of resolving from the pane. */
  trustedHookPid?: boolean;
  canonicalTool?(name: string, input: unknown): { toolName: string; toolInput: unknown };
  /** "transition": leaving needs_approval settles a request that may be answered in the terminal while its hook waits.
   * "hook": only the hook's ended record, session end, or expiry settles it. */
  approvalSettle: "transition" | "hook";
  /** How the session's process is identified. */
  identity: "pid" | "binding";
  /** Binary lookup and resume arguments. */
  launch?: { resume?: boolean; binName: string; binEnvVar: string; sessionIdRe: RegExp; resumeArgs(sessionId: string): string[]; args(opts: { model?: string; effort?: string }): string[] };
  /** Detect dialogs that block typing. */
  terminal?: { dialogRe: RegExp };
  /** Commands for live session controls. */
  controls?: { rename?(name: string): string; setting?(setting: "model" | "effort", value: string, currentModel?: string): string };
  /** Read cumulative session usage, when available. */
  usage?: { read(session: SessionState): StatusSample | undefined };
  /** Install and diagnose harness integration. */
  setup: { detect(env: Env): { installed: boolean; version?: string }; install(ctx: SetupCtx): StepReport[]; uninstall(ctx: SetupCtx): StepReport[]; doctor(ctx: SetupCtx): DoctorCheck[] | Promise<DoctorCheck[]> };
  /** Transcript readers and permission reconciliation. */
  transcript?: { scan: typeof scanTranscript; timeline: typeof transcriptTimeline; skills: typeof sessionSkills; reconcile: boolean };
}
