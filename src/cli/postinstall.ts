import { homedir } from "node:os";
import { pathHint, resolveBinDir } from "./path-hint";
import { tmuxPostinstallHint } from "./tmux-setup";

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
  try {
    const hint = tmuxPostinstallHint(process.platform, Bun.which);
    if (hint) console.log(hint);
  } catch {}
}
