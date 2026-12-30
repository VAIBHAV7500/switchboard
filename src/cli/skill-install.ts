import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { Env } from "../core/env";
import { claudeConfigDir, type StepReport } from "./install";

const name = "switchboard-onboard";
const marker = ".switchboard-managed";

function targets(env: Env): string[] {
  const home = resolve(env.HOME || homedir());
  const claude = resolve(claudeConfigDir({ ...env, CLAUDE_CONFIG_DIR: env.CLAUDE_CONFIG_DIR || join(home, ".claude") }));
  const codingHome = resolve(env.CODEX_HOME || join(home, ".codex"));
  const agents = join(home, ".agents");
  return [...new Set([
    ...(existsSync(claude) ? [join(claude, "skills")] : []),
    ...(existsSync(codingHome) ? [join(codingHome, "skills")] : []),
    ...(existsSync(agents) || existsSync(join(home, ".config/opencode")) ? [join(agents, "skills")] : []),
  ])];
}

function present(path: string): boolean {
  try { lstatSync(path); return true; } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

function managed(path: string): boolean {
  return present(path) && lstatSync(path).isDirectory() && existsSync(join(path, marker));
}

export function installSkill(repoRoot: string, env: Env): StepReport {
  const paths: string[] = [];
  const warnings: string[] = [];
  const errors: string[] = [];
  const dirs = targets(env);
  for (const dir of dirs) {
    const dest = join(dir, name);
    let temp: string | undefined;
    let backup: string | undefined;
    try {
      if (present(dest) && !managed(dest)) {
        warnings.push(`${dest} exists and is not managed by Switchboard`);
        continue;
      }
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      temp = mkdtempSync(join(dir, ".switchboard-skill-"));
      const copy = join(temp, name);
      cpSync(join(repoRoot, "skills", name), copy, { recursive: true });
      writeFileSync(join(copy, marker), `Installed by Switchboard from ${resolve(repoRoot)}. This copy is managed by Switchboard.\n`);
      if (present(dest)) {
        backup = join(temp, "previous");
        renameSync(dest, backup);
      }
      try { renameSync(copy, dest); } catch (error) {
        if (backup) { renameSync(backup, dest); backup = undefined; }
        throw error;
      }
      paths.push(dest);
    } catch (error) {
      errors.push(`${dest}: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      if (temp && (!backup || present(dest))) rmSync(temp, { recursive: true, force: true });
    }
  }
  return { step: "onboarding skill", ok: errors.length === 0, ...(warnings.length || !dirs.length ? { warning: true } : {}), detail: [...paths, ...warnings, ...errors].join("; ") || "no agent homes found" };
}

export function uninstallSkill(env: Env): StepReport {
  const removed: string[] = [];
  const errors: string[] = [];
  for (const dir of targets(env)) {
    const dest = join(dir, name);
    try {
      if (managed(dest)) { rmSync(dest, { recursive: true }); removed.push(dest); }
    } catch (error) { errors.push(`${dest}: ${error instanceof Error ? error.message : String(error)}`); }
  }
  return { step: "onboarding skill", ok: errors.length === 0, detail: [...removed, ...errors].join("; ") || "no managed copies found" };
}
