import { HARNESS_DESCRIPTORS } from "../../core/harnesses";
import type { HarnessAdapter } from "../types";
import { detectCodex, doctorCodex, installCodex, uninstallCodex } from "./install";
import { canonicalCodexTool, normalizeCodex } from "./normalize";
import { readCodexUsage } from "./usage";

export const codexAdapter: HarnessAdapter = {
  descriptor: HARNESS_DESCRIPTORS.codex,
  normalize: normalizeCodex,
  canonicalTool: canonicalCodexTool,
  identity: "pid",
  approvalSettle: "hook",
  launch: {
    binName: "codex",
    binEnvVar: "SWITCHBOARD_CODEX_BIN",
    sessionIdRe: /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
    resumeArgs: (id) => ["resume", id],
    args: ({ model, effort }) => ["--no-daemon", ...(model ? ["-m", model] : []), ...(effort ? ["-c", `model_reasoning_effort=${effort}`] : [])],
  },
  setup: { detect: (env) => ({ installed: detectCodex(env) }), install: installCodex, uninstall: uninstallCodex, doctor: doctorCodex },
  terminal: { dialogRe: /trust this folder\?|would you like to (?:run the following|make the following edits|send input to terminal|grant these permissions)|›\s*1\. Yes, proceed/i },
  controls: { setting: (setting, value, currentModel) => setting === "model" ? `/model ${value}` : `/model${currentModel ? ` ${currentModel}` : ""} --reasoning=${value}` },
  usage: { read: readCodexUsage },
};
