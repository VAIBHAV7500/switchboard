import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mergeRecentFolders, scanTranscripts, type TranscriptCache } from "../../src/server/recent-folders";

describe("recent folders", () => {
  test("merges lexical paths, uses endedAt, filters real temporary roots, and caps results", async () => {
    const sessions = [
      { cwd: "/home/me/work/../work/app", repoRoot: "/home/me/work", statusTs: "2025-01-01T00:00:00Z", endedAt: "2024-01-01T00:00:00Z" },
      { cwd: "/alias", statusTs: "2025-01-01T00:00:00Z" },
      { cwd: "/tmpish", statusTs: "2025-01-01T00:00:00Z" },
      { cwd: "/gone", statusTs: "2025-01-01T00:00:00Z" },
    ];
    const folders = await mergeRecentFolders(sessions, [{ cwd: "/home/me/work/app", lastUsedMs: Date.parse("2026-01-01") }], {
      home: "/home/me", tmpRoots: ["/tmp"], realpath: async (p) => p === "/alias" ? "/tmp/secret" : p,
      isDir: async (p) => p !== "/gone",
    });
    expect(folders).toEqual([
      { dir: "~/work/app", name: "app", lastUsed: "2026-01-01T00:00:00.000Z", repoRoot: "~/work" },
      { dir: "/tmpish", name: "tmpish", lastUsed: "2025-01-01T00:00:00.000Z" },
    ]);
    const many = Array.from({ length: 210 }, (_, i) => ({ cwd: `/work/${i}`, statusTs: new Date(i * 1000).toISOString() }));
    expect(await mergeRecentFolders(many, [], { home: "/home/me", tmpRoots: [], realpath: async (p) => p, isDir: async () => true })).toHaveLength(200);
  });

  test("reads bounded prefixes, falls back across transcripts, invalidates cache and handles missing roots", async () => {
    const root = await mkdtemp(join(tmpdir(), "recent-folders-test-"));
    try {
      const dir = join(root, "project"); await mkdir(dir);
      const newest = join(dir, "new.jsonl"), older = join(dir, "old.jsonl");
      await writeFile(newest, '{"cwd":"relative"}\n{"cwd":"/ignored"}\n');
      await writeFile(older, '{"cwd":"/work/first"}\n');
      await utimes(older, 100, 100); await utimes(newest, 200, 200);
      const cache: TranscriptCache = new Map();
      expect(await scanTranscripts(root, cache)).toEqual([{ cwd: "/work/first", lastUsedMs: 200000 }]);
      await writeFile(newest, '{"cwd":"/work/second"}\n'); await utimes(newest, 200, 200);
      expect(await scanTranscripts(root, cache)).toEqual([{ cwd: "/work/second", lastUsedMs: 200000 }]);
      await writeFile(newest, "x".repeat(65536) + '{"cwd":"/outside-prefix"}'); await utimes(newest, 200, 200);
      expect((await scanTranscripts(root, cache))[0]?.cwd).toBe("/work/first");
      expect(await scanTranscripts(join(root, "missing"), cache)).toEqual([]);
    } finally { await rm(root, { recursive: true, force: true }); }
  });
});
