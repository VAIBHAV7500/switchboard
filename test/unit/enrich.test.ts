import { describe, expect, test } from "bun:test";
import { mkdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { GIT_LOCAL_ENV, gitEnv, realEnrich, repoRootOf } from "../../src/server/enrich";
import { tmp } from "../helpers";

function sh(cwd: string, ...args: string[]): void {
  const r = Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "init.defaultBranch=main", ...args], { cwd, stdout: "ignore", stderr: "pipe" });
  if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr.toString()}`);
}

/** A repository with one commit, a subfolder and a linked worktree on another branch. */
function repoWithWorktree() {
  const base = realpathSync(tmp("sbgit-"));
  const repo = join(base, "repo-k");
  mkdirSync(join(repo, "src"), { recursive: true });
  sh(repo, "init", "-q");
  sh(repo, "commit", "-q", "--allow-empty", "-m", "init");
  const worktree = join(base, "repo-k-feature");
  sh(repo, "worktree", "add", "-q", "-b", "feat/x", worktree);
  return { base, repo, worktree };
}

describe("repository identity (real git)", () => {
  test("a repository, a subfolder of it and a worktree of it share one root; branches still differ", () => {
    const { repo, worktree } = repoWithWorktree();
    expect(realEnrich.gitRepo?.(repo)).toBe(repo);
    expect(realEnrich.gitRepo?.(join(repo, "src"))).toBe(repo);
    expect(realEnrich.gitRepo?.(worktree)).toBe(repo);
    expect(realEnrich.gitBranch(repo)).toBe("main");
    expect(realEnrich.gitBranch(worktree)).toBe("feat/x");
  });

  test("a folder outside git, a missing folder and an empty path have no repository", () => {
    const plain = realpathSync(tmp("sbplain-"));
    expect(realEnrich.gitRepo?.(plain)).toBeUndefined();
    expect(realEnrich.gitRepo?.(join(plain, "nope"))).toBeUndefined();
    expect(realEnrich.gitRepo?.("")).toBeUndefined();
  });

  test("repoRootOf: <repo>/.git → <repo>; other dirs as they are; relative or multi-line output (old git) → undefined", () => {
    expect(repoRootOf("/w/repo/.git")).toBe("/w/repo");
    expect(repoRootOf("/w/repo.git")).toBe("/w/repo.git");
    expect(repoRootOf(undefined)).toBeUndefined();
    expect(repoRootOf("")).toBeUndefined();
    expect(repoRootOf(".git")).toBeUndefined();
    expect(repoRootOf("--path-format=absolute\n.git")).toBeUndefined();
  });

  test("a submodule and a repository with a separate git dir are named by their working tree; a bare repository by itself", () => {
    const { base, repo } = repoWithWorktree();
    const lib = join(base, "lib");
    mkdirSync(lib);
    sh(lib, "init", "-q");
    sh(lib, "commit", "-q", "--allow-empty", "-m", "lib");
    sh(repo, "-c", "protocol.file.allow=always", "submodule", "add", "-q", lib, "vendor/lib");
    expect(realEnrich.gitRepo?.(join(repo, "vendor", "lib"))).toBe(join(repo, "vendor", "lib"));
    const work = join(base, "sepwork");
    sh(base, "init", "-q", `--separate-git-dir=${join(base, "sep.git")}`, work);
    expect(realEnrich.gitRepo?.(work)).toBe(work);
    const bare = join(base, "bare.git");
    sh(base, "init", "-q", "--bare", bare);
    expect(realEnrich.gitRepo?.(bare)).toBe(bare);
  });

  test("git variables inherited by the server (GIT_DIR and co.) never redirect the lookup to another repository", () => {
    const { repo, worktree } = repoWithWorktree();
    const other = repoWithWorktree().repo;
    const saved = process.env.GIT_DIR;
    process.env.GIT_DIR = join(other, ".git");
    try {
      expect(realEnrich.gitRepo?.(worktree)).toBe(repo);
      expect(realEnrich.gitBranch(worktree)).toBe("feat/x");
    } finally {
      if (saved === undefined) delete process.env.GIT_DIR;
      else process.env.GIT_DIR = saved;
    }
    const env = gitEnv({ GIT_DIR: "/x", GIT_WORK_TREE: "/y", GIT_CEILING_DIRECTORIES: "/z", PATH: "/bin", EMPTY: undefined });
    expect(env).toEqual({ GIT_CEILING_DIRECTORIES: "/z", PATH: "/bin" });
    expect(GIT_LOCAL_ENV).toContain("GIT_COMMON_DIR");
  });
});
