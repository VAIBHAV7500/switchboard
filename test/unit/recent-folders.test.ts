import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import type { SessionState } from "../../src/core/types";
import { createRecentFolders, mergeRecentFolders, scanTranscripts, type TranscriptCache } from "../../src/server/recent-folders";

const options = { home: "/home/me", tmpRoots: [] as string[], realpath: async (p: string) => p, isDir: async () => true };
const session = (cwd: string, statusTs = "2025-01-01T00:00:00Z") => ({ cwd, statusTs });

async function withProject(fn: (root: string, project: string) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), "recent-folders-test-"));
  try {
    const project = join(root, "project");
    await mkdir(project);
    await fn(root, project);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

describe("recent folders", () => {
  test("deduplicates normalized cwd and keeps newest lastUsed", async () => {
    const result = await mergeRecentFolders([session("/work/a/../app")], [{ cwd: "/work/app", lastUsedMs: Date.parse("2026-01-01") }], options);
    expect(result).toHaveLength(1);
    expect(result[0]?.lastUsed).toBe("2026-01-01T00:00:00.000Z");
  });
  test("prefers endedAt over statusTs", async () => {
    const result = await mergeRecentFolders([{ ...session("/work/app"), endedAt: "2024-01-01T00:00:00Z" }], [], options);
    expect(result[0]?.lastUsed).toBe("2024-01-01T00:00:00.000Z");
  });
  test("includes repoRoot only when it differs", async () => {
    const result = await mergeRecentFolders([{ ...session("/work/a"), repoRoot: "/work" }, { ...session("/work/b"), repoRoot: "/work/b" }], [], options);
    expect(result.find((f) => f.name === "a")?.repoRoot).toBe("/work");
    expect(result.find((f) => f.name === "b")?.repoRoot).toBeUndefined();
  });
  test("tildifies folders under home", async () => {
    expect((await mergeRecentFolders([session("/home/me/work")], [], options))[0]?.dir).toBe("~/work");
  });
  test("excludes a real symlink into a temporary root", async () => {
    await withProject(async (root, project) => {
      const alias = join(root, "alias");
      await symlink(project, alias);
      expect(await mergeRecentFolders([session(alias)], [], { home: "/", tmpRoots: [project] })).toEqual([]);
    });
  });
  test("keeps a sibling sharing a temporary root prefix", async () => {
    await withProject(async (root, project) => {
      const sibling = `${project}ish`;
      await mkdir(sibling);
      expect(await mergeRecentFolders([session(sibling)], [], { home: "/", tmpRoots: [project] })).toHaveLength(1);
    });
  });
  test("drops missing paths and non-directories", async () => {
    await withProject(async (root) => {
      const file = join(root, "file");
      await writeFile(file, "x");
      expect(await mergeRecentFolders([session(file), session(join(root, "missing"))], [], { home: "/", tmpRoots: [] })).toEqual([]);
    });
  });
  test("caps results at 200", async () => {
    const many = Array.from({ length: 210 }, (_, i) => session(`/work/${i}`, new Date(i * 1000).toISOString()));
    expect(await mergeRecentFolders(many, [], options)).toHaveLength(200);
  });
  test("returns sessions when the projects root is missing", async () => {
    await withProject(async (root) => {
      const get = createRecentFolders({ home: homedir(), projectsDir: join(root, "missing"), listSessions: () => [session(homedir()) as SessionState] });
      expect((await get()).map((f) => f.dir)).toContain("~");
    });
  });
  test("ignores a first cwd beyond 64 KiB", async () => {
    await withProject(async (root, project) => {
      await writeFile(join(project, "new.jsonl"), "x".repeat(65536) + '{"cwd":"/outside"}');
      expect(await scanTranscripts(root, new Map())).toEqual([]);
    });
  });
  test("falls back to an older transcript", async () => {
    await withProject(async (root, project) => {
      const newest = join(project, "new.jsonl");
      const older = join(project, "old.jsonl");
      await writeFile(newest, '{"cwd":"relative"}');
      await writeFile(older, '{"cwd":"/work/first"}');
      await utimes(older, 100, 100);
      await utimes(newest, 200, 200);
      expect(await scanTranscripts(root, new Map())).toEqual([{ cwd: "/work/first", lastUsedMs: 200000 }]);
    });
  });
  test("invalidates the cache when the newest file changes", async () => {
    await withProject(async (root, project) => {
      const file = join(project, "new.jsonl");
      const cache: TranscriptCache = new Map();
      await writeFile(file, '{"cwd":"/first"}');
      expect((await scanTranscripts(root, cache))[0]?.cwd).toBe("/first");
      await writeFile(file, '{"cwd":"/second-longer"}');
      expect((await scanTranscripts(root, cache))[0]?.cwd).toBe("/second-longer");
    });
  });
  test("concurrent factory calls share a scan", async () => {
    await withProject(async (root) => {
      const get = createRecentFolders({ home: homedir(), projectsDir: root, listSessions: () => [] });
      const first = get();
      const second = get();
      expect(second).toBe(first);
      await first;
    });
  });
});
