import { EFFORT_LEVELS, MODEL_ALIASES } from "./model";

export const BUILTIN_HARNESS_IDS = ["claude", "codex", "opencode", "antigravity"] as const;
/** @deprecated Use BUILTIN_HARNESS_IDS or the registry. */
export const HARNESS_IDS = BUILTIN_HARNESS_IDS;
export type HarnessId = string;
export const DEFAULT_HARNESS: HarnessId = "claude";

export interface HarnessCaps {
  input: boolean;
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
  icon?: { viewBox: string; paths: { d: string; opacity?: number; fillRule?: "evenodd" | "nonzero" }[] };
  launchable?: boolean;
}

let runtimeDescriptors = new Map<string, HarnessDescriptor>();

export function setRuntimeDescriptors(list: HarnessDescriptor[]): void {
  runtimeDescriptors = new Map(list.filter((descriptor) => !isBuiltinHarness(descriptor.id)).map((descriptor) => [descriptor.id, descriptor]));
}

export const HARNESS_DESCRIPTORS: Record<HarnessId, HarnessDescriptor> = {
  claude: {
    id: "claude",
    label: "Claude Code",
    shortLabel: "Claude",
    models: MODEL_ALIASES,
    efforts: EFFORT_LEVELS,
    caps: { input: true, rename: true, liveModel: true, liveEffort: true, mode: true, costUsd: true, transcript: true, menu: true },
  },
  codex: { id: "codex", label: "Codex", shortLabel: "Codex", models: ["gpt-6.3-astra", "gpt-6.2-sol", "gpt-6.2-astra", "gpt-6-astra", "gpt-6.1-sol", "gpt-6.1-terra", "gpt-6-sol", "gpt-6-luna", "gpt-5.6-sol", "gpt-5.6-terra", "gpt-5.6-luna", "gpt-5.5"], efforts: ["low", "medium", "high", "xhigh"], caps: { input: true, rename: false, liveModel: true, liveEffort: true, mode: false, costUsd: false, transcript: false, menu: false } },
  antigravity: { id: "antigravity", label: "Antigravity", shortLabel: "Antigravity", models: ["gemini-helium-low", "gemini-helium-medium", "gemini-helium-high", "gemini-helium-xhigh", "gemini-4-hydrogen-low", "gemini-4-hydrogen-medium", "gemini-4-hydrogen-high", "gemini-4-hydrogen-xhigh"], efforts: ["low", "medium", "high", "xhigh", "max"], caps: { input: true, rename: false, liveModel: false, liveEffort: false, mode: false, costUsd: false, transcript: false, menu: false } },
  opencode: { id: "opencode", label: "OpenCode", shortLabel: "OpenCode", models: [], efforts: [], caps: { input: true, rename: false, liveModel: false, liveEffort: false, mode: false, costUsd: true, transcript: false, menu: false } },
};

export function isValidHarnessId(v: unknown): v is string {
  return typeof v === "string" && /^[a-z][a-z0-9-]{1,31}$/.test(v);
}

export function isBuiltinHarness(v: unknown): v is string {
  return HARNESS_IDS.some((id) => id === v);
}

/** @deprecated Use isBuiltinHarness. */
export const isHarnessId = isBuiltinHarness;

export function harnessOf(x: { harness?: HarnessId } | undefined): HarnessId {
  return x?.harness ?? DEFAULT_HARNESS;
}

export function descriptorFor(x: { harness?: HarnessId } | HarnessId | undefined): HarnessDescriptor {
  const id = typeof x === "string" ? x : harnessOf(x);
  if (isBuiltinHarness(id)) return HARNESS_DESCRIPTORS[id]!;
  const runtime = runtimeDescriptors.get(id);
  if (runtime) return runtime;
  return { id, label: `${id} (unregistered)`, shortLabel: id, models: [], efforts: [], caps: { input: false, rename: false, liveModel: false, liveEffort: false, mode: false, costUsd: false, transcript: false, menu: false } };
}

export function nativeId(sessionId: string, harness?: string): string {
  const prefix = harness ? `${harness}:` : "";
  return prefix && sessionId.startsWith(prefix) ? sessionId.slice(prefix.length) : sessionId;
}
export const shortId = (sessionId: string, harness?: string): string => nativeId(sessionId, harness).slice(0, 8);
