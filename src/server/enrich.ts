import { existsSync } from "node:fs";
import { basename, dirname, isAbsolute } from "node:path";
import { checkSocket, isPaneId, SESSION_PREFIX, tmuxRunner, type TmuxRun } from "./tmux";

export interface Enricher {
  gitBranch(cwd: string): string | undefined;
  /** The repository's main folder, shared by all its worktrees. Optional: fakes may leave it out. */
  gitRepo?(cwd: string): string | undefined;
  /** The process's parent pid. Optional: fakes may leave it out. */
  parentPid?(pid: number): number | undefined;
  /** PID of a pane launched by Switchboard, if its socket and pane still match. */
  launchedPanePid?(socket: string, pane: string, harness: string): number | undefined;
}

const GIT_TIMEOUT_MS = 500;

/**
 * Variables that point git at a fixed repository (`git rev-parse --local-env-vars`): inherited from
 * whoever started the server, they would override `-C <cwd>` and put every session in one repository.
 */
export const GIT_LOCAL_ENV = [
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_CONFIG",
  "GIT_CONFIG_PARAMETERS",
  "GIT_CONFIG_COUNT",
  "GIT_OBJECT_DIRECTORY",
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_IMPLICIT_WORK_TREE",
  "GIT_GRAFT_FILE",
  "GIT_INDEX_FILE",
  "GIT_NO_REPLACE_OBJECTS",
  "GIT_REPLACE_REF_BASE",
  "GIT_PREFIX",
  "GIT_SHALLOW_FILE",
  "GIT_COMMON_DIR",
];

export function gitEnv(env: Record<string, string | undefined> = process.env): Record<string, string> {
  const drop = new Set(GIT_LOCAL_ENV);
  return Object.fromEntries(Object.entries(env).filter((e): e is [string, string] => e[1] !== undefined && !drop.has(e[0])));
}

function git(cwd: string, args: string[]): string | undefined {
  if (!cwd || !existsSync(cwd)) return undefined;
  const r = Bun.spawnSync(["git", "-C", cwd, ...args], { stdout: "pipe", stderr: "ignore", timeout: GIT_TIMEOUT_MS, env: gitEnv() });
  const out = r.exitCode === 0 ? r.stdout.toString().trim() : "";
  return out || undefined;
}

/** One absolute path, or nothing (git older than 2.31 echoes the unknown `--path-format` flag back). */
const absolutePath = (out: string | undefined): string | undefined => (out && !out.includes("\n") && isAbsolute(out) ? out : undefined);

/** `--git-common-dir` is `<repo>/.git` for a repository and every worktree of it. Anything else is resolved by `gitRepo`. */
export function repoRootOf(commonDir: string | undefined): string | undefined {
  const dir = absolutePath(commonDir);
  if (!dir) return undefined;
  return basename(dir) === ".git" ? dirname(dir) : dir;
}

/** Only a Switchboard-named tmux session can supply process identity for custom hooks. */
export function launchedPanePid(socket: string, pane: string, harness: string, run: TmuxRun = tmuxRunner(process.env, GIT_TIMEOUT_MS)): number | undefined {
  if (!isPaneId(pane) || !checkSocket(socket).ok) return undefined;
  const result = run(["-S", socket, "display-message", "-p", "-t", pane, "#{session_name}\t#{pane_pid}\t#{@sb-harness}"]);
  if (result.code !== 0) return undefined;
  const [name, rawPid, stampedHarness] = result.stdout.trim().split("\t");
  const pid = Number(rawPid);
  return name?.startsWith(SESSION_PREFIX) && stampedHarness === harness && Number.isSafeInteger(pid) && pid > 1 ? pid : undefined;
}

export const realEnrich: Enricher = {
  launchedPanePid,
  gitBranch: (cwd) => git(cwd, ["branch", "--show-current"]),
  gitRepo: (cwd) => {
    const common = absolutePath(git(cwd, ["rev-parse", "--path-format=absolute", "--git-common-dir"]));
    if (!common || basename(common) === ".git") return repoRootOf(common);
    // A submodule (<super>/.git/modules/x) or a separate git dir: its working tree names it; a bare repository has none.
    return absolutePath(git(cwd, ["rev-parse", "--show-toplevel"])) ?? common;
  },
  parentPid: (pid) => {
    const r = Bun.spawnSync(["ps", "-o", "ppid=", "-p", String(pid)], { stdout: "pipe", stderr: "ignore", timeout: GIT_TIMEOUT_MS });
    const ppid = Number(r.stdout.toString().trim());
    return r.exitCode === 0 && Number.isInteger(ppid) && ppid > 0 ? ppid : undefined;
  },
};
