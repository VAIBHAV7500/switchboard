import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { isRecord } from "../../core/json";
import { appPaths } from "../../core/paths";
import type { Env } from "../../core/env";
import type { StepReport } from "../../cli/install";
import type { DoctorCheck } from "../../cli/doctor";
import type { SetupCtx } from "../types";

export const antigravityHooksPath = (env: Env): string => join(env.HOME || homedir(), ".gemini", "config", "hooks.json");
export const detectAntigravity = (env: Env): boolean => !!Bun.which(env.SWITCHBOARD_ANTIGRAVITY_BIN || "agy", { PATH: env.PATH });
const snapshotPath = (env: Env) => join(appPaths(env).backups, "antigravity-hooks.json");
const quote = (value: string) => `'${value.replace(/'/g, "'\\''")}'`;
const errorText = (error: unknown) => error instanceof Error ? error.message : String(error);
const report = (ok: boolean, detail: string): StepReport[] => [{ step: "antigravity hooks", ok, detail }];
const hookValue = (root: string) => {
  const base = join(root, "plugin-marketplace", "sb");
  const h = { type: "command", command: `exec bun --no-env-file --config=${quote(join(base, "bunfig.toml"))} ${quote(join(base, "scripts", "sb-hook.ts"))} --harness antigravity`, timeout: 10 };
  return { SessionStart: [h], PreInvocation: [h], PreToolUse: [{ matcher: "*", hooks: [h] }], PostToolUse: [{ matcher: "*", hooks: [h] }], Stop: [h] };
};
function readObject(path: string): { original: string | null; parsed: Record<string, unknown> } {
  const original = existsSync(path) ? readFileSync(path, "utf8") : null;
  const parsed: unknown = original === null ? {} : JSON.parse(original);
  if (!isRecord(parsed)) throw new Error("hooks.json must contain an object");
  return { original, parsed };
}
function ours(value: unknown): boolean {
  if (!isRecord(value)) return false;
  const handlers: unknown[] = [];
  for (const entries of Object.values(value)) {
    if (!Array.isArray(entries) || !entries.length) return false;
    for (const entry of entries) {
      if (!isRecord(entry)) return false;
      if (Array.isArray(entry.hooks)) handlers.push(...entry.hooks);
      else handlers.push(entry);
    }
  }
  return handlers.length > 0 && handlers.every(h => isRecord(h) && typeof h.command === "string" && /(?:^|\/)sb-hook\.ts['"\s]/.test(h.command) && /--harness(?:=|\s+)antigravity(?:\s|$)/.test(h.command));
}
function atomic(path: string, text: string, mode?: number): void {
  mkdirSync(dirname(path), { recursive: true });
  const target = existsSync(path) ? realpathSync(path) : path;
  const permissions = existsSync(target) ? statSync(target).mode & 0o777 : mode;
  const temp = `${target}.${crypto.randomUUID()}.tmp`;
  try { writeFileSync(temp, text, { mode: permissions }); if (permissions !== undefined) chmodSync(temp, permissions); renameSync(temp, target); } finally { rmSync(temp, { force: true }); }
}
interface Snapshot { path: string; original: string | null; installed: string }
function readSnapshot(path: string, target: string): Snapshot {
  const saved: unknown = JSON.parse(readFileSync(path, "utf8"));
  if (!isRecord(saved) || saved.path !== target || !(saved.original === null || typeof saved.original === "string") || typeof saved.installed !== "string") throw new Error("Invalid Switchboard snapshot");
  return { path: target, original: saved.original, installed: saved.installed };
}
export function installAntigravity(ctx: SetupCtx): StepReport[] {
  try {
    const path = antigravityHooksPath(ctx.env), snapshot = snapshotPath(ctx.env);
    const { original, parsed } = readObject(path);
    if (Object.hasOwn(parsed, "switchboard") && !ours(parsed.switchboard)) throw new Error("Conflicting switchboard hook; file unchanged");
    const saved = existsSync(snapshot) ? readSnapshot(snapshot, path) : undefined;
    const installed = `${JSON.stringify({ ...parsed, switchboard: hookValue(ctx.repoRoot) }, null, 2)}\n`;
    const previousSnapshot = existsSync(snapshot) ? readFileSync(snapshot, "utf8") : null;
    atomic(snapshot, JSON.stringify({ path, original: saved ? saved.original : original, installed }), 0o600);
    try { atomic(path, installed); } catch (error) {
      if (previousSnapshot === null) rmSync(snapshot, { force: true }); else atomic(snapshot, previousSnapshot, 0o600);
      throw error;
    }
    return report(true, "Installed");
  } catch (e) { return report(false, errorText(e)); }
}
export function uninstallAntigravity(ctx: SetupCtx): StepReport[] {
  try {
    const path = antigravityHooksPath(ctx.env), snapshot = snapshotPath(ctx.env);
    if (!existsSync(snapshot)) return report(true, "Not installed");
    const saved = readSnapshot(snapshot, path);
    if (!existsSync(path)) throw new Error("hooks.json is missing; snapshot retained");
    const { original: current, parsed } = readObject(path);
    const installed: unknown = JSON.parse(saved.installed);
    if (!isRecord(installed) || !isDeepStrictEqual(parsed.switchboard, installed.switchboard)) throw new Error("Conflicting switchboard hook; snapshot retained");
    if (current === saved.installed) {
      if (saved.original === null) rmSync(path); else atomic(path, saved.original);
    } else {
      delete parsed.switchboard;
      if (!Object.keys(parsed).length && saved.original === null) rmSync(path); else atomic(path, `${JSON.stringify(parsed, null, 2)}\n`);
    }
    rmSync(snapshot);
    return report(true, "Restored hooks.json");
  } catch (e) { return report(false, errorText(e)); }
}
export async function doctorAntigravity(ctx: SetupCtx): Promise<DoctorCheck[]> {
  let version: string | undefined;
  try {
    const cmd = [ctx.env.SWITCHBOARD_ANTIGRAVITY_BIN || "agy", "--version"];
    const result = ctx.doctorDeps?.run(cmd) ?? Bun.spawnSync(cmd, { env: Object.fromEntries(Object.entries(ctx.env).filter((entry): entry is [string, string] => entry[1] !== undefined)), stdout: "pipe", stderr: "pipe" });
    version = result.stdout.toString().match(/\d+\.\d+\.\d+/)?.[0];
  } catch { /* CLI unavailable. */ }
  const supported = !!version && /^1\.6\.\d+$/.test(version);
  let complete = false;
  try { complete = isDeepStrictEqual(readObject(antigravityHooksPath(ctx.env)).parsed.switchboard, hookValue(ctx.repoRoot)); } catch { /* Missing or malformed hooks. */ }
  return [
    { level: supported ? "ok" : "warn", label: "antigravity", detail: version ? `Antigravity ${version}${supported ? "" : "; tested versions are 1.6.x"}` : "CLI version unavailable" },
    { level: complete ? "ok" : "fail", label: "antigravity hooks", detail: complete ? "Installed" : "Switchboard hooks are missing or incomplete; run sb install" },
    { level: "warn", label: "antigravity server", detail: "Sessions attached to the shared agy server (agy --server) are not tracked; start from the dashboard / sb new (uses --no-server)" },
    { level: "warn", label: "antigravity approvals", detail: "Antigravity has no permission hook: approvals show only in the terminal, not on the board or as web approvals" },
  ];
}
