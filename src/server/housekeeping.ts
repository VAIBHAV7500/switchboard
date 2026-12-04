/**
 * Keeps Switchboard's disk use bounded when it runs every day. Spool files hand events from hooks to the server;
 * once a file is fully read, its events live in the database (kept 30 days), so the file itself is kept
 * only a week for troubleshooting. A file the server hasn't finished reading is never removed.
 */
import { copyFileSync, existsSync, openSync, closeSync, readSync, readdirSync, rmSync, statSync, truncateSync } from "node:fs";
import { join } from "node:path";
import type { Store } from "./db";

const DAY_MS = 24 * 60 * 60 * 1000;
export const SPOOL_KEEP_MS = 7 * DAY_MS;
export const LOG_MAX_BYTES = 5 * 1024 * 1024;
/** Hooks write to the file named after the UTC day of the write. */
const SPOOL_FILE_RE = /^(\d{4}-\d{2}-\d{2})\.jsonl$/;

/** Deletes old, fully ingested spool files, including abandoned incomplete tails. */
export function pruneSpool(dir: string, store: Store, nowMs: number, keepMs = SPOOL_KEEP_MS): string[] {
  if (!existsSync(dir)) return [];
  const removed: string[] = [];
  for (const name of readdirSync(dir).sort()) {
    const day = name.match(SPOOL_FILE_RE)?.[1];
    if (!day || nowMs - (Date.parse(`${day}T00:00:00.000Z`) + DAY_MS) <= keepMs) continue;
    const path = join(dir, name);
    try {
      const stat = statSync(path);
      const offset = store.getOffset(name);
      if (offset !== stat.size) {
        if (offset > stat.size || nowMs - stat.mtimeMs <= keepMs) continue;
        // Only an abandoned partial line may be discarded: complete unread records must be ingested.
        const fd = openSync(path, "r");
        try {
          const buffer = Buffer.alloc(64 * 1024);
          let position = offset;
          let complete = false;
          while (position < stat.size) {
            const count = readSync(fd, buffer, 0, Math.min(buffer.length, stat.size - position), position);
            if (!count || buffer.subarray(0, count).includes(0x0a)) { complete = true; break; }
            position += count;
          }
          if (complete) continue;
        } finally {
          closeSync(fd);
        }
      }
      rmSync(path, { force: true });
      store.deleteOffset(name);
      removed.push(name);
    } catch {
      // A missing or inaccessible file must not prevent other files being pruned.
    }
  }
  return removed;
}

/** Copies and truncates a log over `maxBytes` to `<path>.1` (replacing an older one); returns whether it rotated. */
export function rotateLog(path: string, maxBytes = LOG_MAX_BYTES): boolean {
  try {
    if (statSync(path).size <= maxBytes) return false;
  } catch {
    return false;
  }
  copyFileSync(path, `${path}.1`);
  truncateSync(path, 0);
  return true;
}
