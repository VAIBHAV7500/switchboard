import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { HarnessAdapter } from "../types";
import { manifestAdapter } from "./adapter";
import { parseManifest } from "./schema";

export interface ManifestLoadResult { adapters: HarnessAdapter[]; errors: { file: string; errors: string[] }[] }
/** Read a complete registry snapshot, ignoring invalid or mismatched files. */
export function loadManifests(home: string): ManifestLoadResult {
  const dir = join(home, "harnesses");
  const adapters: HarnessAdapter[] = [], errors: ManifestLoadResult["errors"] = [];
  let files: string[];
  try { files = readdirSync(dir).filter(f => f.endsWith(".json")).sort(); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") errors.push({ file: dir, errors: [String(error)] });
    return { adapters, errors };
  }
  for (const file of files) {
    try {
      const path = join(dir, file);
      const stat = lstatSync(path);
      if (!stat.isFile()) { errors.push({ file, errors: ["not a regular file"] }); continue; }
      if (stat.size > 16384) { errors.push({ file, errors: ["manifest exceeds 16384 bytes"] }); continue; }
      const result = parseManifest(readFileSync(path, "utf8"));
      if (!result.ok) errors.push({ file, errors: result.errors });
      else if (file !== `${result.manifest.id}.json`) errors.push({ file, errors: ["filename must match manifest id"] });
      else adapters.push(manifestAdapter(result.manifest));
    } catch (error) { errors.push({ file, errors: [String(error)] }); }
  }
  return { adapters, errors };
}
/** Detect file changes as well as directory additions and removals. */
export function manifestSignature(home: string): string {
  const dir = join(home, "harnesses");
  try {
    return readdirSync(dir).filter(f => f.endsWith(".json")).sort().map(f => {
      try { const s = lstatSync(join(dir, f)); return s.isFile() ? `${f}:${s.mtimeMs}:${s.size}` : `${f}:non-regular`; }
      catch { return `${f}:missing`; }
    }).join("|");
  } catch { return ""; }
}
