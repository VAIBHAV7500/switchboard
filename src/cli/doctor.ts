/** `sb doctor`: environment, plugin, spool, server and coverage diagnostics. */
import { createHash } from "node:crypto";
import { accessSync, constants, existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { loadOrCreateConfig } from "../core/config";
import { adapterFor, registeredHarnessIds } from "../harness/registry";
import { envVar, type Env } from "../core/env";
import { appHome, appPaths, type AppPaths } from "../core/paths";
import { createStore, migrate, openDb } from "../server/db";
import { isRecord } from "../core/json";
import {
  claudeConfigDir,
  claudeRunner,
  definedEnv,
  isOurStatusLine,
  pluginStatus,
  settingsPath,
  statusLineScript,
  type CmdResult,
  type PluginStatus,
} from "./install";
export type Level = "ok" | "warn" | "fail";

export interface DoctorCheck {
  level: Level;
  label: string;
  detail: string;
}

export interface DoctorDeps {
  env: Env;
  repoRoot: string;
  run(cmd: string[]): CmdResult;
  fetchHealth(port: number): Promise<boolean>;
  now: number;
}

const DAY_MS = 24 * 60 * 60 * 1000;
const SEMVER_RE = /^(\d+)\.(\d+)\.(\d+)$/;
const make = (level: Level) => (label: string, detail: string): DoctorCheck => ({ level, label, detail });
const ok = make("ok");
const warn = make("warn");
const fail = make("fail");

export function compareSemver(a: string, b: string): number {
  const pa = a.match(SEMVER_RE)?.slice(1).map(Number) ?? [];
  const pb = b.match(SEMVER_RE)?.slice(1).map(Number) ?? [];
  for (let i = 0; i < 3; i++) {
    const diff = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

export function newestFixtureVersion(repoRoot: string): string | undefined {
  const dir = join(repoRoot, "fixtures", "claude-code");
  if (!existsSync(dir)) return undefined;
  return readdirSync(dir).filter((d) => SEMVER_RE.test(d)).sort(compareSemver).at(-1);
}

function checkClaude(deps: DoctorDeps): DoctorCheck {
  const version = deps.run(["claude", "--version"]).stdout.match(/(\d+\.\d+\.\d+)/)?.[1];
  if (!version) return fail("claude", "claude CLI not found on PATH");
  const fixture = newestFixtureVersion(deps.repoRoot);
  if (!fixture) return warn("claude", `${version}; no contract fixtures found`);
  if (version === fixture) return ok("claude", `${version} (matches hook contract fixtures)`);
  return warn("claude", `${version}; fixtures are from ${fixture}. Re-run 'bun spike/run.ts all' to re-check the hook contract`);
}

function checkBinary(name: string, purpose: string, hint = ""): DoctorCheck {
  const path = Bun.which(name);
  return path ? ok(name, path) : warn(name, `not found (needed for ${purpose})${hint}`);
}

/** Where the data lives. */
export function checkDataFolder(env: Env): DoctorCheck {
  const home = appHome(env);
  return ok("data folder", envVar(env, "HOME") !== undefined ? `${home} (set by environment)` : home);
}

function checkPlugin(status: PluginStatus): DoctorCheck {
  if (!status.installed) return fail("plugin", "sb@switchboard-local is not installed. Run 'sb install'");
  if (!status.enabled) return warn("plugin", "sb@switchboard-local is installed but disabled. Run 'claude plugin enable sb@switchboard-local'");
  return ok("plugin", `sb@switchboard-local ${status.version ?? ""} enabled`.replace(/\s+/g, " ").trim());
}

const sha256 = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");

/** Plugin files Claude Code runs from its cache: hook registrations, the hook shim and the approval hook. */
export const PLUGIN_FILES = ["hooks/hooks.json", "bunfig.toml", "scripts/sb-hook.ts", "scripts/sb-approve.ts"];

function checkShim(status: PluginStatus, repoRoot: string): DoctorCheck {
  const installPath = status.installPath;
  if (!installPath) return warn("plugin files", "plugin not installed; nothing cached");
  const stale = PLUGIN_FILES.filter((file) => {
    const cached = join(installPath, file);
    return !existsSync(cached) || sha256(cached) !== sha256(join(repoRoot, "plugin-marketplace", "sb", file));
  });
  if (stale.length === 0) return ok("plugin files", "cached copy matches the repo (hooks, approvals)");
  return warn("plugin files", `cached copy is out of date (${stale.join(", ")}). Run 'sb install' to refresh; sessions started before 'sb install' keep the old hook until restarted`);
}

function checkSpool(paths: AppPaths, now: number): DoctorCheck {
  if (!existsSync(paths.spoolDir)) return warn("spool", `${paths.spoolDir} does not exist yet (created by the first hook event)`);
  try {
    accessSync(paths.spoolDir, constants.W_OK);
  } catch {
    return fail("spool", `${paths.spoolDir} is not writable`);
  }
  const files = readdirSync(paths.spoolDir).filter((f) => f.endsWith(".jsonl"));
  if (files.length === 0) return warn("spool", "no events recorded yet");
  const newest = Math.max(...files.map((f) => statSync(join(paths.spoolDir, f)).mtimeMs));
  return ok("spool", `last event ${Math.round((now - newest) / 1000)}s ago`);
}

async function checkServer(deps: DoctorDeps, port: number): Promise<DoctorCheck> {
  return (await deps.fetchHealth(port)) ? ok("server", `healthy on http://127.0.0.1:${port}`) : fail("server", `not reachable on port ${port}. Run 'sb start'`);
}

function recentSessionCount(paths: AppPaths, now: number): { live: number; recent: number } | undefined {
  if (!existsSync(paths.db)) return undefined;
  const db = openDb(paths.db);
  try {
    migrate(db);
    const store = createStore(db);
    const since = new Date(now - DAY_MS).toISOString();
    return { live: store.liveSessions().length, recent: store.listSessions({ all: true }).filter((s) => s.updatedAt >= since).length };
  } catch {
    return undefined;
  } finally {
    db.close();
  }
}

export function countRecentTranscripts(projectsDir: string, now: number): number {
  if (!existsSync(projectsDir)) return 0;
  let count = 0;
  for (const project of readdirSync(projectsDir)) {
    const dir = join(projectsDir, project);
    try {
      if (!statSync(dir).isDirectory()) continue;
      for (const file of readdirSync(dir)) {
        try {
          if (file.endsWith(".jsonl") && now - statSync(join(dir, file)).mtimeMs < DAY_MS) count++;
        } catch { /* Entry disappeared or is dangling. */ }
      }
    } catch { /* Project disappeared or is inaccessible. */ }
  }
  return count;
}

function checkCoverage(deps: DoctorDeps, paths: AppPaths): DoctorCheck[] {
  const counts = recentSessionCount(paths, deps.now);
  if (!counts) return [warn("sessions", "no database yet. Run 'sb start'")];
  const transcripts = countRecentTranscripts(join(claudeConfigDir(deps.env), "projects"), deps.now);
  return [
    ok("sessions", `${counts.live} live`),
    ok("coverage (24h)", `${counts.recent} sessions recorded vs ${transcripts} transcripts written`),
  ];
}

function readJson(path: string): unknown {
  try {
    return existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as unknown) : {};
  } catch {
    return undefined;
  }
}

/** Switchboard's statusline supplies cost and context; it must be the configured one and point at this checkout. */
export function checkStatusLine(env: Env, repoRoot: string, paths: AppPaths): DoctorCheck {
  const settings = readJson(settingsPath(env));
  if (settings === undefined) return warn("statusline", "settings.json is not valid JSON");
  const value = isRecord(settings) ? settings.statusLine : undefined;
  if (value === undefined) return warn("statusline", "not configured; run `sb install` to see cost and context");
  if (!isOurStatusLine(value)) return warn("statusline", "a different statusline is configured; run `sb install` to wrap it");
  const script = statusLineScript(repoRoot);
  const command = String((value as { command: unknown }).command);
  if (!command.includes(script) || !existsSync(script)) return fail("statusline", `points at a missing or different script; run \`sb install\` again (${command})`);
  const quoted = command.match(/^'((?:[^']|'\\'')*)'/);
  const executable = quoted ? quoted[1].replaceAll("'\\''", "'") : command.trimStart().split(/\s+/)[0];
  if (!executable || !(executable.includes("/") ? existsSync(executable) : Bun.which(executable))) return fail("statusline", `executable is missing; run \`sb install\` again (${executable})`);
  const record = readJson(paths.installRecord);
  const wrapped = isRecord(record) && isRecord(record.wrappedStatusLine) ? String(record.wrappedStatusLine.command) : undefined;
  return ok("statusline", wrapped ? `sb statusline, wrapping yours (${wrapped})` : "sb statusline");
}

export async function doctor(deps: DoctorDeps): Promise<DoctorCheck[]> {
  const paths = appPaths(deps.env);
  const plugins = deps.run(["claude", "plugin", "list", "--json"]).stdout;
  const status = pluginStatus(plugins);
  const { port, webApprovals } = loadOrCreateConfig(paths.config, deps.env);
  return [
    ok("bun", Bun.version),
    checkClaude(deps),
    checkBinary("tmux", "browser terminal and sb new", "; run `brew install tmux` or `sb install`"),
    checkDataFolder(deps.env),
    checkPlugin(status),
    checkStatusLine(deps.env, deps.repoRoot, paths),
    checkShim(status, deps.repoRoot),
    webApprovals
      ? ok("web approvals", "on: permission prompts can also be answered from the dashboard ('sb approvals off' to stop)")
      : ok("web approvals", "off: prompts are answered in the terminal ('sb approvals on' to answer them from the dashboard too)"),
    checkSpool(paths, deps.now),
    await checkServer(deps, port),
    ...checkCoverage(deps, paths),
  ];
}

export function realDoctorDeps(repoRoot: string, env: Env = process.env): DoctorDeps {
  const claude = claudeRunner(env);
  const versionBinaries = new Set(registeredHarnessIds().map((id) => {
    const launch = adapterFor(id).launch;
    return launch ? env[launch.binEnvVar] || launch.binName : undefined;
  }));
  return {
    env,
    repoRoot,
    run: (cmd) => {
      if (cmd[0] === "claude") return claude(cmd.slice(1));
      if (cmd.length !== 2 || cmd[1] !== "--version" || !cmd[0] || !versionBinaries.has(cmd[0])) return { code: -1, stdout: "", stderr: "unsupported" };
      try {
        const result = Bun.spawnSync(cmd, { env: definedEnv(env), stdout: "pipe", stderr: "pipe", timeout: 10_000 });
        return { code: result.exitCode ?? -1, stdout: result.stdout.toString(), stderr: result.stderr.toString() };
      } catch (error) {
        return { code: 127, stdout: "", stderr: `could not run ${cmd[0]}: ${error instanceof Error ? error.message : String(error)}` };
      }
    },
    fetchHealth: async (port) => {
      try {
        return (await fetch(`http://127.0.0.1:${port}/api/health`)).ok;
      } catch {
        return false;
      }
    },
    now: Date.now(),
  };
}

const ICONS: Record<Level, string> = { ok: "✓", warn: "!", fail: "✗" };

export function renderChecks(checks: DoctorCheck[]): string {
  return checks.map((c) => `${ICONS[c.level]} ${c.label.padEnd(15)} ${c.detail}`).join("\n");
}

export function doctorExitCode(checks: DoctorCheck[]): number {
  return checks.some((c) => c.level === "fail") ? 1 : 0;
}
