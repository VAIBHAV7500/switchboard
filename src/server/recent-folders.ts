import { readdir, stat, realpath, open } from "node:fs/promises";
import type { Dirent } from "node:fs";
import { tmpdir } from "node:os";
import { basename, isAbsolute, join, normalize, sep } from "node:path";
import type { SessionState } from "../core/types";
import { tildify } from "./folder-picker";

export interface RecentFolder { dir: string; name: string; lastUsed: string; repoRoot?: string }
export interface TranscriptEntry { cwd: string; lastUsedMs: number }
type CacheEntry = { key: string; cwd?: string };
export type TranscriptCache = Map<string, CacheEntry>;
const inside = (path: string, root: string) => path === root || path.startsWith(root.endsWith(sep) ? root : root + sep);

/** Inspect only the most recently changed project directories and bounded transcript prefixes. */
export async function scanTranscripts(projectsDir: string, cache: TranscriptCache): Promise<TranscriptEntry[]> {
  let names: Dirent[];
  try { names = await readdir(projectsDir, { withFileTypes: true }); } catch { return []; }
  const dirs = (await Promise.all(names.filter((d) => d.isDirectory()).map(async (d) => {
    const path = join(projectsDir, d.name);
    try { return { path, name: d.name, mtime: (await stat(path)).mtimeMs }; } catch { return undefined; }
  }))).filter((d): d is { path: string; name: string; mtime: number } => !!d)
    .sort((a, b) => b.mtime - a.mtime || a.name.localeCompare(b.name)).slice(0, 500);
  const active = new Set(dirs.map((d) => d.path));
  for (const key of cache.keys()) if (!active.has(key)) cache.delete(key);
  const results = await Promise.all(dirs.map(async ({ path }) => {
    try {
      const files = (await Promise.all((await readdir(path, { withFileTypes: true }))
        .filter((d) => d.isFile() && d.name.endsWith(".jsonl"))
        .map(async (d) => { try { const s = await stat(join(path, d.name)); return { name: d.name, mtime: s.mtimeMs, size: s.size }; } catch { return undefined; } })))
        .filter((f): f is { name: string; mtime: number; size: number } => !!f)
        .sort((a, b) => b.mtime - a.mtime || a.name.localeCompare(b.name)).slice(0, 3);
      if (!files.length) { cache.delete(path); return undefined; }
      const key = JSON.stringify(files);
      let item = cache.get(path);
      if (!item || item.key !== key) {
        let cwd: string | undefined;
        for (const file of files) {
          try {
            const handle = await open(join(path, file.name), "r");
            let text: string;
            try { const buffer = Buffer.alloc(64 * 1024); const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0); text = buffer.subarray(0, bytesRead).toString("utf8"); } finally { await handle.close(); }
            const match = text.match(/"cwd"\s*:\s*("(?:[^"\\]|\\.)*")/);
            if (match) {
              try { const value: unknown = JSON.parse(match[1]!); if (typeof value === "string" && isAbsolute(value)) cwd = value; } catch { /* malformed value */ }
            }
            if (cwd) break;
          } catch { /* a different transcript may still be readable */ }
        }
        item = { key, cwd }; cache.set(path, item);
      }
      return item.cwd ? { cwd: item.cwd, lastUsedMs: files[0]!.mtime } : undefined;
    } catch { cache.delete(path); return undefined; }
  }));
  return results.filter((entry): entry is TranscriptEntry => !!entry);
}

/** Merge lexical folder identities, while resolving real paths only for temporary-directory checks. */
export async function mergeRecentFolders(sessions: Pick<SessionState, "cwd" | "repoRoot" | "statusTs" | "endedAt">[], transcripts: TranscriptEntry[], options: { home: string; tmpRoots: string[]; isDir?: (dir: string) => Promise<boolean>; realpath?: (dir: string) => Promise<string> }): Promise<RecentFolder[]> {
  const resolveReal = options.realpath ?? realpath;
  const roots = (await Promise.all(options.tmpRoots.map(async (root) => { try { return await resolveReal(root); } catch { return undefined; } }))).filter((root): root is string => !!root);
  const entries = new Map<string, { ms: number; repoRoot?: string }>();
  const add = (cwd: string, ms: number, repoRoot?: string) => {
    if (!isAbsolute(cwd) || !Number.isFinite(ms)) return;
    const dir = normalize(cwd); const existing = entries.get(dir);
    if (!existing || ms > existing.ms) entries.set(dir, { ms, repoRoot: repoRoot && isAbsolute(repoRoot) ? normalize(repoRoot) : existing?.repoRoot });
    else if (!existing.repoRoot && repoRoot && isAbsolute(repoRoot)) existing.repoRoot = normalize(repoRoot);
  };
  for (const s of sessions) add(s.cwd, Date.parse(s.endedAt ?? s.statusTs), s.repoRoot);
  for (const t of transcripts) add(t.cwd, t.lastUsedMs);
  const folders = await Promise.all([...entries].map(async ([dir, entry]) => {
    try {
      const real = await resolveReal(dir);
      if (roots.some((root) => inside(real, root))) return undefined;
      if (!(await (options.isDir ?? (async (p) => (await stat(p)).isDirectory()))(dir))) return undefined;
      return { dir: tildify(dir, options.home), name: basename(dir) || dir, lastUsed: new Date(entry.ms).toISOString(), ...(entry.repoRoot && entry.repoRoot !== dir ? { repoRoot: tildify(entry.repoRoot, options.home) } : {}) };
    } catch { return undefined; }
  }));
  return folders.filter((folder): folder is RecentFolder => !!folder).sort((a, b) => b.lastUsed.localeCompare(a.lastUsed) || a.dir.localeCompare(b.dir)).slice(0, 200);
}

export function createRecentFolders(options: { home: string; projectsDir: string; listSessions: () => SessionState[] }): () => Promise<RecentFolder[]> {
  const cache: TranscriptCache = new Map();
  let pending: Promise<RecentFolder[]> | undefined;
  return () => {
    if (!pending) {
      pending = (async () => mergeRecentFolders(options.listSessions(), await scanTranscripts(options.projectsDir, cache), { home: options.home, tmpRoots: ["/tmp", "/private/tmp", "/var/folders", "/private/var/folders", tmpdir()] }))().finally(() => { pending = undefined; });
    }
    return pending;
  };
}
