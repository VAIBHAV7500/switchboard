import { execFile, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { closeSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { appPaths } from "./paths";
import { VERSION } from "./config";

export type UpdateStatus = "unknown" | "up-to-date" | "available" | "ahead" | "diverged";
export interface UpdateRun { state: "running" | "done" | "failed"; step?: string; error?: string; from: string; startedAt: number; finishedAt?: number }
export interface UpdateInfo {
  enabled: boolean;
  current: { version: string; commit: string };
  status: UpdateStatus;
  checkedAt: number | null;
  behind: number;
  ahead: number;
  latest?: { version?: string; commit: string };
  changes: string[];
  blocker?: string;
  error?: string;
  run?: UpdateRun;
}
export interface UpdateCommandResult { stdout: string; stderr?: string; exitCode: number }
export interface UpdateDeps {
  root?: string;
  runFile?: string;
  run?: (args: string[], options: { cwd: string; env: NodeJS.ProcessEnv; timeout: number }) => Promise<UpdateCommandResult>;
  now?: () => number;
  isServerRunning?: () => boolean | Promise<boolean>;
  onStep?: (step: string) => void;
}
const execute = promisify(execFile);
async function defaultRun(args: string[], options: { cwd: string; env: NodeJS.ProcessEnv; timeout: number }): Promise<UpdateCommandResult> {
  try {
    const result = await execute(args[0]!, args.slice(1), { ...options, maxBuffer: 1024 * 1024 });
    return { stdout: result.stdout, stderr: result.stderr, exitCode: 0 };
  } catch (error) {
    const e = error as { stdout?: string; stderr?: string; code?: number; message?: string };
    return { stdout: e.stdout ?? "", stderr: e.stderr || e.message || "command failed", exitCode: typeof e.code === "number" ? e.code : 1 };
  }
}
const TEN_MINUTES = 10 * 60 * 1000;
const DIRTY_TREE_BLOCKER = "Tracked files have local changes; commit or discard them, then run sb update in a terminal";
export function createUpdater(deps: UpdateDeps = {}) {
  const root = deps.root ?? resolve(import.meta.dir, "../..");
  const runFile = deps.runFile ?? appPaths().updateRun;
  const run = deps.run ?? defaultRun;
  const now = deps.now ?? Date.now;
  const env = { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0", GIT_SSH_COMMAND: process.env.GIT_SSH_COMMAND ?? "ssh -o BatchMode=yes -o ConnectTimeout=10" };
  const command = async (...args: string[]) => run(args, { cwd: root, env, timeout: args[0] === "git" ? 15_000 : 10 * 60_000 });
  const required = async (...args: string[]) => {
    const result = await command(...args);
    if (result.exitCode !== 0) throw new Error(result.stderr?.trim() || `${args.join(" ")} failed`);
    return result.stdout.trim();
  };
  const initialHead = spawnSync("git", ["rev-parse", "--short", "HEAD"], { cwd: root, env, encoding: "utf8", timeout: 15_000 });
  let cached: UpdateInfo = { enabled: true, current: { version: VERSION, commit: initialHead.status === 0 ? initialHead.stdout.trim() : "" }, status: "unknown", checkedAt: null, behind: 0, ahead: 0, changes: [], ...(initialHead.status === 0 ? {} : { blocker: "Not a git checkout" }) };
  function writeRun(value: UpdateRun) {
    mkdirSync(dirname(runFile), { recursive: true, mode: 0o700 });
    const temp = `${runFile}.${randomBytes(8).toString("hex")}.tmp`;
    try { writeFileSync(temp, JSON.stringify(value), { mode: 0o600 }); renameSync(temp, runFile); } finally { rmSync(temp, { force: true }); }
  }
  function readRun(): UpdateRun | undefined {
    try {
      const value = JSON.parse(readFileSync(runFile, "utf8")) as UpdateRun;
      if (!["running", "done", "failed"].includes(value.state) || typeof value.startedAt !== "number" || typeof value.from !== "string") return undefined;
      if (value.state === "running" && now() - value.startedAt > TEN_MINUTES) {
        return { ...value, state: "failed", error: "Update interrupted", finishedAt: now() };
      }
      return value;
    } catch { return undefined; }
  }
  function info(): UpdateInfo { return { ...cached, run: readRun() }; }
  async function check(): Promise<UpdateInfo> {
    try {
      const head = await command("git", "rev-parse", "--short", "HEAD");
      if (head.exitCode !== 0) { cached = { ...cached, current: { version: VERSION, commit: "" }, enabled: true, status: "unknown", checkedAt: now(), blocker: "Not a git checkout", error: undefined }; return info(); }
      const commit = head.stdout.trim();
      cached = { ...cached, enabled: true, current: { version: VERSION, commit } };
      const dirty = await required("git", "status", "--porcelain", "--untracked-files=no");
      cached = { ...cached, blocker: dirty ? DIRTY_TREE_BLOCKER : undefined };
      const branch = await command("git", "symbolic-ref", "--quiet", "--short", "HEAD");
      if (branch.exitCode !== 0) { cached = { ...cached, status: "unknown", blocker: "Detached HEAD", error: undefined, checkedAt: now() }; return info(); }
      const upstream = await command("git", "rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}");
      if (upstream.exitCode !== 0) { cached = { ...cached, status: "unknown", blocker: "No upstream branch", error: undefined, checkedAt: now() }; return info(); }
      const remote = await required("git", "config", "--get", `branch.${branch.stdout.trim()}.remote`);
      await required("git", "fetch", "--no-tags", "--no-recurse-submodules", remote);
      const counts = (await required("git", "rev-list", "--left-right", "--count", "HEAD...@{u}")).split(/\s+/).map(Number);
      if (counts.length !== 2 || counts.some((n) => !Number.isInteger(n) || n < 0)) throw new Error("Invalid git revision counts");
      const [ahead, behind] = counts as [number, number];
      const latestCommit = await required("git", "rev-parse", "@{u}");
      let latestVersion: string | undefined;
      try { const pkg = JSON.parse(await required("git", "show", "@{u}:package.json")) as { version?: unknown }; if (typeof pkg.version === "string") latestVersion = pkg.version; } catch { /* The upstream may not have a package version. */ }
      const changes = behind ? (await required("git", "log", "HEAD..@{u}", "--format=%s", "-n5")).split("\n").filter(Boolean) : [];
      const blocker = dirty ? DIRTY_TREE_BLOCKER : ahead && behind ? "Local and upstream branches have diverged" : ahead ? "Local branch is ahead of upstream" : undefined;
      cached = { enabled: true, current: { version: VERSION, commit }, status: ahead && behind ? "diverged" : ahead ? "ahead" : behind ? "available" : "up-to-date", checkedAt: now(), ahead, behind, latest: { ...(latestVersion ? { version: latestVersion } : {}), commit: latestCommit }, changes, blocker };
    } catch (error) {
      cached = { ...cached, status: "unknown", checkedAt: now(), error: error instanceof Error ? error.message : String(error) };
    }
    return info();
  }
  async function apply(): Promise<UpdateInfo> {
    mkdirSync(dirname(runFile), { recursive: true, mode: 0o700 });
    const lock = `${runFile}.lock`;
    let fd: number;
    try {
      try { fd = openSync(lock, "wx", 0o600); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        if (now() - statSync(lock).mtimeMs <= 15 * 60 * 1000) return { ...info(), error: "An update is already running" };
        rmSync(lock);
        fd = openSync(lock, "wx", 0o600);
      }
    } catch (error) {
      return { ...info(), error: (error as NodeJS.ErrnoException).code === "EEXIST" ? "An update is already running" : error instanceof Error ? error.message : String(error) };
    }
    let state: UpdateRun | undefined;
    let merged = false;
    try {
      writeFileSync(fd, String(process.pid));
      state = { state: "running", from: cached.current.commit, startedAt: now(), step: "Checking for updates" };
      writeRun(state);
      const checked = await check();
      state = { ...state, from: checked.current.commit };
      if (checked.status === "up-to-date" && !checked.error) {
        state = { ...state, state: "done", finishedAt: now() };
        writeRun(state);
        return { ...info(), blocker: undefined };
      }
      if (checked.status !== "available" || checked.blocker) {
        state = { ...state, state: "failed", error: checked.blocker ?? checked.error ?? `Cannot update: ${checked.status}`, finishedAt: now() };
        writeRun(state);
        return info();
      }
      const step = (name: string) => { state = { ...state!, step: name }; writeRun(state); deps.onStep?.(name); };
      const serverRunning = await deps.isServerRunning?.();
      step("Updating checkout");
      await required("git", "merge", "--ff-only", "@{u}");
      merged = true;
      step("Installing dependencies");
      await required(process.execPath, "install");
      step("Installing Switchboard");
      await required(process.execPath, "--no-env-file", "--config=/dev/null", join(root, "src/cli/sb.ts"), "install");
      if (serverRunning) {
        step("Restarting server");
        await required(process.execPath, "--no-env-file", "--config=/dev/null", join(root, "src/cli/sb.ts"), "stop");
        await required(process.execPath, "--no-env-file", "--config=/dev/null", join(root, "src/cli/sb.ts"), "start");
      }
      state = { ...state, state: "done", finishedAt: now() }; writeRun(state);
      const commit = await required("git", "rev-parse", "--short", "HEAD");
      cached = { ...cached, current: { version: checked.latest!.version ?? VERSION, commit }, status: "up-to-date", behind: 0, ahead: 0, changes: [], blocker: undefined, error: undefined };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (state) { state = { ...state, state: "failed", error: `${message}${merged ? `; to roll back manually: git reset --hard ${state.from}` : ""}`, finishedAt: now() }; writeRun(state); }
      cached = { ...cached, error: message };
    } finally { closeSync(fd); rmSync(lock, { force: true }); }
    return info();
  }
  return { info, check, apply };
}
