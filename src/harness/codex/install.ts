import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { createConnection } from "node:net";
import { join } from "node:path";
import { isRecord } from "../../core/json";
import { appPaths } from "../../core/paths";
import type { Env } from "../../core/env";
import type { StepReport } from "../../cli/install";
import type { DoctorCheck } from "../../cli/doctor";
import type { SetupCtx } from "../types";

export const codexHome = (env: Env): string => env.CODEX_HOME || join(env.HOME || homedir(), ".codex");
const quote = (value: string) => `'${value.replace(/'/g, "'\\''")}'`;
const events = ["SessionStart", "SessionEnd", "UserPromptSubmit", "PreToolUse", "PostToolUse", "PermissionRequest", "Stop", "Interrupt", "SubagentStart", "SubagentStop", "PreCompact", "PostCompact"];
const snapshotPath = (env: Env) => join(appPaths(env).backups, "codex-hooks.json");
const commands = (root: string) => {
  const base = join(root, "plugin-marketplace", "sb");
  const prefix = `exec bun --no-env-file --config=${quote(join(base, "bunfig.toml"))}`;
  return { hook: `${prefix} ${quote(join(base, "scripts", "sb-hook.ts"))} --harness codex`, approve: `${prefix} ${quote(join(base, "scripts", "sb-approve.ts"))} --harness codex` };
};
const errorText = (e: unknown) => e instanceof Error ? e.message : String(e);

export function detectCodex(env: Env): boolean {
  return !!Bun.which(env.SWITCHBOARD_CODEX_BIN || "codex", { PATH: env.PATH });
}

interface Snapshot {
  original: string | null;
  installed: string;
  path: string;
}

function readHooks(path: string): { original: string | null; parsed: Record<string, unknown> } {
  const original = existsSync(path) ? readFileSync(path, "utf8") : null;
  const parsed: unknown = original === null ? {} : JSON.parse(original);
  if (!isRecord(parsed) || (parsed.hooks !== undefined && !isRecord(parsed.hooks))) throw new Error("hooks.json must contain an object with an object-valued hooks field");
  return { original, parsed };
}

function mergeHooks(parsed: Record<string, unknown>, root: string): string {
  const hooks = { ...(isRecord(parsed.hooks) ? parsed.hooks : {}) };
  const { hook, approve } = commands(root);
  for (const event of events) {
    const current = hooks[event];
    if (current !== undefined && !Array.isArray(current)) throw new Error(`hooks.${event} must be an array`);
    const entry = { hooks: [{ type: "command", command: hook, timeout: 10 }, ...(event === "PermissionRequest" ? [{ type: "command", command: approve, timeout: 630 }] : [])] };
    const entries = ((current ?? []) as unknown[]).flatMap((group) => {
      if (!isRecord(group) || !Array.isArray(group.hooks)) return [group];
      const remaining = group.hooks.filter((item: unknown) => !isRecord(item) || typeof item.command !== "string" || !/sb-(?:hook|approve)\.ts/.test(item.command) || !/--harness(?:=|\s+)codex(?:\s|$)/.test(item.command));
      if (remaining.length === group.hooks.length) return [group];
      return remaining.length ? [{ ...group, hooks: remaining }] : [];
    });
    hooks[event] = [...entries, entry];
  }
  return `${JSON.stringify({ ...parsed, hooks }, null, 2)}\n`;
}

function readSnapshot(snapshot: string, path: string): Snapshot {
  const saved: unknown = JSON.parse(readFileSync(snapshot, "utf8"));
  if (!isRecord(saved) || saved.path !== path || typeof saved.installed !== "string" || !(typeof saved.original === "string" || saved.original === null)) throw new Error("Invalid Switchboard snapshot");
  return { original: saved.original, installed: saved.installed, path };
}

function saveSnapshot(snapshot: string, saved: Snapshot): void {
  if (existsSync(snapshot)) {
    const existing = readSnapshot(snapshot, saved.path);
    saved.original = existing.original;
  }
  writeFileSync(snapshot, JSON.stringify(saved), { mode: 0o600 });
}

function removeEntries(existing: unknown[], added: unknown[]): unknown[] {
  const result = [...existing];
  for (const entry of added) {
    const index = result.findIndex((item) => JSON.stringify(item) === JSON.stringify(entry));
    if (index >= 0) result.splice(index, 1);
  }
  return result;
}

function removeHooks(saved: Snapshot, current: string): string {
  const before: unknown = saved.original === null ? {} : JSON.parse(saved.original);
  const installed: unknown = JSON.parse(saved.installed);
  const now: unknown = JSON.parse(current);
  if (!isRecord(before) || !isRecord(installed) || !isRecord(installed.hooks) || !isRecord(now) || !isRecord(now.hooks)) throw new Error("Cannot safely remove hooks; snapshot retained");
  const originalHooks = isRecord(before.hooks) ? before.hooks : {};
  const hooks = { ...now.hooks };
  for (const event of events) {
    const added = installed.hooks[event];
    const original = originalHooks[event];
    const existing = hooks[event];
    if (!Array.isArray(added) || !Array.isArray(existing)) continue;
    const oldCount = Array.isArray(original) ? original.length : 0;
    const result = removeEntries(existing, added.slice(oldCount));
    if (result.length || original !== undefined) hooks[event] = result;
    else delete hooks[event];
  }
  if (Object.keys(hooks).length || before.hooks !== undefined) now.hooks = hooks;
  else delete now.hooks;
  return `${JSON.stringify(now, null, 2)}\n`;
}

export function installCodex(ctx: SetupCtx): StepReport[] {
  try {
    const home = codexHome(ctx.env);
    const path = join(home, "hooks.json");
    const snapshot = snapshotPath(ctx.env);
    mkdirSync(home, { recursive: true });
    mkdirSync(appPaths(ctx.env).backups, { recursive: true });
    const { original, parsed } = readHooks(path);
    const installed = mergeHooks(parsed, ctx.repoRoot);
    saveSnapshot(snapshot, { original, installed, path });
    writeFileSync(path, installed);
    const instruction = "Open Codex and run /hooks to trust the Switchboard hooks (Codex won't run them until you do).";
    (ctx.print ?? console.log)(instruction);
    return [{ step: "codex hooks", ok: true, detail: "Installed" }];
  } catch (e) {
    return [{ step: "codex hooks", ok: false, detail: errorText(e) }];
  }
}

export function uninstallCodex(ctx: SetupCtx): StepReport[] {
  try {
    const path = join(codexHome(ctx.env), "hooks.json");
    const snapshot = snapshotPath(ctx.env);
    if (!existsSync(snapshot)) return [{ step: "codex hooks", ok: true, detail: "Not installed" }];
    const saved = readSnapshot(snapshot, path);
    if (!existsSync(path)) throw new Error("hooks.json is missing; snapshot retained");
    const current = readFileSync(path, "utf8");
    if (current === saved.installed) {
      if (saved.original === null) rmSync(path);
      else writeFileSync(path, saved.original);
    } else {
      writeFileSync(path, removeHooks(saved, current));
    }
    rmSync(snapshot);
    return [{ step: "codex hooks", ok: true, detail: "Restored hooks.json" }];
  } catch (e) {
    return [{ step: "codex hooks", ok: false, detail: errorText(e) }];
  }
}

export async function doctorCodex(ctx: SetupCtx): Promise<DoctorCheck[]> {
  const home = codexHome(ctx.env);
  const file = join(home, "hooks.json");
  const detected = detectCodex(ctx.env);
  let version: string | undefined;
  try {
    const result = ctx.doctorDeps?.run([ctx.env.SWITCHBOARD_CODEX_BIN || "codex", "--version"]) ?? Bun.spawnSync([ctx.env.SWITCHBOARD_CODEX_BIN || "codex", "--version"], { env: Object.fromEntries(Object.entries(ctx.env).filter((entry): entry is [string, string] => entry[1] !== undefined)), stdout: "pipe", stderr: "pipe" });
    version = result.stdout.toString().match(/\d+\.\d+\.\d+/)?.[0];
  } catch {
    // Missing binary.
  }
  const checks: DoctorCheck[] = [{ level: detected || version ? "ok" : "warn", label: "codex", detail: version ? `Codex ${version}` : detected ? "CLI found; version unavailable" : "CLI not found on PATH" }];
  const text = existsSync(file) ? readFileSync(file, "utf8") : "";
  let complete = false;
  try {
    const parsed: unknown = JSON.parse(text);
    const hooks = isRecord(parsed) && isRecord(parsed.hooks) ? parsed.hooks : {};
    const expected = commands(ctx.repoRoot);
    complete = events.every((event) => {
      const groups = hooks[event];
      if (!Array.isArray(groups)) return false;
      const commandsInGroups = groups.flatMap((group) => isRecord(group) && Array.isArray(group.hooks) ? group.hooks : []);
      const has = (command: string, timeout: number) => commandsInGroups.some((item) => isRecord(item) && item.type === "command" && item.command === command && item.timeout === timeout);
      return has(expected.hook, 10) && (event !== "PermissionRequest" || has(expected.approve, 630));
    });
  } catch {
    // Missing or malformed hooks.
  }
  checks.push({ level: complete ? "warn" : "fail", label: "codex hooks", detail: complete ? "Verify Switchboard hooks are trusted with /hooks in Codex" : "Switchboard hooks are missing or incomplete; run sb install" });
  if (text.includes("CLAUDE_PLUGIN_ROOT") && text.includes("sb-hook")) checks.push({ level: "warn", label: "codex duplicate hooks", detail: "Migrated Claude Switchboard hooks may report duplicate events" });
  const socketPath = join(home, "app-server-control", "app-server-control.sock");
  if (await socketAccepts(socketPath)) checks.push({ level: "warn", label: "codex daemon", detail: "A running app-server daemon may prevent terminal binding and process liveness" });
  return checks;
}

function socketAccepts(path: string): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = createConnection(path);
    const finish = (result: boolean) => {
      socket.destroy();
      resolve(result);
    };
    socket.setTimeout(300, () => finish(false));
    socket.once("connect", () => finish(true));
    socket.once("error", () => finish(false));
  });
}
