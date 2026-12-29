import { EFFORT_LEVELS, MODEL_ALIASES } from "./model";

export const HARNESS_IDS = ["claude"] as const;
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
  models: readonly string[];
  efforts: readonly string[];
  caps: HarnessCaps;
}

export const HARNESS_DESCRIPTORS: Record<HarnessId, HarnessDescriptor> = {
  claude: {
    id: "claude",
    label: "Claude Code",
    models: MODEL_ALIASES,
    efforts: EFFORT_LEVELS,
    caps: { rename: true, liveModel: true, liveEffort: true, mode: true, costUsd: true, transcript: true, menu: true },
  },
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
