import type { HarnessAdapter } from "../types";
import type { HarnessManifest } from "./schema";
import { expandArgs, expandResume } from "./schema";
import { canonicalNormalize } from "./canonical";

export function manifestAdapter(manifest: HarnessManifest): HarnessAdapter {
  const launch = manifest.launch;
  const descriptor = {
    id: manifest.id, label: manifest.label, shortLabel: manifest.shortLabel,
    launchable: !!launch, models: manifest.models ?? [], efforts: manifest.efforts ?? [],
    ...(manifest.icon ? { icon: manifest.icon } : {}),
    caps: { input: false, rename: false, liveModel: false, liveEffort: false, mode: false, costUsd: false, transcript: false, menu: false },
  };
  const binEnvVar = launch?.binEnvVar ?? `SB_${manifest.id.toUpperCase().replace(/-/g, "_")}_BIN`;
  const detectBin = (env: Record<string, string | undefined>) => launch ? env[binEnvVar] || Bun.which(launch.bin, { PATH: env.PATH ?? "" }) || undefined : undefined;
  return {
    descriptor, normalize: canonicalNormalize(manifest.id), stampsPromptId: true, identity: "pid", approvalSettle: "transition",
    ...(launch ? { launch: {
      binName: launch.bin, binEnvVar: binEnvVar,
      sessionIdRe: /^[A-Za-z0-9._-]{1,128}$/, resume: !!launch.resumeArgs,
      args: (opts: { model?: string; effort?: string }) => expandArgs(manifest, opts),
      resumeArgs: (id: string) => expandResume(manifest, id),
    } } : {}),
    setup: {
      detect: (env) => ({ installed: !!detectBin(env) }),
      install: () => [], uninstall: () => [], doctor: (ctx) => { const bin = detectBin(ctx.env); return [{ level: bin ? "ok" : "warn", label: manifest.id, detail: bin ?? "binary not found" }]; },
    },
  };
}
