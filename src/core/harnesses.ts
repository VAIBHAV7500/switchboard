import { EFFORT_LEVELS, MODEL_ALIASES } from "./model";

export const HARNESS_IDS = ["claude", "codex", "opencode"] as const;
export type HarnessId = (typeof HARNESS_IDS)[number];
export const DEFAULT_HARNESS: HarnessId = "claude";

export interface HarnessCaps {
  rename: boolean;
  liveModel: boolean;
  liveEffort: boolean;
  mode: boolean;
  costUsd: boolean;
  transcript: boolean;
  menu: boolean;
}

export interface HarnessDescriptor {
  id: HarnessId;
  label: string;
  shortLabel: string;
  models: readonly string[];
  efforts: readonly string[];
  caps: HarnessCaps;
}

export const HARNESS_DESCRIPTORS: Record<HarnessId, HarnessDescriptor> = {
  claude: {
    id: "claude",
    label: "Claude Code",
    shortLabel: "Claude",
    models: MODEL_ALIASES,
    efforts: EFFORT_LEVELS,
    caps: { rename: true, liveModel: true, liveEffort: true, mode: true, costUsd: true, transcript: true, menu: true },
  },
  codex: { id: "codex", label: "Codex", shortLabel: "Codex", models: ["gpt-6.3-astra", "gpt-6.2-sol", "gpt-6.2-astra", "gpt-6-astra", "gpt-6.1-sol", "gpt-6.1-terra", "gpt-6-sol", "gpt-6-luna", "gpt-5.6-sol", "gpt-5.6-terra", "gpt-5.6-luna", "gpt-5.5"], efforts: ["low", "medium", "high", "xhigh"], caps: { rename: false, liveModel: true, liveEffort: true, mode: false, costUsd: false, transcript: false, menu: false } },
  opencode: { id: "opencode", label: "OpenCode", shortLabel: "OpenCode", models: [], efforts: [], caps: { rename: false, liveModel: false, liveEffort: false, mode: false, costUsd: true, transcript: false, menu: false } },
};

export function isHarnessId(v: unknown): v is HarnessId {
  return HARNESS_IDS.some((id) => id === v);
}

export function harnessOf(x: { harness?: HarnessId } | undefined): HarnessId {
  return x?.harness ?? DEFAULT_HARNESS;
}

export function descriptorFor(x: { harness?: HarnessId } | undefined): HarnessDescriptor {
  return HARNESS_DESCRIPTORS[harnessOf(x)];
}
