import { HARNESS_DESCRIPTORS } from "../../core/harnesses";
import type { HarnessAdapter } from "../types";
import { normalizeOpenCode } from "./normalize";
import { detectOpenCode, installOpenCode, uninstallOpenCode, doctorOpenCode } from "./install";

export const opencodeAdapter = {
  descriptor: HARNESS_DESCRIPTORS.opencode,
  normalize: normalizeOpenCode,
  identity: "binding",
  approvalSettle: "hook",
  launch: { binName: "opencode", binEnvVar: "SWITCHBOARD_OPENCODE_BIN", sessionIdRe: /^ses_[A-Za-z0-9_-]{1,124}$/, resumeArgs: (id) => ["-s", id], args: () => [] },
  terminal: { dialogRe: /^\s*(?:△\s*)?(?:Permission required|Reject permission)\s*$/im },
  controls: {},
  setup: { detect: (env) => ({ installed: detectOpenCode(env) }), install: installOpenCode, uninstall: uninstallOpenCode, doctor: doctorOpenCode },
} satisfies HarnessAdapter;
