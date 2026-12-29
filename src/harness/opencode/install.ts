import { closeSync, cpSync, existsSync, mkdirSync, openSync, readSync, readFileSync, realpathSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { isRecord } from "../../core/json";
import { appPaths } from "../../core/paths";
import type { Env } from "../../core/env";
import type { SetupCtx } from "../types";

const configDir = (env: Env) => env.OPENCODE_CONFIG_DIR || join(env.XDG_CONFIG_HOME || join(env.HOME || homedir(), ".config"), "opencode");
const pluginPath = (env: Env) => join(configDir(env), "plugins", "switchboard");
const backupPath = (env: Env) => join(appPaths(env).backups, "opencode-plugin.json");
const errorText = (e: unknown) => e instanceof Error ? e.message : String(e);
export const detectOpenCode = (env: Env) => !!Bun.which(env.SWITCHBOARD_OPENCODE_BIN || "opencode", { PATH: env.PATH });
const files = (root: string): Record<string, string> => ({
  "package.json": JSON.stringify({ name: "switchboard-opencode", version: "1.0.0", type: "module", exports: { "./server": "./server.ts", "./tui": "./tui.ts" } }) + "\n",
  "server.ts": `// Switchboard OpenCode loader version 1\nexport { default } from ${JSON.stringify(pathToFileURL(join(root, "harness-plugins", "opencode", "switchboard.ts")).href)};\n`,
  "tui.ts": `// Switchboard OpenCode loader version 1\nexport { default } from ${JSON.stringify(pathToFileURL(join(root, "harness-plugins", "opencode", "switchboard-tui.ts")).href)};\n`,
});
const matches = (dir: string, expected: Record<string, string>) => existsSync(dir) && readdirSync(dir).length === Object.keys(expected).length && Object.entries(expected).every(([name, content]) => existsSync(join(dir, name)) && readFileSync(join(dir, name), "utf8") === content);

export function installOpenCode(ctx: SetupCtx) {
  try {
    const dest = pluginPath(ctx.env), backup = backupPath(ctx.env), savedDir = `${backup}.dir`;
    const expected = files(ctx.repoRoot);
    if (existsSync(backup)) {
      const saved: unknown = JSON.parse(readFileSync(backup, "utf8"));
      if (!isRecord(saved) || saved.dest !== dest || !isRecord(saved.installed) || !matches(dest, saved.installed as Record<string, string>)) throw new Error("OpenCode plugin changed; snapshot retained");
    } else {
      mkdirSync(appPaths(ctx.env).backups, { recursive: true });
      const original = existsSync(dest);
      if (original) cpSync(dest, savedDir, { recursive: true });
      writeFileSync(backup, JSON.stringify({ dest, original, installed: expected }), { mode: 0o600 });
    }
    rmSync(dest, { recursive: true, force: true });
    mkdirSync(dest, { recursive: true });
    for (const [name, content] of Object.entries(expected)) writeFileSync(join(dest, name), content);
    const saved: unknown = JSON.parse(readFileSync(backup, "utf8"));
    if (isRecord(saved)) writeFileSync(backup, JSON.stringify({ ...saved, installed: expected }), { mode: 0o600 });
    return [{ step: "opencode plugin", ok: true, detail: "Installed" }];
  } catch (e) { return [{ step: "opencode plugin", ok: false, detail: errorText(e) }]; }
}

export function uninstallOpenCode(ctx: SetupCtx) {
  try {
    const backup = backupPath(ctx.env), savedDir = `${backup}.dir`;
    if (!existsSync(backup)) return [{ step: "opencode plugin", ok: true, detail: "Not installed" }];
    const saved: unknown = JSON.parse(readFileSync(backup, "utf8"));
    if (!isRecord(saved) || saved.dest !== pluginPath(ctx.env) || typeof saved.original !== "boolean" || !isRecord(saved.installed)) throw new Error("Invalid OpenCode snapshot");
    if (!matches(saved.dest, saved.installed as Record<string, string>)) throw new Error("OpenCode plugin changed; snapshot retained for manual removal");
    if (saved.original && !existsSync(savedDir)) throw new Error("OpenCode plugin backup missing; snapshot retained");
    rmSync(saved.dest, { recursive: true });
    if (saved.original) { cpSync(savedDir, saved.dest, { recursive: true }); rmSync(savedDir, { recursive: true }); }
    rmSync(backup);
    return [{ step: "opencode plugin", ok: true, detail: "Restored plugin directory" }];
  } catch (e) { return [{ step: "opencode plugin", ok: false, detail: errorText(e) }]; }
}

export function doctorOpenCode(ctx: SetupCtx) {
  const binary = ctx.env.SWITCHBOARD_OPENCODE_BIN || "opencode";
  const path = Bun.which(binary, { PATH: ctx.env.PATH });
  let version: string | undefined;
  try {
    const result = ctx.doctorDeps?.run([binary, "--version"]) ?? Bun.spawnSync([binary, "--version"], { env: Object.fromEntries(Object.entries(ctx.env).filter((entry): entry is [string, string] => entry[1] !== undefined)), stdout: "pipe", stderr: "pipe" });
    version = result.stdout.toString().match(/\b(\d+\.\d+\.\d+)\b/)?.[1];
  } catch { /* CLI unavailable. */ }
  const supported = version !== undefined && /^2\.[56]\.\d+$/.test(version);
  const current = matches(pluginPath(ctx.env), files(ctx.repoRoot));
  const state = join(ctx.env.XDG_STATE_HOME || join(ctx.env.HOME || homedir(), ".local", "state"), "opencode");
  let launcher = "CLI launcher type unavailable";
  if (path) {
    try {
      const resolved = realpathSync(path);
      const fd = openSync(resolved, "r");
      const buffer = Buffer.alloc(256);
      let size: number;
      try { size = readSync(fd, buffer, 0, buffer.length, 0); } finally { closeSync(fd); }
      const header = buffer.subarray(0, size).toString("utf8");
      launcher = /^#![^\n]*(?:node|bun)/.test(header) || resolved.includes("node_modules") ? "Script/npm launcher detected; terminal process may be a descendant" : "Native launcher detected";
    } catch { /* Binary may have disappeared. */ }
  }
  const service = join(state, "service.json");
  return [
    { level: supported ? "ok" as const : "warn" as const, label: "opencode", detail: version ? `OpenCode ${version}${supported ? " (tested 2.5–2.6)" : "; tested versions are 2.5–2.6.x"}` : path ? "CLI found; version unavailable" : "CLI not found on PATH" },
    { level: current ? "ok" as const : "warn" as const, label: "opencode plugin", detail: current ? "Installed (version 1)" : "Missing or stale; run sb install" },
    { level: "ok" as const, label: "opencode service", detail: existsSync(service) ? `Service registration found at ${service}; this does not establish whether it is running` : `No service registration at ${service}` },
    { level: "ok" as const, label: "opencode launcher", detail: launcher },
  ];
}
