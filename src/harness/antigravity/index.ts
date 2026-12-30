import { HARNESS_DESCRIPTORS } from "../../core/harnesses";
import type { HarnessAdapter } from "../types";
import { detectAntigravity, doctorAntigravity, installAntigravity, uninstallAntigravity } from "./install";
import { canonicalAntigravityTool, normalizeAntigravity } from "./normalize";

export const antigravityAdapter = {
  descriptor: HARNESS_DESCRIPTORS.antigravity!,
  normalize: normalizeAntigravity,
  canonicalTool: canonicalAntigravityTool,
  identity: "pid",
  approvalSettle: "transition",
  stampsPromptId: true,
  trustedHookPid: true,
  launch: {
    resume: true,
    binName: "agy",
    binEnvVar: "SWITCHBOARD_ANTIGRAVITY_BIN",
    sessionIdRe: /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
    resumeArgs: (id) => ["--conversation", id],
    args: ({ model, effort }) => ["--no-server", ...(model ? ["--model", model] : []), ...(effort ? ["--effort", effort] : [])],
  },
  terminal: { dialogRe: /Do you trust the contents of this project\?|Yes, I trust this folder|Run this command\?|Allow access to this (?:file|URL)\?|Allow calling this tool\?|Yes, (?:allow once|grant permission|allow tool call|accept this change)/i },
  controls: {},
  setup: { detect: (env) => ({ installed: detectAntigravity(env) }), install: installAntigravity, uninstall: uninstallAntigravity, doctor: doctorAntigravity },
} satisfies HarnessAdapter;
