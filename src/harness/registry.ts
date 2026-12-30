import { BUILTIN_HARNESS_IDS, DEFAULT_HARNESS, descriptorFor, harnessOf, isBuiltinHarness, isValidHarnessId, setRuntimeDescriptors, type HarnessId } from "../core/harnesses";
import type { SpoolRecord } from "../core/types";
import { antigravityAdapter } from "./antigravity";
import { claudeAdapter } from "./claude";
import { codexAdapter } from "./codex";
import { opencodeAdapter } from "./opencode";
import type { HarnessAdapter } from "./types";
import { canonicalNormalize } from "./manifest/canonical";
import { loadManifests } from "./manifest/load";
export { manifestSignature } from "./manifest/load";

// timeline imports ingest, so defer reading the adapters until the modules have initialized.
export const HARNESSES: Record<HarnessId, HarnessAdapter> = { get claude() { return claudeAdapter; }, get codex() { return codexAdapter; }, opencode: opencodeAdapter, antigravity: antigravityAdapter };
export interface RegistrySnapshot { adapters: Record<string, HarnessAdapter>; errors: { file: string; errors: string[] }[] }
let current: RegistrySnapshot = { adapters: {}, errors: [] };

/** Load manifests without mutating the active registry. */
export function loadRegistry(home: string): RegistrySnapshot {
  const { adapters, errors } = loadManifests(home);
  return { adapters: Object.fromEntries(adapters.map(adapter => [adapter.descriptor.id, adapter])), errors };
}
export function reloadRegistry(home: string): RegistrySnapshot["errors"] {
  current = loadRegistry(home);
  setRuntimeDescriptors(Object.values(current.adapters).map(adapter => adapter.descriptor));
  return current.errors;
}
export const registeredHarnessIds = (): string[] => [...BUILTIN_HARNESS_IDS, ...Object.keys(current.adapters)];
export function isRegisteredHarness(id: unknown): id is string { return isBuiltinHarness(id) || (typeof id === "string" && Object.hasOwn(current.adapters, id)); }
export function isManifestHarness(id: unknown): id is string { return isValidHarnessId(id) && !isBuiltinHarness(id); }

export function adapterFor(x: { harness?: HarnessId } | HarnessId | undefined): HarnessAdapter {
  const id = typeof x === "string" ? x : harnessOf(x);
  if (isBuiltinHarness(id)) return HARNESSES[id]!;
  if (Object.hasOwn(current.adapters, id)) return current.adapters[id]!;
  const descriptor = descriptorFor(id);
  return { descriptor: { ...descriptor, label: `${id} (unregistered)` }, identity: "pid", approvalSettle: "transition", stampsPromptId: true, normalize: canonicalNormalize(id), setup: { detect: () => ({ installed: false }), install: () => [], uninstall: () => [], doctor: () => [] } };
}

export function adapterForRecord(rec: SpoolRecord): HarnessAdapter | undefined {
  const id: unknown = rec.harness;
  return id === undefined ? HARNESSES[DEFAULT_HARNESS] : isValidHarnessId(id) ? adapterFor(id) : undefined;
}

export function resolveBin(adapter: HarnessAdapter, env: Record<string, string | undefined>): string | undefined {
  const launch = adapter.launch;
  return launch ? env[launch.binEnvVar] || Bun.which(launch.binName, { PATH: env.PATH ?? "" }) || undefined : undefined;
}
