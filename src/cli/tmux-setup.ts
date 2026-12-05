import type { StepReport } from "./install";

export const MIN_TMUX = { major: 3, minor: 3 };

export function parseTmuxVersion(output: string): { major: number; minor: number } | undefined {
  const match = output.match(/(\d+)\.(\d+)/);
  return match ? { major: Number(match[1]), minor: Number(match[2]) } : undefined;
}

export function tmuxInstallHint(platform: NodeJS.Platform, hasBrew: boolean): string {
  if (platform === "darwin") return hasBrew ? "run `brew install tmux`" : "install Homebrew (https://brew.sh), then run `brew install tmux`";
  return "install tmux 3.3 or later with your package manager (e.g. `sudo apt install tmux`)";
}

export interface TmuxSetupDeps {
  platform: NodeJS.Platform;
  which(name: string): string | null;
  version(): string;
  interactive: boolean;
  confirm(question: string): boolean;
  brewInstall(): number;
}

export function ensureTmux(deps: TmuxSetupDeps): StepReport {
  const path = deps.which("tmux");
  const hasBrew = deps.platform === "darwin" && !!deps.which("brew");
  const hint = tmuxInstallHint(deps.platform, hasBrew);
  if (path) {
    const version = deps.version().trim();
    const parsed = parseTmuxVersion(version);
    if (parsed && (parsed.major < MIN_TMUX.major || (parsed.major === MIN_TMUX.major && parsed.minor < MIN_TMUX.minor))) {
      const upgrade = hasBrew ? "run `brew upgrade tmux`" : hint;
      return { step: "tmux", ok: true, warning: true, detail: `${version} is older than 3.3; the browser terminal and \`sb new\` need 3.3+ (${upgrade})` };
    }
    return { step: "tmux", ok: true, detail: `${version} (${path})` };
  }
  if (deps.platform === "darwin" && hasBrew && deps.interactive) {
    if (!deps.confirm("tmux isn't installed. Switchboard needs it for the browser terminal and `sb new`. Install it now with Homebrew (brew install tmux)? [Y/n] ")) {
      return { step: "tmux", ok: true, warning: true, detail: `not installed; the browser terminal and \`sb new\` won't work until you ${hint}` };
    }
    const code = deps.brewInstall();
    if (code !== 0) return { step: "tmux", ok: false, detail: `\`brew install tmux\` failed (exit ${code})` };
    const installedPath = deps.which("tmux");
    if (!installedPath) return { step: "tmux", ok: false, detail: "installed by Homebrew but not on PATH; open a new terminal and run `sb doctor`" };
    return { step: "tmux", ok: true, detail: `installed ${deps.version().trim()} (${installedPath})` };
  }
  return { step: "tmux", ok: true, warning: true, detail: `not installed; the browser terminal and \`sb new\` need it: ${hint}` };
}

export function realTmuxSetupDeps(): TmuxSetupDeps {
  return {
    platform: process.platform,
    which: Bun.which,
    version: () => {
      try { return Bun.spawnSync(["tmux", "-V"]).stdout.toString(); } catch { return ""; }
    },
    interactive: !!process.stdin.isTTY && !!process.stdout.isTTY,
    confirm: (question) => {
      const answer = prompt(question);
      return answer !== null && /^(?:|y|yes)$/i.test(answer.trim());
    },
    brewInstall: () => {
      try { return Bun.spawnSync(["brew", "install", "tmux"], { stdio: ["inherit", "inherit", "inherit"] }).exitCode ?? 1; } catch { return 1; }
    },
  };
}

export function tmuxPostinstallHint(platform: NodeJS.Platform, which: (name: string) => string | null): string | undefined {
  if (which("tmux")) return undefined;
  return `sb: tmux isn't installed; the browser terminal and \`sb new\` need it. \`sb install\` can install it for you, or ${tmuxInstallHint(platform, !!which("brew"))}.`;
}
