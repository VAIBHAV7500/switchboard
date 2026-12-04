/** postinstall: `bun link` puts `sb` in Bun's global bin folder; say how to add it to PATH when it's missing. Never fails the install. */
import { homedir } from "node:os";
import { basename, isAbsolute, join } from "node:path";
import type { Env } from "../core/env";

const stripTrailingSlash = (dir: string) => dir.replace(/\/+$/, "") || (dir.startsWith("/") ? "/" : "");

export function onPath(dir: string, path: string): boolean {
  return path.split(":").filter(Boolean).some((entry) => stripTrailingSlash(entry) === stripTrailingSlash(dir));
}

export function resolveBinDir(env: Env, home: string, run: (cmd: string[]) => { code: number; stdout: string }): string {
  try {
    const result = run([process.execPath, "pm", "bin", "-g"]);
    const dir = result.stdout.trim();
    if (result.code === 0 && isAbsolute(dir)) return dir;
  } catch {}
  return join(env.BUN_INSTALL || join(home, ".bun"), "bin");
}

export function pathHint(opts: { binDir: string; path: string; shell?: string; home: string }): string | undefined {
  if (onPath(opts.binDir, opts.path)) return undefined;
  const underHome = opts.binDir.startsWith(`${opts.home}/`);
  const rest = underHome ? opts.binDir.slice(opts.home.length + 1) : "";
  const display = underHome ? `~/${rest}` : opts.binDir;
  const shellDir = underHome ? `$HOME/${rest}` : opts.binDir;
  const intro = `sb: \`bun link\` puts the sb command in ${display}, which isn't on your PATH.`;
  const shell = basename(opts.shell ?? "");
  if (shell === "fish") return `${intro}\nAdd it (fish keeps it for new shells too):\n\n  fish_add_path ${shellDir}`;
  if (shell === "zsh" || shell === "bash") {
    const rc = shell === "zsh" ? "~/.zshrc" : "~/.bash_profile";
    return `${intro}\nAdd it to ${rc}, then reload your shell:\n\n  echo 'export PATH="${shellDir}:$PATH"' >> ${rc}\n  source ${rc}`;
  }
  return `${intro}\nAdd ${display} to PATH in your shell's startup file, then open a new terminal.`;
}

if (import.meta.main) {
  try {
    const home = homedir();
    const binDir = resolveBinDir(process.env, home, (cmd) => {
      const result = Bun.spawnSync(cmd, { stdout: "pipe", stderr: "ignore" });
      return { code: result.exitCode, stdout: result.stdout.toString() };
    });
    const hint = pathHint({ binDir, path: process.env.PATH ?? "", shell: process.env.SHELL, home });
    if (hint) console.log(`\n${hint}\n`);
  } catch {}
}
