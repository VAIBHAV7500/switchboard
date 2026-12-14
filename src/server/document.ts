import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from "node:fs";
import { basename, isAbsolute } from "node:path";
import { documentFormat } from "../core/documents";
import type { SessionDocument } from "../core/types";
import { detectArtifacts } from "./detect-artifacts";

export const DOCUMENT_MAX = 1024 * 1024;
type DocumentResult = { status: number; body: SessionDocument | { error: string; gone?: true; binary?: true } };

/** Only files recorded as this session's artifacts can be read. */
export function readDocument(transcript: string | undefined, path: string): DocumentResult {
  if (!path || !isAbsolute(path) || path.includes("\0")) return { status: 400, body: { error: "invalid path" } };
  if (!transcript?.endsWith(".jsonl") || !detectArtifacts(transcript).some((a) => (a.kind === "plan" || a.kind === "file") && a.value === path)) {
    return { status: 404, body: { error: "not an artifact of this session" } };
  }
  const format = documentFormat(path);
  if (!format) return { status: 415, body: { error: "this kind of file can't be shown here" } };
  let fd: number | undefined;
  try {
    const before = lstatSync(path);
    if (before.isSymbolicLink()) return { status: 403, body: { error: "symlinks aren't opened" } };
    if (!before.isFile()) return { status: 415, body: { error: "this kind of file can't be shown here" } };
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = fstatSync(fd);
    if (!stat.isFile()) return { status: 415, body: { error: "this kind of file can't be shown here" } };
    const bytes = Buffer.alloc(DOCUMENT_MAX);
    let length = 0;
    while (length < bytes.length) {
      const n = readSync(fd, bytes, length, bytes.length - length, null);
      if (!n) break;
      length += n;
    }
    const truncated = stat.size > DOCUMENT_MAX;
    const content = bytes.subarray(0, Math.min(length, DOCUMENT_MAX));
    if (content.includes(0)) return { status: 415, body: { error: "binary", binary: true } };
    const text = new TextDecoder().decode(content, { stream: truncated });
    return { status: 200, body: { path, name: basename(path), format, text, size: stat.size, mtime: stat.mtime.toISOString(), truncated } };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ELOOP") return { status: 403, body: { error: "symlinks aren't opened" } };
    if (code === "ENOENT" || code === "ENOTDIR") return { status: 404, body: { error: "gone", gone: true } };
    return { status: 403, body: { error: "document cannot be read" } };
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}
