import { readdir, stat, realpath, open } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, isAbsolute, join, normalize, sep } from "node:path";
import type { SessionState } from "../core/types";
import { tildify } from "./folder-picker";

export interface RecentFolder { dir: string; name: string; lastUsed: string; repoRoot?: string }
export interface TranscriptEntry { cwd: string; lastUsedMs: number }
type CacheEntry = { key: string; cwd?: string };
export type TranscriptCache = Map<string, CacheEntry>;
type ProjectDir = { path: string; name: string; mtime: number };
type TranscriptFile = { name: string; mtime: number; size: number };
type FolderEntry = { ms: number; repoRoot?: string };
type MergeOptions = { home: string; tmpRoots: string[]; isDir?: (dir: string) => Promise<boolean>; realpath?: (dir: string) => Promise<string> };
const inside = (path: string, root: string) => path === root || path.startsWith(root.endsWith(sep) ? root : root + sep);

/** Bound simultaneous project scans to avoid exhausting file descriptors. */
async function mapLimited<T, U>(items: T[], fn: (item: T) => Promise<U>): Promise<U[]> {
  const results: U[] = [];
  for (let i = 0; i < items.length; i += 16) {
    results.push(...await Promise.all(items.slice(i, i + 16).map(fn)));
  }
  return results;
}

async function listProjectDirs(projectsDir: string): Promise<ProjectDir[]> {
  try {
    const names = await readdir(projectsDir, { withFileTypes: true });
    const dirs = await mapLimited(names.filter((d) => d.isDirectory()), async (d) => {
      const path = join(projectsDir, d.name);
      try {
        return { path, name: d.name, mtime: (await stat(path)).mtimeMs };
      } catch {
        return undefined;
      }
    });
    return dirs.filter((d): d is ProjectDir => !!d)
      .sort((a, b) => b.mtime - a.mtime || a.name.localeCompare(b.name)).slice(0, 500);
  } catch {
    return [];
  }
}

async function newestTranscripts(path: string): Promise<TranscriptFile[]> {
  const names = await readdir(path, { withFileTypes: true });
  const files = await mapLimited(names.filter((d) => d.isFile() && d.name.endsWith(".jsonl")), async (d) => {
    try {
      const s = await stat(join(path, d.name));
      return { name: d.name, mtime: s.mtimeMs, size: s.size };
    } catch {
      return undefined;
    }
  });
  return files.filter((f): f is TranscriptFile => !!f)
    .sort((a, b) => b.mtime - a.mtime || a.name.localeCompare(b.name)).slice(0, 3);
}

async function readCwd(file: string): Promise<string | undefined> {
  try {
    const handle = await open(file, "r");
    let text: string;
    try {
      const buffer = Buffer.alloc(64 * 1024);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
      text = buffer.subarray(0, bytesRead).toString("utf8");
    } finally {
      await handle.close();
    }
    const match = text.match(/"cwd"\s*:\s*("(?:[^"\\]|\\.)*")/);
    if (!match) return undefined;
    const value: unknown = JSON.parse(match[1]!);
    return typeof value === "string" && isAbsolute(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

async function scanProjectDir(path: string, cache: TranscriptCache): Promise<TranscriptEntry | undefined> {
  try {
    const files = await newestTranscripts(path);
    if (!files.length) {
      cache.delete(path);
      return undefined;
    }
    const key = JSON.stringify(files);
    let item = cache.get(path);
    if (!item || item.key !== key) {
      let cwd: string | undefined;
      for (const file of files) {
        cwd = await readCwd(join(path, file.name));
        if (cwd) break;
      }
      item = { key, cwd };
      cache.set(path, item);
    }
    return item.cwd ? { cwd: item.cwd, lastUsedMs: files[0]!.mtime } : undefined;
  } catch {
    cache.delete(path);
    return undefined;
  }
}

/** Inspect only the most recently changed project directories and bounded transcript prefixes. */
export async function scanTranscripts(projectsDir: string, cache: TranscriptCache): Promise<TranscriptEntry[]> {
  const dirs = await listProjectDirs(projectsDir);
  const active = new Set(dirs.map((d) => d.path));
  for (const key of cache.keys()) {
    if (!active.has(key)) cache.delete(key);
  }
  const results = await mapLimited(dirs, ({ path }) => scanProjectDir(path, cache));
  return results.filter((entry): entry is TranscriptEntry => !!entry);
}

function addFolder(entries: Map<string, FolderEntry>, cwd: string, ms: number, repoRoot?: string): void {
  if (!isAbsolute(cwd) || !Number.isFinite(ms)) return;
  const dir = normalize(cwd);
  const existing = entries.get(dir);
  const root = repoRoot && isAbsolute(repoRoot) ? normalize(repoRoot) : undefined;
  if (!existing || ms > existing.ms) entries.set(dir, { ms, repoRoot: root ?? existing?.repoRoot });
  else if (!existing.repoRoot && root) existing.repoRoot = root;
}

async function checkedFolder(dir: string, entry: FolderEntry, roots: string[], options: MergeOptions): Promise<RecentFolder | undefined> {
  try {
    const real = await (options.realpath ?? realpath)(dir);
    if (roots.some((root) => inside(real, root))) return undefined;
    const isDir = options.isDir ?? (async (path: string) => (await stat(path)).isDirectory());
    if (!await isDir(dir)) return undefined;
    return {
      dir: tildify(dir, options.home),
      name: basename(dir) || dir,
      lastUsed: new Date(entry.ms).toISOString(),
      ...(entry.repoRoot && entry.repoRoot !== dir ? { repoRoot: tildify(entry.repoRoot, options.home) } : {}),
    };
  } catch {
    return undefined;
  }
}

/** Merge lexical folder identities, while resolving real paths only for temporary-directory checks. */
export async function mergeRecentFolders(sessions: Pick<SessionState, "cwd" | "repoRoot" | "statusTs" | "endedAt">[], transcripts: TranscriptEntry[], options: MergeOptions): Promise<RecentFolder[]> {
  const resolveReal = options.realpath ?? realpath;
  const resolvedRoots = await Promise.all(options.tmpRoots.map(async (root) => {
    try {
      return await resolveReal(root);
    } catch {
      return undefined;
    }
  }));
  const roots = resolvedRoots.filter((root): root is string => !!root);
  const entries = new Map<string, FolderEntry>();
  for (const s of sessions) {
    addFolder(entries, s.cwd, Date.parse(s.endedAt ?? s.statusTs), s.repoRoot);
  }
  for (const t of transcripts) {
    addFolder(entries, t.cwd, t.lastUsedMs);
  }
  const folders = await Promise.all([...entries].map(([dir, entry]) => checkedFolder(dir, entry, roots, options)));
  return folders.filter((folder): folder is RecentFolder => !!folder)
    .sort((a, b) => b.lastUsed.localeCompare(a.lastUsed) || a.dir.localeCompare(b.dir)).slice(0, 200);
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
