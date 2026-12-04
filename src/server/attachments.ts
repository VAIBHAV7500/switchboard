/**
 * Files attached to a message from the dashboard. Each is saved as <uploads>/<16 hex>/<safe name> and handed to
 * Claude Code by path (see promptInputCommands): an image's bare path becomes Claude's own [Image #N] attachment,
 * any other file an `@` mention. Claude reads them when the message goes in, so housekeeping removes them after a week.
 */
import { randomBytes } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { extname, join, relative, sep } from "node:path";
import type { InputAttachment } from "./tmux";

export const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024;
export const MAX_ATTACHMENTS = 10;
export const UPLOADS_KEEP_MS = 7 * 24 * 60 * 60 * 1000;
const NAME_MAX = 80;
const FOLDER_RE = /^[0-9a-f]{16}$/;
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
/** The image types Claude Code attaches from a pasted path. */
const IMAGE_RE = /\.(png|jpe?g|gif|webp)$/i;
const EXT_BY_TYPE: Record<string, string> = { "image/png": ".png", "image/jpeg": ".jpg", "image/gif": ".gif", "image/webp": ".webp", "application/pdf": ".pdf", "text/plain": ".txt" };

export interface SavedAttachment {
  path: string;
  name: string;
  size: number;
  image: boolean;
}

export const isImageName = (name: string): boolean => IMAGE_RE.test(name);

/**
 * A name Claude can be handed unquoted: the base name's letters, digits, dots, dashes and underscores (anything
 * else becomes _), at most 80 characters (keeping the end, so the extension), starting with a letter or digit.
 * A name without an extension gets one from the file's type, so a pasted screenshot is still seen as an image.
 */
export function attachmentName(raw: string | null | undefined, type?: string | null): string {
  const ext = EXT_BY_TYPE[(type ?? "").split(";")[0]?.trim().toLowerCase() ?? ""] ?? "";
  const base = (raw ?? "").split(/[\\/]/).pop() ?? "";
  const safe = base.replace(/[^A-Za-z0-9._-]/g, "_").slice(-NAME_MAX).replace(/^[^A-Za-z0-9]+/, "");
  if (!NAME_RE.test(safe)) return `file${ext}`;
  return extname(safe) ? safe : `${safe}${ext}`;
}

/** Saves `bytes` in a new folder of its own under `dir` (both private to this user) and answers where. */
export function saveAttachment(dir: string, name: string, bytes: Uint8Array): SavedAttachment {
  const folder = join(dir, randomBytes(8).toString("hex"));
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const path = join(folder, name);
  writeFileSync(path, bytes, { mode: 0o600, flag: "wx" });
  return { path, name, size: bytes.byteLength, image: isImageName(name) };
}

/** `path` as an attachment if it is one this server saved: a plain file directly inside one of `dir`'s folders. */
export function savedAttachment(dir: string, path: unknown): InputAttachment | undefined {
  if (typeof path !== "string") return undefined;
  const [folder, name, ...rest] = relative(dir, path).split(sep);
  if (!folder || !name || rest.length || !FOLDER_RE.test(folder) || !NAME_RE.test(name) || join(dir, folder, name) !== path) return undefined;
  try {
    if (!lstatSync(path).isFile()) return undefined;
  } catch {
    return undefined;
  }
  return { path, image: isImageName(name) };
}

/** Removes the upload folders last changed more than `keepMs` ago; returns their names. */
export function pruneUploads(dir: string, nowMs: number, keepMs = UPLOADS_KEEP_MS): string[] {
  if (!existsSync(dir)) return [];
  const removed: string[] = [];
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    let changedMs: number;
    try {
      // lstat: a dangling link mustn't stop the rest of the sweep.
      changedMs = lstatSync(path).mtimeMs;
    } catch {
      continue;
    }
    if (!FOLDER_RE.test(name) || nowMs - changedMs <= keepMs) continue;
    rmSync(path, { recursive: true, force: true });
    removed.push(name);
  }
  return removed;
}
