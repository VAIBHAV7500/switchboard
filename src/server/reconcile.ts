/**
 * Rejecting or interrupting a permission prompt in the terminal fires NO hook (verified on
 * Claude Code 2.1.326), so a session would stay `needs_approval` until the next prompt.
 * Claude Code does record the rejection in the transcript; this looks for that positive evidence
 * after the prompt's timestamp. Conservative by design: no marker → keep `needs_approval`
 * (a stale alert is acceptable; silently clearing a live prompt is not).
 */
import { closeSync, fstatSync, openSync, readSync, statSync } from "node:fs";
import { isRecord } from "../core/json";
import type { SessionState } from "../core/types";
import type { Store } from "./db";
import { adapterFor } from "../harness/registry";

export const REJECTION_MARKERS = ["[Request interrupted by user for tool use]", "The user doesn't want to proceed with this tool use"];
export const TAIL_BYTES = 64 * 1024;

export interface TranscriptReader {
  mtimeMs(path: string): number | undefined;
  tail(path: string, bytes: number): string;
}

export const fsReader: TranscriptReader = {
  mtimeMs(path) {
    try {
      return statSync(path).mtimeMs;
    } catch {
      return undefined;
    }
  },
  tail(path, bytes) {
    const fd = openSync(path, "r");
    try {
      const size = fstatSync(fd).size;
      const length = Math.min(size, bytes);
      const buf = Buffer.alloc(length);
      readSync(fd, buf, 0, length, size - length);
      return buf.toString("utf8");
    } finally {
      closeSync(fd);
    }
  },
};

function timestampOf(line: string): string | undefined {
  try {
    const entry: unknown = JSON.parse(line);
    return isRecord(entry) && typeof entry.timestamp === "string" ? entry.timestamp : undefined;
  } catch {
    return undefined;
  }
}

const INTERRUPTED = REJECTION_MARKERS[0];
const DECLINED = REJECTION_MARKERS[1];

/**
 * Whether a transcript line is Claude Code's own record of a rejected tool use: a user entry with the
 * exact interruption text, or an error tool result that starts with the decline message. Matching the
 * structure (not the text anywhere in the line) keeps a tool's output that quotes these words from
 * looking like a rejection.
 */
export function isRejection(line: string): boolean {
  if (!REJECTION_MARKERS.some((marker) => line.includes(marker))) return false;
  let entry: unknown;
  try {
    entry = JSON.parse(line);
  } catch {
    return false;
  }
  if (!isRecord(entry) || entry.type !== "user" || !isRecord(entry.message) || !Array.isArray(entry.message.content)) return false;
  return entry.message.content.some((block: unknown) => {
    if (!isRecord(block)) return false;
    if (block.type === "text") return typeof block.text === "string" && block.text.trim() === INTERRUPTED;
    return block.type === "tool_result" && block.is_error === true && typeof block.content === "string" && block.content.startsWith(DECLINED ?? "");
  });
}

/** Timestamp of the earliest rejection at or after `sinceIso`, if any. */
export function rejectionSince(tail: string, sinceIso: string): string | undefined {
  for (const line of tail.split("\n")) {
    if (!isRejection(line)) continue;
    const ts = timestampOf(line);
    if (ts && ts >= sinceIso) return ts;
  }
  return undefined;
}

export function reconcileSession(s: SessionState, reader: TranscriptReader): SessionState | undefined {
  if (s.status !== "needs_approval" || !s.pendingPermission || !s.transcriptPath) return undefined;
  const mtime = reader.mtimeMs(s.transcriptPath);
  if (mtime === undefined || mtime < Date.parse(s.pendingPermission.since)) return undefined;
  let rejectedAt: string | undefined;
  try {
    rejectedAt = rejectionSince(reader.tail(s.transcriptPath, TAIL_BYTES), s.pendingPermission.since);
  } catch {
    return undefined;
  }
  if (!rejectedAt) return undefined;
  return { ...s, status: "waiting_for_input", statusTs: rejectedAt, pendingPermission: undefined, currentActivity: undefined };
}

export function reconcile(store: Store, reader: TranscriptReader = fsReader): string[] {
  const changed: string[] = [];
  for (const session of store.liveSessions()) {
    if (!adapterFor(session).transcript?.reconcile) continue;
    const next = reconcileSession(session, reader);
    if (!next) continue;
    store.putSession(next);
    changed.push(session.sessionId);
  }
  return changed;
}
