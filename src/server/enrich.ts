import { existsSync } from "node:fs";
import { basename, dirname, isAbsolute } from "node:path";

export interface Enricher {
  gitBranch(cwd: string): string | undefined;
  /** The repository's main folder, shared by all its worktrees. Optional: fakes may leave it out. */
  gitRepo?(cwd: string): string | undefined;
  /** The process's parent pid. Optional: fakes may leave it out. */
  parentPid?(pid: number): number | undefined;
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

export const realEnrich: Enricher = {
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
