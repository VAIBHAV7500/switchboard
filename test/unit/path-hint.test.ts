import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { onPath, pathHint, resolveBinDir } from "../../src/cli/path-hint";
import { REPO } from "../helpers";

const home = "/Users/x";
const binDir = "/Users/x/.bun/bin";
const hint = (path: string, shell?: string, dir = binDir) => pathHint({ binDir: dir, path, shell, home });

describe("postinstall PATH hint", () => {
  test("returns nothing when the bin directory is on PATH", () => expect(hint(`/usr/bin:${binDir}`)).toBeUndefined());
  test("accepts trailing slashes", () => {
    expect(hint(`${binDir}/`)).toBeUndefined();
    expect(onPath("/", "//")).toBe(true);
  });
  test("does not match a prefix lookalike", () => expect(hint(`${binDir}-old`)).toBeDefined());
  test("handles an empty PATH", () => expect(hint("")).toBeDefined());
  test("prints the exact zsh instructions", () => expect(hint("/usr/bin", "/bin/zsh")).toBe(`sb: \`bun link\` puts the sb command in ~/.bun/bin, which isn't on your PATH.
Add it to ~/.zshrc, then reload your shell:

  echo 'export PATH="$HOME/.bun/bin:$PATH"' >> ~/.zshrc
  source ~/.zshrc`));
  test("uses bash's login profile", () => {
    const result = hint("", "/usr/local/bin/bash")!;
    expect(result.match(/~\/\.bash_profile/g)).toHaveLength(3);
    expect(result).not.toContain("~/.zshrc");
  });
  test("uses fish_add_path for fish", () => {
    expect(hint("", "/bin/fish")).toContain("fish_add_path $HOME/.bun/bin");
    expect(hint("", "/bin/fish")).not.toContain("export");
  });
  test("uses generic instructions for unknown or missing shells", () => {
    for (const shell of ["/bin/tcsh", undefined]) {
      expect(hint("", shell)).toContain("Add ~/.bun/bin to PATH in your shell's startup file");
      expect(hint("", shell)).not.toContain("echo");
    }
  });
  test("uses literal paths outside home", () => {
    const result = hint("", "/bin/zsh", "/opt/bun/bin")!;
    expect(result).toContain("command in /opt/bun/bin");
    expect(result).toContain('export PATH="/opt/bun/bin:$PATH"');
    expect(result).not.toContain("$HOME");
  });
  test("uses Bun's reported absolute directory", () => {
    expect(resolveBinDir({}, home, (cmd) => {
      expect(cmd).toEqual([process.execPath, "pm", "bin", "-g"]);
      return { code: 0, stdout: "/custom/bin\n" };
    })).toBe("/custom/bin");
  });
  test("falls back when Bun cannot resolve an absolute directory", () => {
    expect(resolveBinDir({ BUN_INSTALL: "/custom" }, home, () => ({ code: 1, stdout: "/ignored" }))).toBe("/custom/bin");
    expect(resolveBinDir({}, home, () => ({ code: 0, stdout: "" }))).toBe(`${home}/.bun/bin`);
    expect(resolveBinDir({}, home, () => ({ code: 0, stdout: "relative" }))).toBe(`${home}/.bun/bin`);
    expect(resolveBinDir({}, home, () => { throw new Error("failed"); })).toBe(`${home}/.bun/bin`);
  });
  test("entry script prints the hint when the directory is missing", () => {
    const result = Bun.spawnSync([process.execPath, join(REPO, "src/cli/postinstall.ts")], { env: { ...process.env, PATH: "/usr/bin:/bin", SHELL: "/bin/zsh" }, stdout: "pipe" });
    expect(result.exitCode).toBe(0);
    expect(result.stdout.toString()).toContain("isn't on your PATH");
    expect(result.stdout.toString()).toContain("~/.zshrc");
  });
  test("entry script is silent when the directory is present", () => {
    const dir = Bun.spawnSync([process.execPath, "pm", "bin", "-g"], { stdout: "pipe" }).stdout.toString().trim();
    const result = Bun.spawnSync([process.execPath, join(REPO, "src/cli/postinstall.ts")], { env: { ...process.env, PATH: `${dir}:/usr/bin:/bin` }, stdout: "pipe" });
    expect(result.exitCode).toBe(0);
    expect(result.stdout.toString()).not.toContain("isn't on your PATH");
  });
});
