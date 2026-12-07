/**
 * Reversible install of the Switchboard hook plugin (official `claude plugin` CLI) and the Switchboard statusline.
 * Install snapshots settings.json once. The only key Switchboard writes directly is `statusLine` (a plugin
 * can't provide one); an existing statusline is wrapped, never lost. Uninstall restores the snapshot
 * bytes when the sole remaining differences are Switchboard's own entries, else only puts `statusLine` back.
 */
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { loadOrCreateConfig } from "../core/config";
import { isRecord } from "../core/json";
import type { Env } from "../core/env";
import { appPaths, type AppPaths } from "../core/paths";

export const PLATFORM_WARNING = "Switchboard is tested on macOS only; some features (notifications, the folder picker, `open`) won't work here.";

export const MARKETPLACE = "switchboard-local";
export const PLUGIN = `sb@${MARKETPLACE}`;
const OUR_SETTINGS_ENTRIES: Array<[container: string, key: string]> = [
  ["enabledPlugins", PLUGIN],
  ["extraKnownMarketplaces", MARKETPLACE],
];

export interface CmdResult {
  code: number;
  stdout: string;
  stderr: string;
}
export type Runner = (args: string[]) => CmdResult;

export interface StepReport {
  step: string;
  ok: boolean;
  warning?: boolean;
  detail: string;
}

/** A `statusLine` settings value (`type: "command"`); other keys such as padding/refreshInterval are kept. */
export interface StatusLineSetting {
  type: "command";
  command: string;
  [key: string]: unknown;
}

export interface InstallRecord {
  installedAt: string;
  snapshotPath?: string;
  snapshotAbsent: boolean;
  marketplacePath: string;
  /** The user's own statusline that Switchboard's statusline wraps (restored on uninstall). */
  wrappedStatusLine?: StatusLineSetting;
}

export interface RestorePlan {
  action: "write-snapshot" | "delete" | "keep";
  reason: string;
}

export interface PluginStatus {
  installed: boolean;
  enabled: boolean;
  installPath?: string;
  version?: string;
}

export function definedEnv(env: Env): Record<string, string> {
  return Object.fromEntries(Object.entries(env).filter((e): e is [string, string] => e[1] !== undefined));
}

/** Runs `claude`; a missing binary is a failed command, never a throw (uninstall must still restore settings). */
export function claudeRunner(env: Env = process.env, timeout = 120_000): Runner {
  return (args) => {
    try {
      const started = Date.now();
      const r = Bun.spawnSync(["claude", ...args], { stdout: "pipe", stderr: "pipe", env: definedEnv(env), timeout });
      if (r.signalCode && Date.now() - started >= timeout) return { code: -1, stdout: r.stdout.toString(), stderr: `claude command timed out after ${timeout}ms` };
      return { code: r.exitCode ?? -1, stdout: r.stdout.toString(), stderr: r.stderr.toString() };
    } catch (e) {
      return { code: 127, stdout: "", stderr: `could not run claude: ${e instanceof Error ? e.message : String(e)}` };
    }
  };
}

export function claudeConfigDir(env: Env = process.env): string {
  return env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude");
}

export function settingsPath(env: Env = process.env): string {
  return join(claudeConfigDir(env), "settings.json");
}

export function marketplaceDir(repoRoot: string): string {
  return join(repoRoot, "plugin-marketplace");
}

/** Parse `claude plugin list --json` (an array of {id, enabled, installPath, version, ...}). */
export function pluginStatus(listJson: string): PluginStatus {
  try {
    const parsed: unknown = JSON.parse(listJson);
    const entry = (Array.isArray(parsed) ? parsed : []).find((e) => isRecord(e) && e.id === PLUGIN);
    if (!isRecord(entry)) return { installed: false, enabled: false };
    return {
      installed: true,
      enabled: entry.enabled === true,
      ...(typeof entry.installPath === "string" ? { installPath: entry.installPath } : {}),
      ...(typeof entry.version === "string" ? { version: entry.version } : {}),
    };
  } catch {
    return { installed: listJson.includes(PLUGIN), enabled: false };
  }
}

function step(name: string, r: CmdResult): StepReport {
  const text = (r.code === 0 ? r.stdout : r.stderr || r.stdout).trim();
  return { step: name, ok: r.code === 0, detail: text.split("\n").pop() ?? "" };
}

function parseObject(text: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(text);
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

export const STATUSLINE_SCRIPT = "sb-statusline.ts";

export function statusLineScript(repoRoot: string): string {
  return join(marketplaceDir(repoRoot), "sb", "scripts", STATUSLINE_SCRIPT);
}

const shellQuote = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`;

/** Claude Code runs the statusline command in a shell, so both paths are single-quoted. */
/** Run with the plugin's empty bunfig and no .env, so a session folder's own Bun config can't run code in it. */
export function statusLineCommand(repoRoot: string, bunPath: string = Bun.which("bun") ?? process.execPath): string {
  const bunfig = join(repoRoot, "plugin-marketplace", "sb", "bunfig.toml");
  return `${shellQuote(bunPath)} --no-env-file ${shellQuote(`--config=${bunfig}`)} ${shellQuote(statusLineScript(repoRoot))}`;
}

export function isOurStatusLine(value: unknown): boolean {
  if (!isRecord(value) || typeof value.command !== "string") return false;
  const command = value.command;
  return command.includes(STATUSLINE_SCRIPT);
}

/**
 * Settings text with Switchboard's statusline. A different existing statusline becomes `wrapped` (sb runs it
 * and shows its output); its padding/refreshInterval carry over so the footer looks the same. Pure.
 */
export function withStatusLine(settingsText: string | null, command: string, alreadyWrapped?: StatusLineSetting): { text: string; wrapped?: StatusLineSetting } | { error: string } {
  const settings = settingsText === null ? {} : parseObject(settingsText);
  if (!settings) return { error: "settings.json is not valid JSON; statusline not installed" };
  const current = settings.statusLine;
  let wrapped = alreadyWrapped;
  if (current !== undefined && !isOurStatusLine(current)) {
    if (!isRecord(current) || current.type !== "command" || typeof current.command !== "string") {
      return { error: "the existing statusLine is not a command statusline; left untouched" };
    }
    wrapped = current as StatusLineSetting;
  }
  const carried = Object.fromEntries(Object.entries(wrapped ?? {}).filter(([k]) => k === "padding" || k === "refreshInterval"));
  const next = { ...settings, statusLine: { type: "command", command, ...carried } };
  return { text: `${JSON.stringify(next, null, 2)}\n`, ...(wrapped ? { wrapped } : {}) };
}

/** Put the user's statusline back (or remove Switchboard's when there was none). Pure. */
export function withoutStatusLine(settings: Record<string, unknown>, wrapped?: StatusLineSetting): Record<string, unknown> {
  if (!isOurStatusLine(settings.statusLine)) return settings;
  const { statusLine: _statusLine, ...rest } = settings;
  return wrapped ? { ...settings, statusLine: wrapped } : rest;
}

/** Remove Switchboard's entries, and drop containers that became empty and did not exist before install. */
export function normalizeAfterUninstall(current: Record<string, unknown>, snapshot: Record<string, unknown>, wrapped?: StatusLineSetting): Record<string, unknown> {
  const out: Record<string, unknown> = withoutStatusLine({ ...current }, wrapped);
  for (const [container, key] of OUR_SETTINGS_ENTRIES) {
    const value = out[container];
    if (!isRecord(value)) continue;
    const rest = Object.fromEntries(Object.entries(value).filter(([k]) => k !== key));
    out[container] = rest;
    if (Object.keys(rest).length === 0 && !(container in snapshot)) delete out[container];
  }
  return out;
}

function changedKeys(a: Record<string, unknown>, b: Record<string, unknown>): string[] {
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  return [...keys].filter((k) => !Bun.deepEquals(a[k], b[k])).sort();
}

/** Decide how to restore settings.json after uninstall. Pure. */
export function restorePlan(snapshotText: string | null, currentText: string | null, wrapped?: StatusLineSetting): RestorePlan {
  if (currentText === null) {
    return { action: "keep", reason: snapshotText === null ? "no settings.json before or after" : "settings.json was removed after install; not recreating it" };
  }
  const current = parseObject(currentText);
  const snapshot = snapshotText === null ? {} : parseObject(snapshotText);
  if (!current || !snapshot) return { action: "keep", reason: "settings.json is not valid JSON; left untouched" };
  const normalized = normalizeAfterUninstall(current, snapshot, wrapped);
  if (!Bun.deepEquals(normalized, snapshot)) {
    return { action: "keep", reason: `settings changed since install (${changedKeys(normalized, snapshot).join(", ")}); left untouched` };
  }
  if (snapshotText === null) return { action: "delete", reason: "settings.json did not exist before install" };
  if (currentText === snapshotText) return { action: "keep", reason: "already identical to the pre-install file" };
  return { action: "write-snapshot", reason: "only Switchboard's entries differed; restored the original bytes" };
}

function readRecord(path: string): InstallRecord | undefined {
  if (!existsSync(path)) return undefined;
  const parsed = parseObject(readFileSync(path, "utf8"));
  return parsed && typeof parsed.snapshotAbsent === "boolean" ? (parsed as unknown as InstallRecord) : undefined;
}

function ensureSnapshot(paths: AppPaths, env: Env, repoRoot: string): StepReport {
  if (readRecord(paths.installRecord)) return { step: "settings snapshot", ok: true, detail: "kept the snapshot from the first install" };
  const settings = settingsPath(env);
  const absent = !existsSync(settings);
  mkdirSync(paths.backups, { recursive: true, mode: 0o700 });
  const snapshotPath = absent ? undefined : join(paths.backups, `settings.${new Date().toISOString().replace(/[:.]/g, "-")}.json`);
  if (snapshotPath) writeFileSync(snapshotPath, readFileSync(settings), { mode: 0o600 });
  const record: InstallRecord = {
    installedAt: new Date().toISOString(),
    snapshotAbsent: absent,
    marketplacePath: marketplaceDir(repoRoot),
    ...(snapshotPath ? { snapshotPath } : {}),
  };
  writeFileSync(paths.installRecord, JSON.stringify(record, null, 2) + "\n", { mode: 0o600 });
  return { step: "settings snapshot", ok: true, detail: snapshotPath ?? "no settings.json before install" };
}

/**
 * Write via a temp file + rename, keeping the file's mode, so a crash never leaves half a settings.json.
 * A symlinked settings.json (dotfile managers) is written through to its target, keeping the link.
 */
function writeAtomic(path: string, text: string): void {
  const target = existsSync(path) ? realpathSync(path) : path;
  const mode = existsSync(target) ? statSync(target).mode & 0o777 : 0o644;
  mkdirSync(dirname(target), { recursive: true });
  const tmp = `${target}.sb-${process.pid}.tmp`;
  writeFileSync(tmp, text, { mode });
  renameSync(tmp, target);
}

function installStatusLine(paths: AppPaths, env: Env, repoRoot: string, bunPath?: string): StepReport {
  const settings = settingsPath(env);
  const record = readRecord(paths.installRecord);
  const before = existsSync(settings) ? readFileSync(settings, "utf8") : null;
  const result = withStatusLine(before, statusLineCommand(repoRoot, bunPath), record?.wrappedStatusLine);
  if ("error" in result) return { step: "statusline", ok: false, detail: result.error };
  if (result.text !== before) writeAtomic(settings, result.text);
  if (record && result.wrapped && !Bun.deepEquals(result.wrapped, record.wrappedStatusLine)) {
    writeFileSync(paths.installRecord, `${JSON.stringify({ ...record, wrappedStatusLine: result.wrapped }, null, 2)}\n`, { mode: 0o600 });
  }
  return { step: "statusline", ok: true, detail: result.wrapped ? `sb statusline, wrapping yours (${result.wrapped.command})` : "sb statusline" };
}

function verifyInstalled(run: Runner): StepReport {
  const status = pluginStatus(run(["plugin", "list", "--json"]).stdout);
  if (!status.installed) return { step: "verify", ok: false, detail: `${PLUGIN} not found in 'claude plugin list'` };
  return { step: "verify", ok: status.enabled, detail: `${PLUGIN} ${status.version ?? ""} enabled=${status.enabled}`.replace(/\s+/g, " ") };
}

export function install(opts: { repoRoot: string; env?: Env; runner?: Runner; bunPath?: string; platform?: NodeJS.Platform; print?: (line: string) => void }): StepReport[] {
  if ((opts.platform ?? process.platform) !== "darwin") (opts.print ?? console.log)(PLATFORM_WARNING);
  const env = opts.env ?? process.env;
  const run = opts.runner ?? claudeRunner(env);
  const paths = appPaths(env);
  mkdirSync(paths.home, { recursive: true, mode: 0o700 });
  loadOrCreateConfig(paths.config, env);
  const steps = [ensureSnapshot(paths, env, opts.repoRoot)];
  // Uninstall before reinstalling so Claude Code refreshes the plugin cache.
  // Claude Code keeps the removed plugin's cached copy, so sessions already running keep their hooks.
  run(["plugin", "uninstall", PLUGIN, "--scope", "user"]);
  run(["plugin", "marketplace", "remove", MARKETPLACE]);
  steps.push(step("marketplace add", run(["plugin", "marketplace", "add", marketplaceDir(opts.repoRoot)])));
  steps.push(step("plugin install", run(["plugin", "install", PLUGIN, "--scope", "user"])));
  steps.push(verifyInstalled(run));
  steps.push(installStatusLine(paths, env, opts.repoRoot, opts.bunPath));
  return steps;
}

function restoreSettings(paths: AppPaths, env: Env): StepReport {
  const record = readRecord(paths.installRecord);
  if (!record) return { step: "settings restore", ok: true, detail: "no install record; nothing to restore" };
  const settings = settingsPath(env);
  let snapshot: string | null = null;
  try {
    snapshot = record.snapshotAbsent || !record.snapshotPath ? null : readFileSync(record.snapshotPath, "utf8");
  } catch {
    return { step: "settings restore", ok: false, detail: `snapshot missing (${record.snapshotPath}); settings.json left untouched` };
  }
  const current = existsSync(settings) ? readFileSync(settings, "utf8") : null;
  const plan = restorePlan(snapshot, current, record.wrappedStatusLine);
  if (plan.action === "write-snapshot" && snapshot !== null) writeAtomic(settings, snapshot);
  if (plan.action === "delete") rmSync(settings, { force: true });
  const statusLine = plan.action === "keep" && current !== null ? restoreStatusLineOnly(settings, current, record.wrappedStatusLine) : "";
  if (current !== null && !parseObject(current)) return { step: "settings restore", ok: false, detail: `${plan.reason}; install record retained` };
  rmSync(paths.installRecord, { force: true });
  return { step: "settings restore", ok: true, detail: `${plan.action}: ${plan.reason}${statusLine}` };
}

/** Other settings changed since install: leave them, but never leave a statusline pointing at sb. */
function restoreStatusLineOnly(path: string, text: string, wrapped?: StatusLineSetting): string {
  const settings = parseObject(text);
  if (!settings || !isOurStatusLine(settings.statusLine)) return "";
  writeAtomic(path, `${JSON.stringify(withoutStatusLine(settings, wrapped), null, 2)}\n`);
  return wrapped ? "; restored your statusline" : "; removed Switchboard's statusline";
}

export function uninstall(opts: { env?: Env; runner?: Runner } = {}): StepReport[] {
  const env = opts.env ?? process.env;
  const run = opts.runner ?? claudeRunner(env);
  const paths = appPaths(env);
  return [
    step("plugin uninstall", run(["plugin", "uninstall", PLUGIN, "--scope", "user"])),
    step("marketplace remove", run(["plugin", "marketplace", "remove", MARKETPLACE])),
    restoreSettings(paths, env),
  ];
}
