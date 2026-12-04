/**
 * Builds the dashboard (web/) with Bun.build + Tailwind at server start, and serves the output.
 * A programmatic build is used because bunfig.toml plugin config depends on the cwd.
 * UI assets carry no data, so they are public; every data route stays token-protected.
 */
import tailwind from "bun-plugin-tailwind";
import { existsSync, readFileSync, rmSync, statSync } from "node:fs";
import { join, resolve, sep } from "node:path";

export const WEB_INDEX = join(import.meta.dir, "..", "..", "web", "index.html");

export interface UiBuild {
  ok: boolean;
  error?: string;
}

const HTML_HEADERS = {
  "Cache-Control": "no-cache",
  // blob: images are the message box's thumbnails of attached files; only this page's own scripts can make one.
  "Content-Security-Policy":
    "default-src 'self'; connect-src 'self'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
  "X-Frame-Options": "DENY",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "Cross-Origin-Opener-Policy": "same-origin",
};
const ASSET_HEADERS = { "Cache-Control": "public, max-age=31536000, immutable", "X-Content-Type-Options": "nosniff" };

export async function buildUi(outdir: string, entry = WEB_INDEX): Promise<UiBuild> {
  try {
    rmSync(outdir, { recursive: true, force: true });
    const result = await Bun.build({
      entrypoints: [entry],
      outdir,
      plugins: [tailwind],
      minify: true,
      // A dynamic import() becomes its own chunk, so mermaid (large) loads only when a diagram is shown.
      splitting: true,
      target: "browser",
      define: { "process.env.NODE_ENV": JSON.stringify("production") },
    });
    return result.success ? { ok: true } : { ok: false, error: result.logs.map(String).join("\n") };
  } catch (e) {
    return { ok: false, error: String(e) };
  }
}

/** Map a request path to a file inside outdir; never resolves outside it. */
export function resolveAsset(outdir: string, pathname: string): string | undefined {
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return undefined;
  }
  if (decoded.includes("\0")) return undefined;
  const root = resolve(outdir);
  const full = resolve(root, `.${decoded === "/" ? "/index.html" : decoded}`);
  if (!full.startsWith(root + sep)) return undefined;
  if (!existsSync(full) || !statSync(full).isFile()) return undefined;
  return full;
}

export function serveUi(outdir: string, pathname: string): Response | undefined {
  const path = resolveAsset(outdir, pathname);
  if (!path) return undefined;
  return new Response(Bun.file(path), { headers: path.endsWith(".html") ? HTML_HEADERS : ASSET_HEADERS });
}

/** The built dashboard's script file (content-hashed by Bun, so it changes exactly when the bundle does). */
export function bundleName(outdir: string): string | undefined {
  try {
    return readFileSync(join(outdir, "index.html"), "utf8").match(/<script[^>]*\ssrc="\.\/(chunk-[\w-]+\.js)"/)?.[1];
  } catch {
    return undefined;
  }
}
