import { DEFAULT_HARNESS, HARNESS_DESCRIPTORS, harnessOf, isHarnessId, type HarnessId } from "../core/harnesses";
import type { SpoolRecord } from "../core/types";
import { claudeAdapter } from "./claude";
import { codexAdapter } from "./codex";
import type { HarnessAdapter } from "./types";

/** OpenCode records are recognised but intentionally ignored until its adapter is implemented. */
const opencodeAdapter: HarnessAdapter = {
  descriptor: HARNESS_DESCRIPTORS.opencode,
  normalize: () => [], identity: "binding", approvalSettle: "hook",
  launch: { binName: "opencode", binEnvVar: "SWITCHBOARD_OPENCODE_BIN", sessionIdRe: /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/, resumeArgs: (id) => ["-s", id], args: () => [] },
  terminal: { dialogRe: /$a/ }, controls: {},
  setup: { detect: () => ({ installed: false }), install: () => [], uninstall: () => [{ step: "opencode hooks", ok: true, detail: "Not installed" }], doctor: () => [] },
};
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
