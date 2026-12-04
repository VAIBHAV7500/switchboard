/** Start/stop the Switchboard server as a detached background process tracked by a pid file. */
import { spawn } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadOrCreateConfig } from "../core/config";
import type { Env } from "../core/env";
import { appPaths } from "../core/paths";
import { definedEnv } from "./install";
import { rotateLog } from "../server/housekeeping";

export const SERVER_MAIN = join(import.meta.dir, "..", "server", "main.ts");
const HEALTH_TIMEOUT_MS = 3000;
const STOP_TIMEOUT_MS = 3000;

export interface DaemonResult {
  ok: boolean;
  message: string;
}

export function readPid(pidFile: string): number | undefined {
  if (!existsSync(pidFile)) return undefined;
  const pid = Number(readFileSync(pidFile, "utf8").trim());
  return Number.isInteger(pid) && pid > 0 ? pid : undefined;
}

export function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as { code?: string }).code === "EPERM";
  }
}

/** Guard against a stale pid file whose pid now belongs to an unrelated process. */
export function isOurServer(pid: number): boolean {
  const r = Bun.spawnSync(["ps", "-o", "args=", "-p", String(pid)], { stdout: "pipe", stderr: "ignore" });
  return r.exitCode === 0 && r.stdout.toString().includes(join("server", "main.ts"));
}

export function runningPid(env: Env = process.env): number | undefined {
  const pid = readPid(appPaths(env).pidFile);
  return pid !== undefined && isAlive(pid) && isOurServer(pid) ? pid : undefined;
}

export async function waitHealthy(port: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      if ((await fetch(`http://127.0.0.1:${port}/api/health`)).ok) return true;
    } catch {
      // not listening yet
    }
    await Bun.sleep(150);
  }
  return false;
}

/** Identify a Switchboard listener even when it was started without a pid file. */
export async function hasHealthyServer(port: number): Promise<boolean> {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/api/health`, { signal: AbortSignal.timeout(1000) });
    const body = await response.json() as { ok?: unknown; version?: unknown };
    return response.ok && body.ok === true && typeof body.version === "string";
  } catch {
    return false;
  }
}

export async function startDetached(env: Env = process.env): Promise<DaemonResult> {
  const existing = runningPid(env);
  if (existing) return { ok: true, message: `already running (pid ${existing})` };
  const paths = appPaths(env);
  mkdirSync(paths.home, { recursive: true, mode: 0o700 });
  const { port } = loadOrCreateConfig(paths.config, env);
  if (await hasHealthyServer(port)) return { ok: true, message: `already running on http://127.0.0.1:${port}` };
  rotateLog(paths.log);
  const log = openSync(paths.log, "a", 0o600);
  const child = spawn(process.execPath, ["--no-env-file", "--config=/dev/null", SERVER_MAIN], { cwd: paths.home, detached: true, stdio: ["ignore", log, log], env: definedEnv(env) });
  child.unref();
  closeSync(log);
  if (!child.pid) return { ok: false, message: "failed to spawn the server" };
  writeFileSync(paths.pidFile, String(child.pid), { mode: 0o600 });
  const healthy = await waitHealthy(port, HEALTH_TIMEOUT_MS);
  if (!healthy) return { ok: false, message: `server did not become healthy on port ${port}; see ${paths.log}` };
  return { ok: true, message: `started (pid ${child.pid}) on http://127.0.0.1:${port}` };
}

export async function stopServer(env: Env = process.env): Promise<DaemonResult> {
  const paths = appPaths(env);
  const pid = runningPid(env);
  if (!pid) {
    rmSync(paths.pidFile, { force: true });
    return { ok: true, message: "not running" };
  }
  process.kill(pid, "SIGTERM");
  const deadline = Date.now() + STOP_TIMEOUT_MS;
  while (isAlive(pid) && Date.now() < deadline) await Bun.sleep(100);
  if (isAlive(pid)) return { ok: false, message: `pid ${pid} did not exit after SIGTERM` };
  rmSync(paths.pidFile, { force: true });
  return { ok: true, message: `stopped (pid ${pid})` };
}
