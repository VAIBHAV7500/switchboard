import { DEFAULT_HARNESS, harnessOf, isHarnessId, type HarnessId } from "../core/harnesses";
import type { SpoolRecord } from "../core/types";
import { claudeAdapter } from "./claude";
import { codexAdapter } from "./codex";
import type { HarnessAdapter } from "./types";

import { opencodeAdapter } from "./opencode";

// timeline imports ingest, so defer reading the adapters until the modules have initialized.
export const HARNESSES: Record<HarnessId, HarnessAdapter> = { get claude() { return claudeAdapter; }, get codex() { return codexAdapter; }, opencode: opencodeAdapter };

export function adapterFor(x: { harness?: HarnessId } | HarnessId | undefined): HarnessAdapter {
  return HARNESSES[typeof x === "string" ? x : harnessOf(x)];
}

export function adapterForRecord(rec: SpoolRecord): HarnessAdapter | undefined {
  const id: unknown = rec.harness;
  return id === undefined ? HARNESSES[DEFAULT_HARNESS] : isHarnessId(id) ? HARNESSES[id] : undefined;
}

export function resolveBin(adapter: HarnessAdapter, env: Record<string, string | undefined>): string | undefined {
  return env[adapter.launch.binEnvVar] || Bun.which(adapter.launch.binName, { PATH: env.PATH ?? "" }) || undefined;
}
