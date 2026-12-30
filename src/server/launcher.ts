/**
 * Starts Claude Code inside tmux, for `sb new` and the dashboard's "New session" / "Resume in tmux".
 * Sessions go on tmux's default server (so `tmux ls` / `tmux attach` just work). argv only.
 */
import { statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { envVar } from "../core/env";
import { DEFAULT_HARNESS, nativeId, shortId, type HarnessId } from "../core/harnesses";
import { adapterFor, registeredHarnessIds, resolveBin } from "../harness/registry";
import { argLiteral, formatLiteral, isPaneId, serverArgs, SESSION_PREFIX, tmuxRunner, SCRUBBED_ENV, type Env, type TmuxRun } from "./tmux";

export type LaunchErrorCode = "invalid-name" | "invalid-dir" | "invalid-session" | "exists" | "no-binary" | "tmux-failed";

export class LaunchError extends Error {
  constructor(
    readonly code: LaunchErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "LaunchError";
  }
}

export interface LaunchResult {
  session: string;
  pane: string;
  socket: string;
  /** The claude process's PID; matches the hooks' `pid`, unlike the pane, which hook-spawned `claude -p` children share. */
  pid: number;
  dir: string;
}

export interface LaunchRequest {
  name: string;
  dir: string;
  args?: string[];
  harness?: HarnessId;
  model?: string;
  effort?: string;
}

export interface LaunchConfig {
  run: TmuxRun;
  serverArgs: string[];
  bins: Partial<Record<HarnessId, string>>;
  /** Extra variables for the claude process (`-e KEY=VALUE`). */
  env: Record<string, string>;
  home: string;
}

export const NAME_MAX = 40;
const LAUNCH_FORMAT = "#{session_name}\t#{pane_id}\t#{socket_path}\t#{pane_pid}";
/** Always argv through env: no shell (tmux runs a lone argument via `sh -c`), and env execs, so pane_pid is claude's PID. */
const ENV_BIN = "/usr/bin/env";

/**
 * A name for a session started without one: the first 8 hex digits of a random UUID (the same length as the
 * dashboard's short session ids), so the tmux session reads `sb-3f2a1c9e`. A clash is refused like any taken name.
 */
export function randomSessionName(uuid: () => string = () => crypto.randomUUID()): string {
  return uuid().replace(/-/g, "").slice(0, 8);
}

/** tmux turns `.` and `:` into `_` and matches names by prefix, so Switchboard uses its own safe alphabet and prefix. */
export function safeSessionName(name: string): string {
  const cleaned = name.trim().replace(/[^A-Za-z0-9_-]/g, "-").slice(0, NAME_MAX);
  if (!/[A-Za-z0-9]/.test(cleaned)) throw new LaunchError("invalid-name", "The name needs at least one letter or digit");
  return cleaned.startsWith(SESSION_PREFIX) ? cleaned : `${SESSION_PREFIX}${cleaned}`;
}

/** tmux silently falls back to $HOME for a missing -c folder, so the folder is checked first. */
export function validateDir(dir: string, home: string): string {
  const raw = dir.trim();
  if (!raw) throw new LaunchError("invalid-dir", "Choose a folder");
  const expanded = raw === "~" ? home : raw.startsWith("~/") ? join(home, raw.slice(2)) : raw;
  if (!isAbsolute(expanded)) throw new LaunchError("invalid-dir", "Use an absolute folder path, or one starting with ~/");
  const abs = resolve(expanded);
  let isDir: boolean;
  try {
    isDir = statSync(abs).isDirectory();
  } catch {
    throw new LaunchError("invalid-dir", `Folder not found: ${abs}`);
  }
  if (!isDir) throw new LaunchError("invalid-dir", `Not a folder: ${abs}`);
  return abs;
}

export interface NewSessionSpec {
  session: string;
  harness: HarnessId;
  dir: string;
  env: Record<string, string>;
  claude: string;
  args: string[];
  serverArgs: string[];
  scrubEnv?: readonly string[];
}

/**
 * `-c` is a tmux format (a folder named `#(cmd)` would run cmd), so `#` is escaped; any argument
 * ending in `;` would split the command, so it is escaped too. `remain-on-exit failed` keeps the
 * pane when claude exits with an error (bad flag, unknown --resume id), so its message stays visible.
 */
export function newSessionArgs(o: NewSessionSpec): string[] {
  const envArgs = Object.entries(o.env).flatMap(([key, value]) => ["-e", argLiteral(`${key}=${value}`)]);
  const command = [o.claude, ...o.args].map(argLiteral);
  return [
    ...o.serverArgs,
    "new-session", "-d", "-s", o.session, "-c", argLiteral(formatLiteral(o.dir)), ...envArgs, "-P", "-F", LAUNCH_FORMAT, "--", ENV_BIN, ...(o.scrubEnv ?? []).flatMap((key) => ["-u", key]), "--", ...command,
    ";", "set-option", "-t", `=${o.session}:`, "@sb-harness", argLiteral(o.harness),
    ";", "set-option", "-w", "-t", `=${o.session}:`, "remain-on-exit", "failed",
  ];
}

/** A leftover session whose panes have all exited (kept by remain-on-exit) can be replaced. */
function isDeadSession(cfg: LaunchConfig, session: string): boolean {
  const r = cfg.run([...cfg.serverArgs, "list-panes", "-s", "-t", `=${session}`, "-F", "#{pane_dead}"]);
  const flags = r.stdout.split("\n").filter(Boolean);
  return r.code === 0 && flags.length > 0 && flags.every((f) => f === "1");
}

export function parseLaunchOutput(stdout: string, dir: string): LaunchResult {
  const [session, pane, socket, pidText] = stdout.trim().split("\t");
  const pid = Number(pidText);
  if (!session || !isPaneId(pane) || !socket?.startsWith("/") || !Number.isInteger(pid) || pid <= 0) {
    throw new LaunchError("tmux-failed", `Unexpected tmux output: ${stdout.trim().slice(0, 200)}`);
  }
  return { session, pane, socket, pid, dir };
}

const exists = (session: string) => new LaunchError("exists", `A tmux session named ${session} already exists`);
export const missingBinaryMessage = (name: string): string => `The ${name} command was not found on PATH`;

export function launchSession(cfg: LaunchConfig, req: LaunchRequest): LaunchResult {
  const session = safeSessionName(req.name);
  const dir = validateDir(req.dir, cfg.home);
  const harness = req.harness ?? DEFAULT_HARNESS;
  const adapter = adapterFor(harness);
  if (!adapter.launch) throw new LaunchError("invalid-session", `${adapter.descriptor.label} sessions cannot be launched from Switchboard`);
  const bin = cfg.bins[harness];
  if (!bin) throw new LaunchError("no-binary", missingBinaryMessage(adapter.launch.binName));
  // `=` makes the match exact: plain `-t sb-foo` also matches sb-foobar.
  if (cfg.run([...cfg.serverArgs, "has-session", "-t", `=${session}`]).code === 0) {
    if (!isDeadSession(cfg, session)) throw exists(session);
    cfg.run([...cfg.serverArgs, "kill-session", "-t", `=${session}`]);
  }
  const r = cfg.run(newSessionArgs({ session, harness, dir, env: cfg.env, claude: bin, args: [...adapter.launch.args({ model: req.model, effort: req.effort }), ...(req.args ?? [])], serverArgs: cfg.serverArgs, scrubEnv: SCRUBBED_ENV.filter((key) => key !== "TMUX" && key !== "TMUX_PANE") }));
  // new-session prints the pane only once claude has started; a later step failing (e.g. remain-on-exit
  // "failed" on tmux < 3.3) must not report a running session as a failed launch.
  if (r.code !== 0 && !r.stdout.trim()) {
    if (/duplicate session/i.test(r.stderr)) throw exists(session);
    throw new LaunchError("tmux-failed", `tmux could not start the session: ${r.stderr.trim() || `exit ${r.code}`}`);
  }
  return parseLaunchOutput(r.stdout, dir);
}

export function resumeArgs(sessionId: string, harness: HarnessId = DEFAULT_HARNESS): string[] {
  const adapter = adapterFor(harness);
  if (!adapter.launch) throw new LaunchError("invalid-session", `${adapter.descriptor.label} sessions cannot be launched from Switchboard`);
  const native = nativeId(sessionId, harness);
  if (!adapter.launch.sessionIdRe.test(native)) throw new LaunchError("invalid-session", `Not a ${adapter.descriptor.label} session id`);
  try {
    return adapter.launch.resumeArgs(native);
  } catch {
    throw new LaunchError("invalid-session", `${adapter.descriptor.label} does not support resuming this session`);
  }
}

export const resumeName = (sessionId: string, harness?: string): string => `resume-${shortId(sessionId, harness)}`;

/** Real configuration. SWITCHBOARD_TMUX_SOCKET (a private `-L` server) and SWITCHBOARD_CLAUDE_BIN exist for tests. */
export function launchConfig(env: Env = process.env): LaunchConfig {
  const home = envVar(env, "HOME");
  return {
    run: tmuxRunner(env),
    serverArgs: serverArgs(env.SWITCHBOARD_TMUX_SOCKET),
    bins: Object.fromEntries(registeredHarnessIds().map((id) => [id, resolveBin(adapterFor(id), env)])),
    env: home ? { SWITCHBOARD_HOME: home } : {},
    home: env.HOME || homedir(),
  };
}
