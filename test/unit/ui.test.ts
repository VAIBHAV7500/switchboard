import { beforeAll, describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { buildUi, resolveAsset, serveUi } from "../../src/server/ui";
import { REPO, tmp } from "../helpers";

let outdir: string;
/** The script index.html loads; other chunks are fetched only when the code needs them. */
const entryScript = () => readFileSync(join(outdir, "index.html"), "utf8").match(/src="\.\/(chunk-[a-z0-9]+\.js)"/)?.[1] ?? "";

beforeAll(async () => {
  outdir = join(tmp("sbui-"), "ui");
  const result = await buildUi(outdir);
  if (!result.ok) throw new Error(result.error);
}, 60_000);

describe("buildUi", () => {
  test("emits index.html referencing hashed JS and CSS, with the theme utilities compiled", () => {
    const files = readdirSync(outdir);
    const html = readFileSync(join(outdir, "index.html"), "utf8");
    const css = files.find((f) => f.endsWith(".css")) ?? "";
    expect(html).toMatch(/src="\.\/chunk-[a-z0-9]+\.js"/);
    expect(html).toContain(css);
    const cssText = readFileSync(join(outdir, css), "utf8");
    for (const cls of ["bg-background", "bg-attention", "text-active-foreground", "line-clamp-2"]) expect(cssText).toContain(`.${cls}`);
    // xterm.js's own stylesheet (imported from styles.css) must ship, or the terminal renders broken.
    for (const cls of ["xterm", "xterm-helper-textarea", "xterm-viewport"]) expect(cssText).toContain(`.${cls}`);
  });

  test("ships the Switchboard tab icon: a hashed SVG the page links to, served as an image", () => {
    const html = readFileSync(join(outdir, "index.html"), "utf8");
    const icon = html.match(/<link rel="icon" href="\.\/(favicon-[a-z0-9]+\.svg)" type="image\/svg\+xml"/)?.[1] ?? "";
    expect(icon).toMatch(/^favicon-[a-z0-9]+\.svg$/);
    expect(readdirSync(outdir)).toContain(icon);
    const res = serveUi(outdir, `/${icon}`);
    expect(res?.status).toBe(200);
    expect(res?.headers.get("content-type")).toStartWith("image/svg+xml");
  });

  test("the CSS comes from web/ alone, whatever folder the server starts in", () => {
    // Started from another folder (e.g. `cd /tmp && sb start`), Tailwind used to scan that folder for class
    // names: unrelated files could crash the build or add CSS. A stray class here must not reach the output.
    const cwd = tmp("sbcwd-");
    writeFileSync(join(cwd, "stray.html"), '<div class="tracking-[0.37em]"></div>');
    const out = join(tmp("sbui-"), "ui");
    const script = `const { buildUi } = await import(${JSON.stringify(join(REPO, "src", "server", "ui.ts"))}); console.log(JSON.stringify(await buildUi(${JSON.stringify(out)})));`;
    const run = Bun.spawnSync([process.execPath, "-e", script], { cwd, stdout: "pipe", stderr: "pipe" });
    expect(run.stdout.toString().trim()).toBe('{"ok":true}');
    const css = readdirSync(out)
      .filter((f) => f.endsWith(".css"))
      .map((f) => readFileSync(join(out, f), "utf8"))
      .join("");
    for (const cls of ["bg-background", "bg-attention", "line-clamp-2", "xterm"]) expect(css).toContain(`.${cls}`);
    expect(css).not.toContain("37em"); // minified: `.tracking-\[0\.37em\]{letter-spacing:.37em}`
  }, 60_000);

  test("mermaid (large) ships as its own chunks, fetched only when a diagram is drawn, not in the script every page loads", () => {
    // A string from mermaid's own code (its config guard), never from the dashboard's.
    const MERMAID_CORE = "Denied attempt to modify a secure key";
    const entry = entryScript();
    expect(entry).not.toBe("");
    expect(readFileSync(join(outdir, entry), "utf8")).not.toContain(MERMAID_CORE);
    const chunk = readdirSync(outdir).find((f) => f.endsWith(".js") && f !== entry && readFileSync(join(outdir, f), "utf8").includes(MERMAID_CORE));
    expect(chunk).toBeString();
    expect(serveUi(outdir, `/${chunk}`)?.status).toBe(200);
  });

  test("reports a failure instead of throwing", async () => {
    const dir = tmp("sbbad-");
    const entry = join(dir, "index.html");
    writeFileSync(entry, '<script type="module" src="./missing.tsx"></script>');
    const result = await buildUi(join(dir, "out"), entry);
    expect(result.ok).toBe(false);
    expect(result.error).toBeString();
  });
});

describe("serveUi / resolveAsset", () => {
  test("serves index.html (no-cache + CSP) and hashed assets (immutable)", async () => {
    const html = serveUi(outdir, "/");
    expect(html?.headers.get("cache-control")).toBe("no-cache");
    expect(html?.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
    // Thumbnails of attached files are blob: images; scripts still come only from 'self' (default-src, no script-src).
    expect(html?.headers.get("content-security-policy")).toMatch(/img-src [^;]*\bblob:/);
    expect(html?.headers.get("content-security-policy")).not.toMatch(/(default|script)-src [^;]*blob:/);
    const js = entryScript();
    const asset = serveUi(outdir, `/${js}`);
    expect(asset?.headers.get("cache-control")).toContain("immutable");
    expect(asset?.headers.get("content-type") ?? "").toContain("javascript");
    expect((await asset?.text())?.length ?? 0).toBeGreaterThan(10_000);
  });

  test("never resolves outside the output directory", () => {
    for (const path of ["/../package.json", "/%2e%2e/package.json", "/..%2f..%2fpackage.json", "/a/../../x", "/%00", "/%E0%A4%A"]) {
      expect(resolveAsset(outdir, path)).toBeUndefined();
    }
  });

  test("missing files and directories are not served", () => {
    expect(serveUi(outdir, "/nope.js")).toBeUndefined();
    expect(resolveAsset(outdir, "/.")).toBeUndefined();
  });
});
